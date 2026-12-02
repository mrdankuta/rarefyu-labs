import type { Context, Hono } from "hono";
import { auditActorOf, recordAdminAction } from "./admin-audit";
import { driver } from "./drivers";
import { endSeatWorkspace, enforceSeatLifecycle } from "./lifecycle";
import { liveSessionForSeat, retimeSeatWorkspace } from "./playgrounds";
import { RATES, limiter, rateLimitedBody } from "./rate-limit";
import { applySeatKeyToWorkspace } from "./seat-rotate";
import { MAX_SEATS_PER_CALL, validateKey, validateNewSeats } from "./seat-input";
import { MAX_SEAT_CODE_TTL_MIN, SeatBackendError, addSeats, getSeat, listSeats, revokeSeat, seatCodeTtlMin, setSeatExpiry, setSeatKey } from "./seats";

/**
 * Dashboard seat management (/api/dash/seats*): list, create, revoke, extend/shorten, re-key. The routes sit behind the
 * dashboard guard in app.ts (signed-in admin only, the operator token is refused, Origin/CSRF, no-store, per-IP and
 * per-account buckets), and this module adds:
 *
 *  - SECRECY. A model key is accepted in a request body and stored by seats.ts exactly as the token route stores it. It is
 *    never returned, never logged, never in an audit entry, and never in an error message: validation messages are built
 *    from fixed text and row numbers (seat-input.ts), and a seat store failure is reduced to a fixed sentence. The only
 *    secret that leaves is the class code of a seat just created, once, in the 201 answer to the admin who made it.
 *  - AUDIT FIRST: the entry (ids and counts only: never a code, key or label) is written before the change; if it cannot be
 *    written the answer is 500 audit_unavailable and nothing changed.
 *  - BOUNDS: JSON only (a cross-site HTML form cannot send it), body size capped before parsing, 500 seats per call.
 *  - A tighter per-account bucket for writes (DASH_SEAT_WRITE), taken before the body is read.
 */
const MAX_CREATE_BODY = 400_000; // 500 seats x (80-char label + 512-char key + JSON) is about 310 KB
const MAX_SMALL_BODY = 4_096;

type Fail = { status: 400 | 413 | 415; code: string; error: string };
/** Read a JSON body with a hard byte cap, counted while streaming (a missing or lying Content-Length does not help an attacker). */
async function readJson(c: Context, max: number): Promise<{ ok: true; body: unknown } | ({ ok: false } & Fail)> {
  if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) return { ok: false, status: 415, code: "bad_content_type", error: "send application/json" };
  const declared = Number(c.req.header("content-length"));
  if (Number.isFinite(declared) && declared > max) return { ok: false, status: 413, code: "too_large", error: "request body too large" };
  const reader = c.req.raw.body?.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > max) { void reader.cancel().catch(() => {}); return { ok: false, status: 413, code: "too_large", error: "request body too large" }; }
      chunks.push(value);
    }
  }
  try { return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }; } catch { return { ok: false, status: 400, code: "bad_body", error: "the body is not valid JSON" }; }
}

/** Masked for listings: a class code is a bearer secret, shown in full only when it is issued. */
const maskCode = (code: string) => `${code.slice(0, 2)}••-••••`;

/** One change per seat at a time (in this process), so two admins racing a revoke see exactly one "revoked" and one "already". */
const chains = new Map<string, Promise<unknown>>();
function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
  const tail = run.catch(() => {}).finally(() => { if (chains.get(id) === tail) chains.delete(id); });
  chains.set(id, tail);
  return run;
}

