import { describe, expect, test } from "bun:test";
import { expiryLabel, extendWorkspace, getCreationPaused, parseMinutes, reconcilePreview, reconcileRun, setCreationPaused } from "./admin-controls";

const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;
const boom = (async () => { throw new TypeError("fail"); }) as unknown as typeof fetch;

describe("parseMinutes", () => {
  test("accepts whole minutes 1..240", () => {
    expect(parseMinutes("30")).toEqual({ ok: true, minutes: 30 });
    expect(parseMinutes(" 240 ")).toEqual({ ok: true, minutes: 240 });
    expect(parseMinutes("1")).toEqual({ ok: true, minutes: 1 });
  });
  test("rejects empty, zero, negative, fractions, text, exponent, too big, each with a message", () => {
    for (const bad of ["", "  ", "0", "-5", "1.5", "abc", "1e2", "241", "99999", "+5", "0x10"]) {
      const r = parseMinutes(bad);
      expect(r.ok).toBe(false);
      expect(r.ok === false && r.message.length).toBeGreaterThan(10);
    }
  });
});

describe("extendWorkspace", () => {
  test("posts {minutes} to the encoded id and returns the new expiry and the clamp flag", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(JSON.stringify({ ok: true, minutes: 45, expiresAt: "2030-01-01T00:00:00.000Z", clamped: true, seatExpiresAt: "2030-01-01T00:00:00.000Z" }), { status: 200 }); }) as unknown as typeof fetch;
    const r = await extendWorkspace("a/b", 45, f);
    expect(r).toMatchObject({ ok: true, minutes: 45, expiresAt: "2030-01-01T00:00:00.000Z", clamped: true });
    expect(seen!.url).toBe("/api/dash/workspaces/a%2Fb/extend");
    expect(seen!.init.method).toBe("POST");
    expect(JSON.parse(String(seen!.init.body))).toEqual({ minutes: 45 });
  });
  test("every failure class is described", async () => {
    const kind = async (s: number, body: unknown = {}, h = {}) => { const r = await extendWorkspace("x", 30, reply(s, body, h)); return r.ok ? "ok" : r.kind; };
    expect(await kind(401)).toBe("signin");
    expect(await kind(403)).toBe("forbidden");
    expect(await kind(404)).toBe("missing");
    expect(await kind(409, { code: "workspace_ended" })).toBe("conflict");
    expect(await kind(429, {}, { "retry-after": "7" })).toBe("limited");
    expect(await kind(500, { code: "audit_unavailable" })).toBe("audit");
    expect(await kind(500)).toBe("server");
    expect(await kind(503)).toBe("server");
    const n = await extendWorkspace("x", 30, boom);
    expect(n.ok === false && n.kind).toBe("network");
    const c = await extendWorkspace("x", 30, reply(409, { code: "seat_ended" }));
    expect(c.ok === false && c.message).toContain("class code");
    const a = await extendWorkspace("x", 30, reply(500, { code: "audit_unavailable" }));
    expect(a.ok === false && a.message).toContain("not done");
  });
});

describe("creation pause", () => {
  test("reads and sets the paused flag", async () => {
    expect(await getCreationPaused(reply(200, { paused: true }))).toEqual({ ok: true, paused: true });
    expect(await setCreationPaused(false, reply(200, { ok: true, paused: false }))).toEqual({ ok: true, paused: false });
    expect((await getCreationPaused(reply(200, { nope: 1 }))).ok).toBe(false);
  });
  test("sends {paused}", async () => {
    let body = "";
    await setCreationPaused(true, (async (_u: string, i: RequestInit) => { body = String(i.body); return new Response(JSON.stringify({ paused: true })); }) as unknown as typeof fetch);
    expect(JSON.parse(body)).toEqual({ paused: true });
  });
  test("failures keep the kind", async () => {
    const r = await setCreationPaused(true, reply(500, { code: "audit_unavailable" }));
    expect(r.ok === false && r.kind).toBe("audit");
    expect((await setCreationPaused(true, boom)).ok).toBe(false);
  });
});

describe("reconcile", () => {
  test("preview sends dryRun only; run sends confirm", async () => {
    const bodies: unknown[] = [];
    const f = (async (_u: string, i: RequestInit) => { bodies.push(JSON.parse(String(i.body))); return new Response(JSON.stringify({ ok: true, counts: { orphans: 2, lost: 1 }, orphans: ["a", "b"], lost: ["c"], removed: 2, lost_: 1, errors: 0, timedOut: false, durationMs: 12 })); }) as unknown as typeof fetch;
    const p = await reconcilePreview(f);
    expect(p).toMatchObject({ ok: true, dryRun: true, counts: { orphans: 2, lost: 1 }, orphans: ["a", "b"] });
    const d = await reconcileRun(f);
    expect(d).toMatchObject({ ok: true, dryRun: false, removed: 2, errors: 0, durationMs: 12 });
    expect(bodies).toEqual([{ dryRun: true }, { confirm: true }]);
  });
  test("409 running, 500 audit, 429", async () => {
    const r = await reconcileRun(reply(409, { code: "reconcile_running" }));
    expect(r.ok === false && r.kind).toBe("conflict");
    expect(r.ok === false && r.message).toContain("already in progress");
    expect((await reconcileRun(reply(500, { code: "audit_unavailable" }))).ok === false).toBe(true);
    const l = await reconcilePreview(reply(429, {}, { "retry-after": "3" }));
    expect(l.ok === false && l.message).toContain("3 seconds");
  });
});

describe("expiryLabel", () => {
  test("shows a clock time and the remaining time", () => {
    const now = Date.parse("2030-01-01T00:00:00Z");
    expect(expiryLabel("2030-01-01T01:05:00Z", now)).toContain("in 1 h 5 min");
    expect(expiryLabel("2030-01-01T00:20:00Z", now)).toContain("in 20 min");
    expect(expiryLabel("garbage", now)).toBe("unknown");
  });
});
