import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { readAdminAudit, resetAdminAuditClock } from "../src/admin-audit";
import { clearEnded } from "../src/ended-workspaces";
import { clearPlaygrounds, getPlayground, liveSessionForSeat } from "../src/playgrounds";
import { addSeats, getSeat, listSeats, resetSeatsCache, seatState } from "../src/seats";
import { clearTeach, getAudit } from "../src/teach";
import { ADMIN_AUTH } from "./setup";

// Dashboard seat management: /api/dash/seats*. Session admin only, audit-first, keys write-only.
const adminH = { "x-test-user": "adm1", "x-test-email": "Boss@x.co", "x-test-role": "admin" };
const memberH = { "x-test-user": "stu", "x-test-email": "stu@x.co", "x-test-verified": "1" };
const JSON_H = { "content-type": "application/json" };
const KEY = "sk-CANARY-shared-9f8e7d6c5b4a";
const KEY2 = "sk-CANARY-second-1a2b3c4d5e6f";
const KEY3 = "sk-CANARY-rotated-0p9o8i7u6y5t";
const CANARIES = ["sk-CANARY"];

let dir: string;
let seen: string[]; // every byte that went to the console, every response body
const realLog = { log: console.log, warn: console.warn, error: console.error, info: console.info };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "admin-seats-"));
  process.env.AUDIT_FILE = join(dir, "admin-audit.jsonl");
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.SNAPSHOT_DIR = join(dir, "snaps");
  resetAdminAuditClock(); resetSeatsCache(); clearPlaygrounds(); clearEnded(); clearTeach();
  seen = [];
  for (const k of ["log", "warn", "error", "info"] as const) console[k] = (...a: unknown[]) => { seen.push(a.map(String).join(" ")); };
});
afterEach(() => {
  Object.assign(console, realLog);
  for (const k of ["AUDIT_FILE", "SEATS_FILE", "SNAPSHOT_DIR"]) delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = adminH, raw?: string) {
  const res = await app.request(`/api/dash/seats${path}`, { method, headers: { ...(body !== undefined || raw !== undefined ? JSON_H : {}), ...headers }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const text = await res.clone().text();
  seen.push(text);
  return { res, text, json: () => { try { return JSON.parse(text); } catch { return null; } } };
}
const create = (b: unknown, h?: Record<string, string>) => call("POST", "", b, h);
const auditText = () => { try { return readFileSync(process.env.AUDIT_FILE!, "utf8"); } catch { return ""; } };
const noCanary = (where: string, s: string) => { for (const c of CANARIES) expect([where, s.includes(c)]).toEqual([where, false]); };

describe("guard matrix", () => {
  const targets: [string, string, unknown][] = [
    ["GET", "", undefined],
    ["POST", "", { sharedKey: KEY, seats: [{ label: "a" }] }],
    ["POST", "/x/revoke", {}],
    ["POST", "/x/expiry", { expiresInMin: 5 }],
    ["POST", "/x/key", { key: KEY }],
  ];
  test("anonymous 401, member 403, operator token alone 401, token + member 403: nothing changes, nothing audited", async () => {
    for (const [m, p, b] of targets) {
      expect([m, p, (await call(m, p, b, {})).res.status]).toEqual([m, p, 401]);
      expect([m, p, (await call(m, p, b, memberH)).res.status]).toEqual([m, p, 403]);
      expect([m, p, (await call(m, p, b, ADMIN_AUTH)).res.status]).toEqual([m, p, 401]);
      expect([m, p, (await call(m, p, b, { ...ADMIN_AUTH, ...memberH })).res.status]).toEqual([m, p, 403]);
    }
    expect(await listSeats()).toHaveLength(0);
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("cross-site and null origins are refused with bad_origin even for an admin session (or one that also has the token)", async () => {
    for (const extra of [{ origin: "https://evil.example", host: "labs.example" }, { "sec-fetch-site": "cross-site" }, { origin: "null" }, { origin: "https://evil.example", ...ADMIN_AUTH }]) {
      for (const [m, p, b] of targets.slice(1)) {
        const r = await call(m, p, b, { ...adminH, ...extra });
        expect([m, p, r.res.status, r.json()?.code]).toEqual([m, p, 403, "bad_origin"]);
      }
    }
    expect(await listSeats()).toHaveLength(0);
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("same-origin works and every answer is no-store", async () => {
    const r = await create({ sharedKey: KEY, seats: [{ label: "a" }] }, { ...adminH, origin: "https://labs.example", host: "labs.example", "sec-fetch-site": "same-origin" });
    expect(r.res.status).toBe(201);
    expect(r.res.headers.get("cache-control")).toContain("no-store");
    expect((await call("GET", "")).res.headers.get("cache-control")).toContain("no-store");
  });
  test("an HTML form post (urlencoded / text/plain) cannot create seats: JSON content type required", async () => {
    for (const ct of ["application/x-www-form-urlencoded", "text/plain", "multipart/form-data; boundary=x"]) {
      const res = await app.request("/api/dash/seats", { method: "POST", headers: { ...adminH, "content-type": ct }, body: JSON.stringify({ sharedKey: KEY, seats: [{ label: "a" }] }) });
      expect([ct, res.status]).toEqual([ct, 415]);
    }
    expect(await listSeats()).toHaveLength(0);
  });
});

describe("create", () => {
  test("labels + one shared key: codes returned once, key never; seats get the shared key server-side", async () => {
    const r = await create({ sharedKey: KEY, seats: [{ label: "Ana" }, { label: "Bo" }], expiresInMin: 14 * 1440 });
    expect(r.res.status).toBe(201);
    const j = r.json();
    expect(j.seats).toHaveLength(2);
    expect(j.seats[0]).toEqual({ id: expect.any(String), code: expect.stringMatching(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/), label: "Ana", expiresAt: expect.any(String), batch: j.batch });
    expect(Date.parse(j.seats[0].expiresAt) - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    noCanary("create response", r.text);
    expect((await getSeat(j.seats[0].id))!.key).toBe(KEY);
    expect((await getSeat(j.seats[1].id))!.key).toBe(KEY);
  });
  test("per-seat keys (the CSV route) and a mix with a shared fallback", async () => {
    const r = await create({ sharedKey: KEY, seats: [{ label: "Ana", key: KEY2 }, { label: "Bo" }] });
    expect(r.res.status).toBe(201);
    const j = r.json();
    expect((await getSeat(j.seats[0].id))!.key).toBe(KEY2);
    expect((await getSeat(j.seats[1].id))!.key).toBe(KEY);
    noCanary("create response", r.text);
  });
  test("default expiry is SEAT_CODE_TTL_MIN", async () => {
    process.env.SEAT_CODE_TTL_MIN = "20160";
    try {
      const j = (await create({ sharedKey: KEY, seats: [{ label: "a" }] })).json();
      expect(Date.parse(j.seats[0].expiresAt) - Date.now()).toBeGreaterThan(13.9 * 86_400_000);
    } finally { delete process.env.SEAT_CODE_TTL_MIN; }
  });
  test("audit: one seats-add entry with count and batch, ids only; nothing else in it", async () => {
    const j = (await create({ sharedKey: KEY, seats: [{ label: "Ana" }, { label: "Bo" }] })).json();
    const e = readAdminAudit().entries.filter((x) => x.action === "seats-add");
    expect(e).toHaveLength(1);
    expect(e[0]!.actor).toBe("user:adm1");
    expect(e[0]!.detail).toMatchObject({ count: 2, batch: j.batch });
    const raw = auditText();
    noCanary("audit file", raw);
    for (const s of j.seats) { expect(raw).not.toContain(s.code); expect(raw).not.toContain(s.code.replace("-", "")); }
    expect(raw).not.toContain("Ana"); // labels are personal data too
  });
  test("validation errors: 400, nothing created, nothing audited, the key is never echoed", async () => {
    const bad: unknown[] = [
      { sharedKey: "short", seats: [{ label: "a" }] },
      { sharedKey: "has a space canary-sk-CANARY-x", seats: [{ label: "a" }] },
      { sharedKey: KEY, seats: [{ label: "" }] },
      { sharedKey: KEY, seats: [{ label: "a\u0000b" }] },
      { sharedKey: KEY, seats: [{ label: "x".repeat(500) }] },
      { sharedKey: KEY, seats: [{ label: "dup" }, { label: "DUP" }] },
      { sharedKey: KEY, seats: [] },
      { sharedKey: KEY, seats: Array.from({ length: 501 }, (_, i) => ({ label: `s${i}` })) },
      { seats: [{ label: "nokey" }] },
      { sharedKey: KEY, seats: [{ label: "a" }], expiresInMin: 0 },
      { sharedKey: { toString: 1 }, seats: [{ label: "a" }] },
      [], "x", null,
    ];
    for (const b of bad) {
      const r = await create(b);
      expect([JSON.stringify(b).slice(0, 60), r.res.status]).toEqual([JSON.stringify(b).slice(0, 60), 400]);
      noCanary("400 body", r.text);
      expect(r.json().code).toBe("bad_body");
    }
    expect((await call("POST", "", undefined, adminH, "{not json")).res.status).toBe(400);
    expect(await listSeats()).toHaveLength(0);
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("hostile labels are stored as plain data: markup, formulas, unicode, commas and quotes survive byte for byte", async () => {
    const labels = ["<img src=x onerror=alert(1)>", "<script>alert(1)</script>", "=cmd|' /C calc'!A0", "+1+1", "-2+3", "@SUM(1+1)", 'a,"b",c', "日本語 ✓ 🙂", "javascript:alert(1)", "' OR 1=1 --"];
    const r = await create({ sharedKey: KEY, seats: labels.map((label) => ({ label })) });
    expect(r.res.status).toBe(201);
    expect(r.json().seats.map((s: { label: string }) => s.label)).toEqual(labels);
    const l = await call("GET", "");
    expect(l.res.headers.get("content-type")).toContain("application/json");
    expect(l.json().seats.map((s: { label: string }) => s.label).sort()).toEqual([...labels].sort());
    expect(l.res.headers.get("x-content-type-options")).toBeTruthy();
  });
  test("a 500-seat batch works; a body over the cap is 413 before parsing (content-length and streamed)", async () => {
    const ok = await create({ sharedKey: KEY, seats: Array.from({ length: 500 }, (_, i) => ({ label: `student ${i}` })) });
    expect(ok.res.status).toBe(201);
    const huge = JSON.stringify({ sharedKey: KEY, seats: [{ label: "a".repeat(2_000_000) }] });
    expect((await call("POST", "", undefined, adminH, huge)).res.status).toBe(413);
    const res = await app.request("/api/dash/seats", { method: "POST", headers: { ...adminH, ...JSON_H }, body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(huge)); c.close(); } }) as never, duplex: "half" } as never);
    expect(res.status).toBe(413);
    expect(await listSeats()).toHaveLength(500);
  });
  test("double submit: two concurrent creates make two distinct batches (the API is not idempotent; the form locks its button)", async () => {
    const body = { sharedKey: KEY, seats: [{ label: "Ana" }] };
    const [a, b] = await Promise.all([create(body), create(body)]);
    expect([a.res.status, b.res.status]).toEqual([201, 201]);
    expect(a.json().batch).not.toBe(b.json().batch);
    expect(a.json().seats[0].code).not.toBe(b.json().seats[0].code);
    expect(readAdminAudit().entries.filter((e) => e.action === "seats-add")).toHaveLength(2);
  });
  test("audit-first: when the audit cannot be written nothing is created and the key is not leaked", async () => {
    writeFileSync(join(dir, "afile"), "x");
    process.env.AUDIT_FILE = join(dir, "afile", "nested.jsonl");
    const r = await create({ sharedKey: KEY, seats: [{ label: "a" }] });
    expect(r.res.status).toBe(500);
    expect(r.json().code).toBe("audit_unavailable");
    noCanary("500 body", r.text);
    expect(await listSeats()).toHaveLength(0);
  });
  test("the seat store being down is a 503 with no key in it, and the audit says it failed", async () => {
    process.env.CONVEX_URL = "http://127.0.0.1:9"; // nothing listens
    try {
      const r = await create({ sharedKey: KEY, seats: [{ label: "a" }] });
      expect(r.res.status).toBe(503);
      noCanary("503 body", r.text);
      expect(readAdminAudit().entries.map((e) => `${e.action}:${e.detail.result}`)).toContain("seats-add:failed");
    } finally { delete process.env.CONVEX_URL; }
  });
});

describe("list", () => {
  test("masked codes, status, expiry, batch, in-use; never a key or a full code", async () => {
    const j = (await create({ sharedKey: KEY, seats: [{ label: "Ana" }, { label: "Bo" }] })).json();
    const l = await call("GET", "");
    expect(l.res.status).toBe(200);
    const body = l.json();
    expect(body.seats).toHaveLength(2);
    const row = body.seats.find((s: { label: string }) => s.label === "Ana");
    expect(Object.keys(row).sort()).toEqual(["batch", "code", "createdAt", "expiresAt", "id", "inUse", "label", "revokedAt", "status", "workspaceId"].sort());
    expect(row.status).toBe("active");
    expect(row.inUse).toBe(false);
    expect(row.code).toMatch(/^[A-Z2-9]{2}••-••••$/);
    expect(body.defaults).toEqual({ ttlMin: expect.any(Number), maxTtlMin: expect.any(Number), maxPerCall: 500 });
    noCanary("list", l.text);
    for (const s of j.seats) { expect(l.text).not.toContain(s.code); expect(l.text).not.toContain(s.code.replace("-", "").slice(2)); }
  });
});

describe("revoke / extend / shorten / rotate", () => {
  async function seatWithWorkspace(label = "Ana") {
    const j = (await create({ sharedKey: KEY, seats: [{ label }] })).json();
    const s = j.seats[0] as { id: string; code: string };
    const claim = await app.request("/api/playgrounds", { method: "POST", headers: JSON_H, body: JSON.stringify({ seatCode: s.code }) });
    expect(claim.status).toBeLessThan(300);
    return { ...s, ws: (await claim.json()).id as string };
  }
  test("revoke: ends the live workspace, the code stops working, audited once with ids only; repeat is already", async () => {
    const s = await seatWithWorkspace();
    expect(liveSessionForSeat(s.id)?.id).toBe(s.ws);
    const r = await call("POST", `/${s.id}/revoke`, {});
    expect(r.res.status).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, already: false, workspaceEnded: true });
    expect(getPlayground(s.ws)!.status).toBe("destroyed");
    expect(await seatState(s.id)).toBe("revoked");
    expect((await app.request("/api/playgrounds", { method: "POST", headers: JSON_H, body: JSON.stringify({ seatCode: s.code }) })).status).toBe(403);
    expect((await getSeat(s.id))!.key).toBe("");
    const again = await call("POST", `/${s.id}/revoke`, {});
    expect(again.json()).toMatchObject({ ok: true, already: true });
    const e = readAdminAudit().entries.filter((x) => x.action === "seat-revoke");
    expect(e.map((x) => x.detail.result).sort()).toEqual(["already", "revoked"]);
    expect(e[0]!.seatId).toBe(s.id);
    noCanary("audit", auditText());
    expect(auditText()).not.toContain(s.code);
  });
  test("revoke races: two at once give one revoked and one already; unknown id is 404 and not audited", async () => {
    const s = await seatWithWorkspace();
    const rs = await Promise.all([call("POST", `/${s.id}/revoke`, {}), call("POST", `/${s.id}/revoke`, {})]);
    expect(rs.map((r) => r.res.status)).toEqual([200, 200]);
    expect(rs.map((r) => r.json().already).sort()).toEqual([false, true]);
    const n = readAdminAudit().entries.length;
    expect((await call("POST", `/no-such/revoke`, {})).res.status).toBe(404);
    expect(readAdminAudit().entries.length).toBe(n);
  });
  test("revoke is audit-first: with a broken audit nothing is revoked", async () => {
    const s = await seatWithWorkspace();
    writeFileSync(join(dir, "afile"), "x");
    process.env.AUDIT_FILE = join(dir, "afile", "nested.jsonl");
    const r = await call("POST", `/${s.id}/revoke`, {});
    expect(r.res.status).toBe(500);
    expect(await seatState(s.id)).toBe("active");
    expect(getPlayground(s.ws)!.status).not.toBe("destroyed");
  });
  test("extend and shorten: whole minutes 0..max; the live workspace follows; revoked is 409; audited seat-extend / seat-shorten", async () => {
    const s = await seatWithWorkspace();
    const before = (await getSeat(s.id))!.expiresAt;
    const up = await call("POST", `/${s.id}/expiry`, { expiresInMin: 14 * 1440 });
    expect(up.res.status).toBe(200);
    expect(Date.parse(up.json().expiresAt)).toBeGreaterThan(Date.parse(before));
    expect(Date.parse((await getSeat(s.id))!.expiresAt)).toBe(Date.parse(up.json().expiresAt));
    const down = await call("POST", `/${s.id}/expiry`, { expiresInMin: 30 });
    expect(Date.parse((await getSeat(s.id))!.expiresAt) - Date.now()).toBeLessThan(31 * 60_000);
    expect(Date.parse(getPlayground(s.ws)!.expiresAt!)).toBeLessThanOrEqual(Date.parse(down.json().expiresAt));
    const acts = readAdminAudit().entries.map((e) => e.action);
    expect(acts).toContain("seat-extend");
    expect(acts).toContain("seat-shorten");
    for (const bad of [-1, 1.5, "5", null, 60 * 24 * 60 + 1, undefined]) expect([bad, (await call("POST", `/${s.id}/expiry`, { expiresInMin: bad })).res.status]).toEqual([bad, 400]);
    expect((await call("POST", `/no-such/expiry`, { expiresInMin: 5 })).res.status).toBe(404);
    await call("POST", `/${s.id}/expiry`, { expiresInMin: 0 });
    expect(await seatState(s.id)).toBe("expired");
    await call("POST", `/${s.id}/revoke`, {});
    expect((await call("POST", `/${s.id}/expiry`, { expiresInMin: 5 })).res.status).toBe(409);
  });
  test("rotate key: validated, write-only, stored for the next workspace, pushed into the live one, never echoed or logged", async () => {
    const s = await seatWithWorkspace();
    const r = await call("POST", `/${s.id}/key`, { key: KEY3 });
    expect(r.res.status).toBe(200);
    // "live" when opencode's own store took the new key; "next-start" (flagged for the wake path) when the CLI is not usable here. The files are written either way.
    expect(["live", "next-start"]).toContain(r.json().applied);
    noCanary("rotate response", r.text);
    expect((await getSeat(s.id))!.key).toBe(KEY3);
    const auth = (await driver.run(s.ws, 'cat "$HOME/.local/share/opencode/auth.json"')).stdout;
    expect(auth).toContain(KEY3);
    expect(auth).not.toContain(KEY);
    const e = readAdminAudit().entries.filter((x) => x.action.startsWith("seat-key-rotate"));
    expect(e.length).toBeGreaterThan(0);
    expect(e[0]!.seatId).toBe(s.id);
    noCanary("audit", auditText());
    noCanary("teach audit", JSON.stringify(getAudit()));
    noCanary("console", seen.join("\n"));
  });
  test("rotate while the workspace sleeps: reported next-start, and the wake (next heartbeat) puts the new key in", async () => {
    const s = await seatWithWorkspace();
    const rec = getPlayground(s.ws)!;
    rec.status = "sleeping";
    const r = await call("POST", `/${s.id}/key`, { key: KEY3 });
    expect(r.json().applied).toBe("next-start");
    expect(rec.keyStale).toBe(true);
    expect((await driver.run(s.ws, 'cat "$HOME/.local/share/opencode/auth.json"')).stdout).toContain(KEY); // still the old one
    const hb = await app.request(`/api/playgrounds/${s.ws}/heartbeat`, { method: "POST" });
    expect(hb.status).toBe(200);
    expect(await hb.text()).not.toContain("keyStale");
    expect((await driver.run(s.ws, 'cat "$HOME/.local/share/opencode/auth.json"')).stdout).toContain(KEY3);
  });
  test("rotate on a seat with no workspace: stored for the next start; invalid key 400 without echo; unknown 404; revoked 409", async () => {
    const j = (await create({ sharedKey: KEY, seats: [{ label: "idle" }] })).json();
    const id = j.seats[0].id as string;
    expect((await call("POST", `/${id}/key`, { key: KEY2 })).json()).toMatchObject({ ok: true, applied: "no-workspace" });
    for (const bad of ["short", "has space sk-CANARY-bad", `${KEY}\n`, 5, null, undefined, { a: KEY }]) {
      const r = await call("POST", `/${id}/key`, { key: bad });
      expect([String(bad).slice(0, 20), r.res.status]).toEqual([String(bad).slice(0, 20), 400]);
      noCanary("400 body", r.text);
    }
    expect((await getSeat(id))!.key).toBe(KEY2);
    expect((await call("POST", `/no-such/key`, { key: KEY2 })).res.status).toBe(404);
    await call("POST", `/${id}/revoke`, {});
    expect((await call("POST", `/${id}/key`, { key: KEY3 })).res.status).toBe(409);
    expect((await getSeat(id))!.key).toBe("");
  });
  test("rotate is audit-first: a broken audit leaves the old key in place", async () => {
    const j = (await create({ sharedKey: KEY, seats: [{ label: "idle" }] })).json();
    writeFileSync(join(dir, "afile"), "x");
    process.env.AUDIT_FILE = join(dir, "afile", "nested.jsonl");
    const r = await call("POST", `/${j.seats[0].id}/key`, { key: KEY3 });
    expect(r.res.status).toBe(500);
    expect((await getSeat(j.seats[0].id))!.key).toBe(KEY);
  });
});

describe("rate limits", () => {
  test("a burst of writes is throttled per account (429 + Retry-After), before any key is parsed", async () => {
    let limited: { res: Response } | null = null;
    for (let i = 0; i < 80 && !limited; i++) {
      const r = await create({ sharedKey: KEY, seats: [{ label: `s${i}` }] });
      if (r.res.status === 429) limited = r;
    }
    expect(limited).not.toBeNull();
    expect(limited!.res.headers.get("retry-after")).toBeTruthy();
    expect((await listSeats()).length).toBeLessThan(80);
  });
  test("polling the list is not hurt by the write bucket", async () => {
    for (let i = 0; i < 30; i++) expect((await call("GET", "")).res.status).toBe(200);
  });
});

describe("the operator-token scripts keep working next to the dashboard", () => {
  test("/api/admin/seats still issues and lists with the token; dash sees them", async () => {
    const r = await app.request("/api/admin/seats", { method: "POST", headers: { ...JSON_H, ...ADMIN_AUTH }, body: JSON.stringify({ seats: [{ label: "script", key: KEY }] }) });
    expect(r.status).toBe(201);
    const l = await call("GET", "");
    expect(l.json().seats.map((s: { label: string }) => s.label)).toContain("script");
    noCanary("dash list", l.text);
  });
});

void addSeats;

describe("reveal", () => {
  test("admin re-shows a code (audited, no key); member 403; revoked 409; unknown 404", async () => {
    const made = (await create({ sharedKey: KEY, seats: [{ label: "a" }] })).json().seats[0];
    const ok = await call("POST", `/${made.id}/reveal`, {});
    expect(ok.res.status).toBe(200);
    expect(ok.json().code).toBe(made.code);
    noCanary("reveal body", ok.text);
    expect(auditText()).toContain("seat-code-reveal");
    expect((await call("POST", `/${made.id}/reveal`, {}, memberH)).res.status).toBe(403);
    expect((await call("POST", `/nope/reveal`, {})).res.status).toBe(404);
    await call("POST", `/${made.id}/revoke`, {});
    expect((await call("POST", `/${made.id}/reveal`, {})).res.status).toBe(409);
  });
});