export function mountDashSeats(app: Hono, deps: { prefix: string; seatTtlMin: () => number }) {
  const base = `${deps.prefix}seats`;
  app.use(`${base}*`, async (c, next) => {
    await next();
    c.res.headers.set("X-Content-Type-Options", "nosniff");
  });
  const adminOf = (c: Context) => c.get("admin" as never) as unknown as Parameters<typeof auditActorOf>[0];
  const actorOf = (c: Context) => auditActorOf(adminOf(c));
  const err = (c: Context, status: 400 | 404 | 409 | 413 | 415 | 429 | 500 | 503, code: string, error: string) => c.json({ error, code }, status);
  const AUDIT_DOWN = "the audit log could not be written, so nothing was changed";
  const STORE_DOWN = "the seat store did not answer; nothing was changed that we know of. Check the list and try again";
  /** Spend the write bucket (per account). Returns a response when empty. */
  const throttled = (c: Context) => {
    const r = limiter.take(`dash-seat-write:${adminOf(c).user.id}`, RATES.dashSeatWrite());
    if (r.ok) return null;
    c.header("Retry-After", String(r.retryAfterSec));
    return c.json(rateLimitedBody(r.retryAfterSec, "dash"), 429);
  };
  const guardRead = async (c: Context, max: number) => {
    const limited = throttled(c);
    if (limited) return { response: limited } as const;
    const r = await readJson(c, max);
    return r.ok ? ({ body: r.body } as const) : ({ response: err(c, r.status, r.code, r.error) } as const);
  };

  app.get(base, async (c) => {
    try {
      const rows = (await listSeats()).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.label.localeCompare(b.label));
      return c.json({
        seats: rows.map(({ id, code, label, createdAt, expiresAt, revokedAt, status, batch }) => {
          const live = liveSessionForSeat(id);
          return { id, code: maskCode(code), label, createdAt, expiresAt, revokedAt: revokedAt ?? null, status, batch, inUse: !!live, workspaceId: live?.id ?? null };
        }),
        defaults: { ttlMin: seatCodeTtlMin(), maxTtlMin: MAX_SEAT_CODE_TTL_MIN, maxPerCall: MAX_SEATS_PER_CALL },
      });
    } catch (e) {
      if (e instanceof SeatBackendError) return err(c, 503, "seat_backend_unavailable", "the seat store did not answer");
      throw e;
    }
  });

  app.post(base, async (c) => {
    const g = await guardRead(c, MAX_CREATE_BODY);
    if ("response" in g) return g.response;
    const v = validateNewSeats(g.body);
    if (!v.ok) return err(c, 400, "bad_body", v.error);
    const batch = crypto.randomUUID();
    const actor = actorOf(c);
    if (!recordAdminAction(actor, "seats-add", {}, { count: v.seats.length, batch, result: "started" })) return err(c, 500, "audit_unavailable", AUDIT_DOWN);
    try {
      const made = await addSeats(v.seats, { expiresInMin: v.expiresInMin, batch });
      return c.json({ ok: true, batch, seats: made.map(({ id, code, label, expiresAt, batch: b }) => ({ id, code, label, expiresAt, batch: b })) }, 201);
    } catch (e) {
      recordAdminAction(actor, "seats-add", {}, { count: v.seats.length, batch, result: "failed" });
      if (e instanceof SeatBackendError) return err(c, 503, "seat_backend_unavailable", STORE_DOWN);
      throw e;
    }
  });

  // Re-show a code. Codes are shown once at creation, but a lost response (e.g. a proxy 520) must not strand them. POST (so the
  // Origin check applies), audit-first, never cached, refused for revoked seats. The agent key is never part of this answer.
  app.post(`${base}/:id/reveal`, async (c) => {
    const limited = throttled(c);
    if (limited) return limited;
    const id = c.req.param("id");
    const seat = await getSeat(id);
    if (!seat) return err(c, 404, "not_found", "no such seat");
    if (seat.revokedAt) return err(c, 409, "seat_revoked", "this seat is revoked; a revoked code is never brought back");
    if (!recordAdminAction(actorOf(c), "seat-code-reveal", { seatId: id }, { result: "shown" })) return err(c, 500, "audit_unavailable", AUDIT_DOWN);
    return c.json({ ok: true, code: seat.code, label: seat.label, expiresAt: seat.expiresAt, audited: true });
  });

  app.post(`${base}/:id/revoke`, async (c) => {
    const limited = throttled(c);
    if (limited) return limited;
    const id = c.req.param("id");
    return serial(id, async () => {
      const seat = await getSeat(id);
      if (!seat) return err(c, 404, "not_found", "no such seat");
      const wasRevoked = !!seat.revokedAt;
      const live = liveSessionForSeat(id);
      if (!recordAdminAction(actorOf(c), "seat-revoke", { seatId: id, workspaceId: live?.id }, { result: wasRevoked ? "already" : "revoked" })) return err(c, 500, "audit_unavailable", AUDIT_DOWN);
      // Immediate: cache dropped, key wiped, then the live workspace torn down (sockets closed). A repeat retries a half-finished revoke.
      if (!wasRevoked) await revokeSeat(id);
      const stillLive = liveSessionForSeat(id);
      if (stillLive) await endSeatWorkspace(stillLive.id, "revoked");
      else await driver.destroySeatVolume(id).catch(() => {});
      return c.json({ ok: true, already: wasRevoked, workspaceEnded: !!stillLive, audited: true });
    });
  });

  app.post(`${base}/:id/expiry`, async (c) => {
    const g = await guardRead(c, MAX_SMALL_BODY);
    if ("response" in g) return g.response;
    const m = (g.body as { expiresInMin?: unknown } | null)?.expiresInMin;
    if (!(typeof m === "number" && Number.isInteger(m) && m >= 0 && m <= MAX_SEAT_CODE_TTL_MIN)) return err(c, 400, "bad_minutes", `expiresInMin must be a whole number of minutes, 0-${MAX_SEAT_CODE_TTL_MIN}`);
    const id = c.req.param("id");
    return serial(id, async () => {
    const seat = await getSeat(id);
    if (!seat) return err(c, 404, "not_found", "no such seat");
    if (seat.revokedAt) return err(c, 409, "seat_revoked", "this seat is revoked; a revoked code is never brought back");
    const at = Date.now() + m * 60_000;
    const live = liveSessionForSeat(id);
    const action = at > Date.parse(seat.expiresAt) ? "seat-extend" : "seat-shorten";
    if (!recordAdminAction(actorOf(c), action, { seatId: id, workspaceId: live?.id }, { minutes: m, newExpiresAt: new Date(at).toISOString() })) return err(c, 500, "audit_unavailable", AUDIT_DOWN);
    if (!(await setSeatExpiry(id, at))) return err(c, 409, "seat_revoked", "this seat is revoked");
    // The live workspace follows: it never outlives the code, and an extension lifts a workspace that was clamped to the old expiry.
    if (live) retimeSeatWorkspace(live, at, deps.seatTtlMin());
    await enforceSeatLifecycle();
    return c.json({ ok: true, expiresAt: new Date(at).toISOString(), audited: true });
    });
  });

  app.post(`${base}/:id/key`, async (c) => {
    const g = await guardRead(c, MAX_SMALL_BODY);
    if ("response" in g) return g.response;
    const k = validateKey((g.body as { key?: unknown } | null)?.key);
    if (!k.ok) return err(c, 400, "bad_key", k.error);
    const id = c.req.param("id");
    return serial(id, async () => {
    const seat = await getSeat(id);
    if (!seat) return err(c, 404, "not_found", "no such seat");
    if (seat.revokedAt) return err(c, 409, "seat_revoked", "this seat is revoked; it has no key to replace");
    const live = liveSessionForSeat(id);
    const actor = actorOf(c);
    if (!recordAdminAction(actor, "seat-key-rotate", { seatId: id, workspaceId: live?.id }, { result: "started" })) return err(c, 500, "audit_unavailable", AUDIT_DOWN);
    const stored = await setSeatKey(id, k.key);
    if (stored !== "ok") return err(c, stored === "revoked" ? 409 : 404, stored === "revoked" ? "seat_revoked" : "not_found", stored === "revoked" ? "this seat is revoked" : "no such seat");
    let applied: "live" | "next-start" | "no-workspace" = "no-workspace";
    if (live) applied = await applySeatKeyToWorkspace(driver, live, { key: k.key });
    // Hint for new workspaces and for the audit trail: where the new key stands (never the key).
    recordAdminAction(actor, "seat-key-rotate", { seatId: id, workspaceId: live?.id }, { result: applied });
    return c.json({ ok: true, applied, audited: true });
    });
  });
}
