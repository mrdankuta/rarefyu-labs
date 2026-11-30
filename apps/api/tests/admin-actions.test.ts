import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { readAdminAudit, resetAdminAuditClock } from "../src/admin-audit";
import { clearAdminWorkspaceCaches, setOwnerEmailResolver } from "../src/admin-workspaces";
import { clearEnded } from "../src/ended-workspaces";
import { clearGuided } from "../src/guided";
import { clearPlaygrounds, createPlayground, getAllPlaygroundIds, getPlayground, isCreationPaused, isProvisioning, setCreationPaused } from "../src/playgrounds";
import { reconcile } from "../src/reconcile";
import { addSeats, resetSeatsCache, setSeatExpiry } from "../src/seats";
import { clearTeach, takeNotices } from "../src/teach";
import { ADMIN_AUTH } from "./setup";

const adminH = { "x-test-user": "adm1", "x-test-email": "Boss@x.co", "x-test-role": "admin" };
const memberH = { "x-test-user": "stu", "x-test-email": "stu@x.co", "x-test-verified": "1" };
const json = { "content-type": "application/json" };
const post = (path: string, body: unknown, headers: Record<string, string> = adminH) =>
  app.request(path, { method: "POST", headers: { ...json, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const extend = (id: string, body: unknown, headers?: Record<string, string>) => post(`/api/dash/workspaces/${id}/extend`, body, headers);
const ghost = () => `ghost-${crypto.randomUUID().slice(0, 8)}`;
const minute = 60_000;

let dir: string;
let prevRoot: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "admin-actions-"));
  prevRoot = process.env.PLAYGROUND_ROOT;
  process.env.PLAYGROUND_ROOT = join(dir, "playgrounds");
  process.env.AUDIT_FILE = join(dir, "admin-audit.jsonl");
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.SNAPSHOT_DIR = join(dir, "snaps");
  resetAdminAuditClock();
  resetSeatsCache();
  clearPlaygrounds();
  clearGuided();
  clearEnded();
  clearTeach();
  clearAdminWorkspaceCaches();
  setOwnerEmailResolver(async () => new Map());
});
afterEach(() => {
  setOwnerEmailResolver(null);
  if (prevRoot === undefined) delete process.env.PLAYGROUND_ROOT;
  else process.env.PLAYGROUND_ROOT = prevRoot;
  for (const k of ["AUDIT_FILE", "SEATS_FILE", "SNAPSHOT_DIR", "RATE_DASH_ACCOUNT_BURST", "RATE_DASH_ACCOUNT_PER_MIN"]) delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("guard matrix (extend, creation, reconcile)", () => {
  const routes: [string, string, unknown][] = [
    ["POST", "/api/dash/workspaces/x/extend", { minutes: 30 }],
    ["POST", "/api/dash/creation", { paused: true }],
    ["GET", "/api/dash/creation", undefined],
    ["POST", "/api/dash/reconcile", { dryRun: true }],
  ];
  const call = (m: string, p: string, b: unknown, h: Record<string, string>) =>
    app.request(p, { method: m, headers: { ...json, ...h }, body: b === undefined ? undefined : JSON.stringify(b) });
  test("401 anonymous, 403 member, the legacy token alone is refused, token + member still refused", async () => {
    for (const [m, p, b] of routes) {
      expect((await call(m, p, b, {})).status).toBe(401);
      expect((await call(m, p, b, memberH)).status).toBe(403);
      expect((await call(m, p, b, ADMIN_AUTH)).status).toBe(401);
      expect((await call(m, p, b, { ...ADMIN_AUTH, ...memberH })).status).toBe(403);
    }
    expect(isCreationPaused()).toBe(false);
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("cross-origin POSTs are refused even for an admin session, and the token buys no exemption", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const before = rec.expiresAt;
    for (const [m, p, b] of routes.filter(([m]) => m === "POST")) {
      const path = p.includes("/x/") ? `/api/dash/workspaces/${rec.id}/extend` : p;
      for (const extra of [{ origin: "https://evil.example", host: "labs.example" }, { "sec-fetch-site": "cross-site" }, { origin: "https://evil.example", ...ADMIN_AUTH }]) {
        const r = await call(m, path, b, { ...adminH, ...extra });
        expect(r.status).toBe(403);
        expect((await r.json()).code).toBe("bad_origin");
      }
    }
    expect(getPlayground(rec.id)!.expiresAt).toBe(before!);
    expect(isCreationPaused()).toBe(false);
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("responses are never cached", async () => {
    expect((await app.request("/api/dash/creation", { headers: adminH })).headers.get("cache-control")).toContain("no-store");
  });
});

describe("POST /api/dash/workspaces/:id/extend", () => {
  test("adds minutes to the expiry, tells the learner, audits once with the identity and the new expiry", async () => {
    const rec = createPlayground({ ownerKey: "a::b", ttlMin: 60 });
    const was = Date.parse(rec.expiresAt!);
    const r = await extend(rec.id, { minutes: 45 });
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b).toMatchObject({ ok: true, minutes: 45, clamped: false });
    expect(Date.parse(b.expiresAt)).toBe(was + 45 * minute);
    expect(getPlayground(rec.id)!.expiresAt).toBe(b.expiresAt);
    expect(takeNotices(rec.id).some((n) => /extended by 45 minutes/.test(n.message))).toBe(true);
    const e = readAdminAudit().entries;
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ actor: "user:adm1", actorEmail: "boss@x.co", action: "extend", workspaceId: rec.id });
    expect(e[0]!.detail).toMatchObject({ minutes: 45, newExpiresAt: b.expiresAt });
  });
  test("each call extends again (not idempotent) and re-arms the expiry warning", async () => {
    const rec = createPlayground({ ownerKey: "a::b", ttlMin: 60 });
    rec.warned = true;
    const was = Date.parse(rec.expiresAt!);
    await extend(rec.id, { minutes: 30 });
    await extend(rec.id, { minutes: 30 });
    expect(Date.parse(getPlayground(rec.id)!.expiresAt!)).toBe(was + 60 * minute);
    expect(getPlayground(rec.id)!.warned).toBe(false);
    expect(readAdminAudit().entries).toHaveLength(2);
  });
  test("an already lapsed (not yet swept) expiry extends from now, never into the past", async () => {
    const rec = createPlayground({ ownerKey: "a::b", ttlMin: 60 });
    rec.expiresAt = new Date(Date.now() - 10 * minute).toISOString();
    const b = await (await extend(rec.id, { minutes: 30 })).json();
    const left = Date.parse(b.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(29 * minute);
    expect(left).toBeLessThanOrEqual(30 * minute + 1000);
  });
  test("a sleeping workspace is extended but not woken", async () => {
    const rec = createPlayground({ ownerKey: "a::b", ttlMin: 60 });
    rec.status = "sleeping";
    expect((await extend(rec.id, { minutes: 10 })).status).toBe(200);
    expect(getPlayground(rec.id)!.status).toBe("sleeping");
  });
  test("minutes validation: exactly 1..240 whole numbers", async () => {
    const rec = createPlayground({ ownerKey: "a::b", ttlMin: 60 });
    const was = rec.expiresAt;
    for (const bad of [0, -5, 1.5, 0.5, 241, 100000, 1e308, NaN, Infinity, "30", "", null, true, [30], {}, undefined]) {
      const r = await extend(rec.id, { minutes: bad });
      expect(r.status).toBe(400);
      expect((await r.json()).code).toBe("bad_minutes");
    }
    for (const body of ["{}", "not json", "[]", "null"]) expect((await extend(rec.id, body)).status).toBe(400);
    expect(getPlayground(rec.id)!.expiresAt).toBe(was!);
    expect(readAdminAudit().entries).toHaveLength(0);
    expect((await extend(rec.id, { minutes: 1 })).status).toBe(200);
    expect((await extend(rec.id, { minutes: 240 })).status).toBe(200);
  });
  test("unknown id 404, destroyed/ended workspace 409; neither is audited", async () => {
    expect((await extend("nope", { minutes: 30 })).status).toBe(404);
    const rec = createPlayground({ ownerKey: "a::b" });
    rec.status = "destroyed";
    const r = await extend(rec.id, { minutes: 30 });
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe("workspace_ended");
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("audit-first: when the audit cannot be written, 500 audit_unavailable and the expiry is untouched", async () => {
    const rec = createPlayground({ ownerKey: "a::b", ttlMin: 60 });
    const was = rec.expiresAt;
    process.env.AUDIT_FILE = "/proc/nope/admin-audit.jsonl";
    const r = await extend(rec.id, { minutes: 30 });
    expect(r.status).toBe(500);
    expect((await r.json()).code).toBe("audit_unavailable");
    expect(getPlayground(rec.id)!.expiresAt).toBe(was!);
    expect(takeNotices(rec.id)).toHaveLength(0);
  });
  test("a seat workspace is clamped to the seat's code expiry: clamped:true, the effective expiry, audited as clamped", async () => {
    const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
    const seatEnd = Date.now() + 50 * minute;
    await setSeatExpiry(seat!.id, seatEnd);
    const rec = createPlayground({ ownerKey: `seat:${seat!.id}::sid`, seatId: seat!.id, ttlMin: 30 });
    const r = await extend(rec.id, { minutes: 120 });
    expect(r.status).toBe(200);
    const b = await r.json();
    expect(b.clamped).toBe(true);
    expect(Date.parse(b.expiresAt)).toBe(seatEnd);
    expect(b.seatExpiresAt).toBe(new Date(seatEnd).toISOString());
    expect(getPlayground(rec.id)!.expiresAt).toBe(b.expiresAt);
    expect(readAdminAudit().entries[0]!.detail).toMatchObject({ minutes: 120, newExpiresAt: b.expiresAt, clamped: true });
  });
  test("a seat workspace already at the seat's expiry stays put (clamped, no gain), still 200", async () => {
    const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
    const seatEnd = Date.now() + 20 * minute;
    await setSeatExpiry(seat!.id, seatEnd);
    const rec = createPlayground({ ownerKey: `seat:${seat!.id}::sid`, seatId: seat!.id, ttlMin: 20 });
    rec.expiresAt = new Date(seatEnd).toISOString();
    const b = await (await extend(rec.id, { minutes: 30 })).json();
    expect(b.clamped).toBe(true);
    expect(b.expiresAt).toBe(new Date(seatEnd).toISOString());
  });
  test("a seat workspace with room under the seat expiry is not clamped; a revoked seat is 409", async () => {
    const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
    const rec = createPlayground({ ownerKey: `seat:${seat!.id}::sid`, seatId: seat!.id, ttlMin: 30 });
    expect((await (await extend(rec.id, { minutes: 30 })).json()).clamped).toBe(false);
    await app.request(`/api/admin/seats/${seat!.id}`, { method: "DELETE", headers: ADMIN_AUTH });
    const rec2 = createPlayground({ ownerKey: "x::y" });
    rec2.seatId = seat!.id;
    const r = await extend(rec2.id, { minutes: 30 });
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe("seat_ended");
  });
});

describe("pause / resume creation from the dashboard", () => {
  const state = async () => (await (await app.request("/api/dash/creation", { headers: adminH })).json()).paused;
  test("GET reads the same flag the token route sets; POST toggles it; both audit with the right actor", async () => {
    expect(await state()).toBe(false);
    const p = await post("/api/dash/creation", { paused: true });
    expect(p.status).toBe(200);
    expect((await p.json()).paused).toBe(true);
    expect(isCreationPaused()).toBe(true);
    // the token route sees and changes the very same state
    expect((await post("/api/admin/creation", { paused: false }, ADMIN_AUTH)).status).toBe(200);
    expect(await state()).toBe(false);
    await post("/api/dash/creation", { paused: true });
    await post("/api/admin/creation", { paused: true }, ADMIN_AUTH);
    expect(await state()).toBe(true);
    const e = readAdminAudit().entries.map((x) => `${x.actor}:${x.action}`);
    expect(e).toEqual(["token:pause-creation", "user:adm1:pause-creation", "token:resume-creation", "user:adm1:pause-creation"]);
  });
  test("the host overview bar (#73) reads the very same flag: dashboard POST, token route and a refused (unaudited) POST all agree", async () => {
    const ov = async () => ((await (await app.request("/api/dash/overview", { headers: adminH })).json()) as { creation: { paused: boolean } }).creation.paused;
    expect(await ov()).toBe(false);
    expect((await post("/api/dash/creation", { paused: true })).status).toBe(200);
    expect(await ov()).toBe(true);
    expect((await app.request("/api/admin/creation", { method: "POST", headers: { ...json, ...ADMIN_AUTH }, body: JSON.stringify({ paused: false }) })).status).toBe(200);
    expect(await ov()).toBe(false);
    process.env.AUDIT_FILE = "/proc/nope/audit.jsonl"; // dashboard is audit-first: refused, so the bar must not flip
    expect((await post("/api/dash/creation", { paused: true })).status).toBe(500);
    expect(await ov()).toBe(false);
  });
  test("body must be {paused: boolean}", async () => {
    for (const bad of [{}, { paused: "true" }, { paused: 1 }, { paused: null }, "garbage", "[]"]) {
      const r = await post("/api/dash/creation", bad);
      expect(r.status).toBe(400);
    }
    expect(readAdminAudit().entries).toHaveLength(0);
  });
  test("audit-first: unwritable audit => 500 and the state does not change", async () => {
    process.env.AUDIT_FILE = "/proc/nope/admin-audit.jsonl";
    const r = await post("/api/dash/creation", { paused: true });
    expect(r.status).toBe(500);
    expect((await r.json()).code).toBe("audit_unavailable");
    expect(isCreationPaused()).toBe(false);
    setCreationPaused(true);
    expect((await post("/api/dash/creation", { paused: false })).status).toBe(500);
    expect(isCreationPaused()).toBe(true);
  });
  test("paused: new creation refused, running workspaces untouched; resume restores creation", async () => {
    const mk = (k: string, ip: string) => app.request("/api/playgrounds", { method: "POST", headers: { ...json, "x-session-key": k, "x-real-client-ip": ip }, body: "{}" });
    const running = (await (await mk("runner", "192.0.2.61")).json()).id as string;
    await post("/api/dash/creation", { paused: true });
    const refused = await mk("newcomer", "192.0.2.62");
    expect(refused.status).toBe(503);
    expect((await refused.json()).code).toBe("paused");
    expect(getPlayground(running)!.status).toBe("active");
    expect(await driver.list()).toContain(running);
    await post("/api/dash/creation", { paused: false });
    const ok = await mk("newcomer", "192.0.2.62");
    expect(ok.status).toBe(201);
    for (const id of getAllPlaygroundIds()) await driver.destroy(id);
  });
});

describe("reconcile from the dashboard", () => {
  const rec = (body: unknown, qs = "", headers?: Record<string, string>) => post(`/api/dash/reconcile${qs}`, body, headers);
  test("dry run (body or ?dryRun=1) reports what WOULD go: ids and counts, removes nothing, audits nothing", async () => {
    const g = ghost();
    await driver.create(g);
    const live = createPlayground({ ownerKey: "a::b" });
    await driver.create(live.id);
    for (const r of [await rec({ dryRun: true }), await rec({}, "?dryRun=1")]) {
      expect(r.status).toBe(200);
      const b = await r.json();
      expect(b).toMatchObject({ dryRun: true, counts: { orphans: 1, lost: 0 } });
      expect(b.orphans).toEqual([g]);
      expect(JSON.stringify(b)).not.toContain(live.id);
    }
    expect(await driver.list()).toContain(g);
    expect(readAdminAudit().entries).toHaveLength(0);
    await driver.destroy(g); await driver.destroy(live.id);
  });
  test("a real run needs {confirm:true}: without it 400 and nothing is removed", async () => {
    const g = ghost();
    await driver.create(g);
    for (const body of [{}, { confirm: "true" }, { confirm: 1 }, { confirm: false }]) {
      const r = await rec(body);
      expect(r.status).toBe(400);
      expect((await r.json()).code).toBe("confirm_required");
    }
    expect(await driver.list()).toContain(g);
    expect(readAdminAudit().entries).toHaveLength(0);
    await driver.destroy(g);
  });
  test("real run removes orphans, reports {removed, errors, durationMs}, audits the start (counts) and the outcome", async () => {
    const a = ghost(), b = ghost();
    await driver.create(a); await driver.create(b);
    const live = createPlayground({ ownerKey: "a::b" });
    await driver.create(live.id);
    const r = await rec({ confirm: true });
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toMatchObject({ ok: true, removed: 2, errors: 0 });
    expect(typeof body.durationMs).toBe("number");
    const held = await driver.list();
    expect(held).not.toContain(a); expect(held).not.toContain(b); expect(held).toContain(live.id);
    const e = readAdminAudit().entries.reverse();
    expect(e.map((x) => `${x.actor}:${x.action}`)).toEqual(["user:adm1:reconcile", "user:adm1:reconcile-done"]);
    expect(e[0]!.detail).toMatchObject({ count: 2, status: "started" });
    expect(e[1]!.detail).toMatchObject({ count: 2, status: "errors=0" });
    const raw = JSON.stringify(e);
    expect(raw).not.toContain(a); // container/workspace names of orphans are not copied into the audit
    await driver.destroy(live.id);
  });
  test("a failing destroy counts as an error and is not reported as removed", async () => {
    const g = ghost();
    await driver.create(g);
    const orig = driver.destroy.bind(driver);
    (driver as any).destroy = async (id: string) => { if (id === g) throw new Error("boom"); return orig(id); };
    try {
      const b = await (await rec({ confirm: true })).json();
      expect(b).toMatchObject({ removed: 0, errors: 1 });
    } finally {
      (driver as any).destroy = orig;
      await driver.destroy(g);
    }
  });
  test("audit-first: unwritable audit => 500 audit_unavailable and the orphan is NOT removed", async () => {
    const g = ghost();
    await driver.create(g);
    process.env.AUDIT_FILE = "/proc/nope/admin-audit.jsonl";
    const r = await rec({ confirm: true });
    expect(r.status).toBe(500);
    expect((await r.json()).code).toBe("audit_unavailable");
    expect(await driver.list()).toContain(g);
    await driver.destroy(g);
  });
  test("only one real run at a time: a second gets 409 reconcile_running; it works again afterwards", async () => {
    const g = ghost();
    await driver.create(g);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = driver.destroy.bind(driver);
    (driver as any).destroy = async (id: string) => { if (id === g) await gate; return orig(id); };
    try {
      const first = rec({ confirm: true });
      await Bun.sleep(30);
      const second = await rec({ confirm: true });
      expect(second.status).toBe(409);
      expect((await second.json()).code).toBe("reconcile_running");
      const tok = await post("/api/admin/reconcile", {}, ADMIN_AUTH);
      expect(tok.status).toBe(409);
      release();
      expect((await first).status).toBe(200);
    } finally {
      (driver as any).destroy = orig;
      release();
    }
    expect((await rec({ confirm: true })).status).toBe(200);
  });
  test("bounded runtime: a stuck backend does not hang the run past the deadline", async () => {
    process.env.RECONCILE_TIMEOUT_MS = "150";
    const g = ghost();
    await driver.create(g);
    const orig = driver.destroy.bind(driver);
    (driver as any).destroy = async (id: string) => { if (id === g) await new Promise(() => {}); return orig(id); };
    try {
      const t0 = Date.now();
      const b = await (await rec({ confirm: true })).json();
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(b).toMatchObject({ removed: 0, errors: 1, timedOut: true });
      // the lock is released even though a destroy never returned
      expect((await rec({ dryRun: true })).status).toBe(200);
      expect((await rec({ confirm: true })).status).toBe(200);
    } finally {
      delete process.env.RECONCILE_TIMEOUT_MS;
      (driver as any).destroy = orig;
      await driver.destroy(g);
    }
  });
  test("the token route keeps its shape, shares the implementation, and audits as actor 'token'", async () => {
    const g = ghost();
    await driver.create(g);
    const r = await post("/api/admin/reconcile", {}, ADMIN_AUTH);
    const b = await r.json();
    expect(b.orphansDestroyed).toContain(g);
    expect(b.removed).toBeGreaterThanOrEqual(1);
    const e = readAdminAudit().entries.map((x) => `${x.actor}:${x.action}`);
    expect(e).toContain("token:reconcile");
  });
});

describe("reconcile safety: races and scope", () => {
  test("a workspace still being provisioned is never reaped, even when provisioning outlasts the 30 s grace", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const orig = driver.create.bind(driver);
    (driver as any).create = async (id: string, o?: unknown) => { await gate; return (orig as any)(id, o); };
    try {
      const creating = app.request("/api/playgrounds", { method: "POST", headers: { ...json, "x-session-key": "slow", "x-real-client-ip": "192.0.2.77" }, body: "{}" });
      await Bun.sleep(30);
      const id = getAllPlaygroundIds()[0]!;
      getPlayground(id)!.createdAt = new Date(Date.now() - 5 * minute).toISOString(); // slow cold start: way past the grace window
      const r = await reconcile();
      expect(r.lost).not.toContain(id);
      const plan = await reconcile({ dryRun: true });
      expect(plan.lost).not.toContain(id);
      release();
      const res = await creating;
      expect(res.status).toBe(201);
      expect(isProvisioning(id)).toBe(false);
      expect(getPlayground(id)!.status).toBe("active");
      expect(await driver.list()).toContain(id);
      await driver.destroy(id);
    } finally {
      (driver as any).create = orig;
      release();
    }
  });
  test("a half-created container whose record exists is not an orphan; once provisioning ends (even on failure) the in-flight mark is gone", async () => {
    const live = createPlayground({ ownerKey: "a::b" });
    await driver.create(live.id);
    const plan = await reconcile({ dryRun: true });
    expect(plan.orphans).not.toContain(live.id);
    await driver.destroy(live.id);

    const orig = driver.create.bind(driver);
    (driver as any).create = async () => { throw new Error("boom"); };
    try {
      const res = await app.request("/api/playgrounds", { method: "POST", headers: { ...json, "x-session-key": "fail-prov", "x-real-client-ip": "192.0.2.78" }, body: "{}" });
      expect(res.status).toBe(500);
      for (const id of getAllPlaygroundIds()) expect(isProvisioning(id)).toBe(false);
    } finally {
      (driver as any).create = orig;
    }
  });
  test("provisioning that finishes while reconcile destroys another orphan is never falsely marked lost against a stale list", async () => {
    const g = ghost();
    await driver.create(g);
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((r) => (releaseCreate = r));
    let releaseDestroy!: () => void;
    const destroyGate = new Promise<void>((r) => (releaseDestroy = r));
    let destroyStarted!: () => void;
    const onDestroy = new Promise<void>((r) => (destroyStarted = r));
    const origCreate = driver.create.bind(driver);
    const origDestroy = driver.destroy.bind(driver);
    let id = "";
    (driver as any).create = async (wsId: string, o?: unknown) => {
      if (wsId === id || id === "") { await createGate; }
      return (origCreate as any)(wsId, o);
    };
    (driver as any).destroy = async (wsId: string) => {
      if (wsId === g) { destroyStarted(); await destroyGate; }
      return origDestroy(wsId);
    };
    try {
      const creating = app.request("/api/playgrounds", { method: "POST", headers: { ...json, "x-session-key": "race-create", "x-real-client-ip": "192.0.2.79" }, body: "{}" });
      await Bun.sleep(20);
      id = getAllPlaygroundIds()[0]!;
      getPlayground(id)!.createdAt = new Date(Date.now() - 5 * minute).toISOString();
      const recRun = reconcile();
      await onDestroy;
      // Now provisioning finishes while reconcile is mid-destroy on `g`:
      releaseCreate();
      const createRes = await creating;
      expect(createRes.status).toBe(201);
      releaseDestroy();
      const r = await recRun;
      expect(r.orphansDestroyed).toContain(g);
      expect(r.lost).not.toContain(id);
      expect(getPlayground(id)!.status).toBe("active");
      await origDestroy(id);
    } finally {
      (driver as any).create = origCreate;
      (driver as any).destroy = origDestroy;
      releaseCreate();
      releaseDestroy();
    }
  });
  test("a guided session holds a workspace without a playground record and is never reaped as an orphan", async () => {
    const gRes = await app.request("/api/guided-sessions", {
      method: "POST",
      headers: { ...json, "x-test-user": "learner-1", "x-real-client-ip": "192.0.2.80" },
      body: JSON.stringify({ track: "demo-agent" }),
    });
    expect(gRes.status).toBe(201);
    const gId = (await gRes.json()).id as string;
    const dry = await reconcile({ dryRun: true });
    expect(dry.orphans).not.toContain(gId);
    const real = await reconcile();
    expect(real.orphansDestroyed).not.toContain(gId);
    expect(await driver.list()).toContain(gId);
    await driver.destroy(gId);
  });
  test("backend list() failure fails closed (502 backend_unavailable, live workspaces untouched, lock released)", async () => {
    const live = createPlayground({ ownerKey: "a::b" });
    live.createdAt = new Date(Date.now() - 5 * minute).toISOString();
    await driver.create(live.id);
    const origList = driver.list.bind(driver);
    (driver as any).list = async () => { throw new Error("docker proxy down"); };
    try {
      const r = await post("/api/dash/reconcile", { confirm: true });
      expect(r.status).toBe(502);
      expect((await r.json()).code).toBe("backend_unavailable");
      expect(getPlayground(live.id)!.status).toBe("active");
    } finally {
      (driver as any).list = origList;
    }
    expect((await post("/api/dash/reconcile", { confirm: true })).status).toBe(200);
    await driver.destroy(live.id);
  });
  test("local driver ignores internal underscore directories such as _grading and _grading-unsafe", async () => {
    mkdirSync(join(process.env.PLAYGROUND_ROOT!, "_grading"), { recursive: true });
    mkdirSync(join(process.env.PLAYGROUND_ROOT!, "_grading-unsafe"), { recursive: true });
    const dry = await reconcile({ dryRun: true });
    expect(dry.orphans).toEqual([]);
    const real = await reconcile();
    expect(real.orphansDestroyed).toEqual([]);
  });
  test("local driver lists only real directories with a safe name: never files, symlinks, dotfiles, dotted or spaced names", async () => {
    const root = process.env.PLAYGROUND_ROOT!;
    mkdirSync(join(root, "good-ws-1"), { recursive: true });
    for (const d of [".hidden", "has space", "a.b", "_internal"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "afile"), "x");
    symlinkSync(tmpdir(), join(root, "linkdir"));
    expect(await driver.list()).toEqual(["good-ws-1"]);
    const real = await reconcile();
    expect(real.orphansDestroyed).toEqual(["good-ws-1"]);
    for (const d of [".hidden", "has space", "a.b", "_internal"]) expect(existsSync(join(root, d))).toBe(true);
    expect(existsSync(join(root, "afile"))).toBe(true);
    expect(existsSync(tmpdir())).toBe(true);
  });
  test("local driver list(): a missing root is empty, any other error fails closed (reconcile 502, nothing marked lost)", async () => {
    expect(await driver.list()).toEqual([]); // root not created yet
    const live = createPlayground({ ownerKey: "a::b" });
    live.createdAt = new Date(Date.now() - 5 * minute).toISOString();
    writeFileSync(process.env.PLAYGROUND_ROOT!, "i am a file, not a directory"); // readdir -> ENOTDIR
    await expect(driver.list()).rejects.toBeDefined();
    const r = await post("/api/dash/reconcile", { confirm: true });
    expect(r.status).toBe(502);
    expect(getPlayground(live.id)!.status).toBe("active");
  });
  test("a workspace created while a slow list() ran is never judged lost against that older list", async () => {
    const orig = driver.list.bind(driver);
    let rec: ReturnType<typeof createPlayground> | undefined;
    (driver as { list: () => Promise<string[]> }).list = async () => {
      const l = await orig();
      await new Promise((r) => setTimeout(r, 40));
      return l;
    };
    try {
      rec = createPlayground({ ownerKey: "a::b" });
      rec.createdAt = new Date(Date.now() - 30_000 + 20).toISOString(); // inside the grace window at the START of the run, outside it 40 ms later
      const r = await reconcile();
      expect(r.lost).not.toContain(rec.id);
      expect(getPlayground(rec.id)!.status).toBe("active");
    } finally {
      (driver as { list: () => Promise<string[]> }).list = orig;
    }
  });
  test("a lost record is reported in the dry run and only marked on the real run", async () => {
    const live = createPlayground({ ownerKey: "a::b" }); // no workspace in the backend
    live.createdAt = new Date(Date.now() - 5 * minute).toISOString();
    const plan = await reconcile({ dryRun: true });
    expect(plan.lost).toContain(live.id);
    expect(getPlayground(live.id)!.status).toBe("active");
    await reconcile();
    expect(getPlayground(live.id)!.status).toBe("destroyed");
  });
  test("docker list is scoped to rfy.workspace-labelled resources and fails closed on non-zero exit", async () => {
    const src = await Bun.file(join(import.meta.dir, "../src/drivers/docker.ts")).text();
    const list = src.slice(src.indexOf("async list()"), src.indexOf("async diskUsageBytes"));
    expect(list).toContain("label=${LABEL}");
    expect(list).toContain("r.exitCode !== 0");
    expect(src).toMatch(/const LABEL = "rfy\.workspace"/);
    expect(list).toContain("SAFE_WORKSPACE_ID.test"); // `<no value>`, empty and odd label values are never workspace ids
  });
});

describe("secrets, rate limits, pause wake-blocking, and token act-first policy", () => {
  test("extending a seat workspace never leaks the seat code or model key in response or audit log", async () => {
    const [seat] = await addSeats([{ label: "Ada", key: "sk-live-CANARYKEY-123456" }]);
    const rec = createPlayground({ ownerKey: `seat:${seat!.id}::sid`, seatId: seat!.id, ttlMin: 30 });
    const r = await extend(rec.id, { minutes: 30 });
    expect(r.status).toBe(200);
    const bodyText = await r.text();
    const auditRaw = readFileSync(process.env.AUDIT_FILE!, "utf8");
    for (const secret of ["CANARYKEY", seat!.code, seat!.code.replace("-", "")]) {
      expect(bodyText).not.toContain(secret);
      expect(auditRaw).not.toContain(secret);
    }
  });

  test("dashboard rate-limit buckets apply to extend, creation, and reconcile (429 + Retry-After + no-store)", async () => {
    const rec = createPlayground({ ownerKey: "a::b", ttlMin: 30 });
    process.env.RATE_DASH_ACCOUNT_BURST = "2";
    process.env.RATE_DASH_ACCOUNT_PER_MIN = "1";
    expect((await app.request("/api/dash/creation", { headers: adminH })).status).toBe(200);
    expect((await post("/api/dash/reconcile", { dryRun: true })).status).toBe(200);
    const limited = await extend(rec.id, { minutes: 30 });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(limited.headers.get("cache-control")).toContain("no-store");
  });

  test("paused creation blocks waking a sleeping workspace while leaving active workspaces working", async () => {
    const mk = (k: string, ip: string) => app.request("/api/playgrounds", { method: "POST", headers: { ...json, "x-session-key": k, "x-real-client-ip": ip }, body: "{}" });
    const activeId = (await (await mk("active-user", "192.0.2.91")).json()).id as string;
    const sleepId = (await (await mk("sleep-user", "192.0.2.92")).json()).id as string;
    getPlayground(sleepId)!.status = "sleeping";

    expect((await post("/api/dash/creation", { paused: true })).status).toBe(200);
    const wake = await app.request(`/api/playgrounds/${sleepId}/heartbeat`, { method: "POST" });
    expect(wake.status).toBe(503);
    expect(getPlayground(sleepId)!.status).toBe("sleeping");

    expect((await app.request(`/api/playgrounds/${activeId}/files`)).status).toBe(200);
    expect((await app.request(`/api/playgrounds/${activeId}/heartbeat`, { method: "POST" })).status).toBe(200);

    await driver.destroy(activeId);
    await driver.destroy(sleepId);
  });

  test("token routes act first and record best-effort even when the audit file cannot be written", async () => {
    const g = ghost();
    await driver.create(g);
    process.env.AUDIT_FILE = "/proc/nope/admin-audit.jsonl";
    const pauseRes = await post("/api/admin/creation", { paused: true }, ADMIN_AUTH);
    expect(pauseRes.status).toBe(200);
    expect(isCreationPaused()).toBe(true);
    const recRes = await post("/api/admin/reconcile", {}, ADMIN_AUTH);
    expect(recRes.status).toBe(200);
    expect((await recRes.json()).orphansDestroyed).toContain(g);
  });
});
