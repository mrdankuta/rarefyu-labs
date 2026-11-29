import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { clearAdminWorkspaceCaches, configureAdminWorkspaces, MAX_FIELD, setOwnerEmailResolver } from "../src/admin-workspaces";
import { listEnded, MAX_ENDED } from "../src/ended-workspaces";
import { endSeatWorkspace } from "../src/lifecycle";
import { clearPlaygrounds, createPlayground, destroyPlayground, nukePlaygrounds, sweepPlaygrounds } from "../src/playgrounds";
import { addSeats, resetSeatsCache } from "../src/seats";
import { reconcile } from "../src/reconcile";

// Review of #72: data bounds, legacy records, cache stampedes, and "recorded exactly once" on every way a workspace ends.
const adminH = { "x-test-user": "adm", "x-test-email": "boss@x.co", "x-test-role": "admin" };
const get = async (qs = "") => (await app.request(`/api/dash/workspaces${qs}`, { headers: adminH })).json() as Promise<any>;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "admin-ws-h-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  resetSeatsCache();
  clearPlaygrounds();
  clearAdminWorkspaceCaches();
  setOwnerEmailResolver(async () => new Map());
  configureAdminWorkspaces({ agentActive: () => false });
  for (const k of ["MAX_WORKSPACES_GLOBAL", "MAX_WORKSPACES_PER_OWNER", "MAX_WORKSPACES_PER_IP"]) process.env[k] = "100000";
});
afterEach(() => {
  setOwnerEmailResolver(null);
  configureAdminWorkspaces({ agentActive: () => false });
  delete process.env.SEATS_FILE;
  for (const k of ["MAX_WORKSPACES_GLOBAL", "MAX_WORKSPACES_PER_OWNER", "MAX_WORKSPACES_PER_IP"]) delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("student-controlled strings are bounded and inert", () => {
  test("a multi-megabyte labId or lesson id cannot bloat the response; markup is returned as data, not interpreted", async () => {
    const huge = "<img src=x onerror=alert(1)>".repeat(100_000);
    createPlayground({ ownerKey: "a::b", labId: huge, track: huge });
    const r = await app.request("/api/dash/workspaces", { headers: adminH });
    const text = await r.text();
    expect(text.length).toBeLessThan(5_000);
    const w = JSON.parse(text).workspaces[0];
    expect(w.labId.length).toBeLessThanOrEqual(MAX_FIELD + 1);
    expect(w.lessonId.length).toBeLessThanOrEqual(MAX_FIELD + 1);
    expect(r.headers.get("content-type")).toContain("application/json");
  });
  test("a long search string is accepted but only the first 200 characters are used (and it is a substring match, not a pattern)", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    expect((await get(`?q=${"(a+)+$".repeat(50)}`)).total).toBe(0);
    expect((await get(`?q=${encodeURIComponent(".*")}`)).total).toBe(0); // "." and "*" are literal
    expect((await get(`?q=${rec.id}`)).total).toBe(1);
  });
  test("the search also finds the short owner handle the table shows", async () => {
    createPlayground({ ownerKey: "a::b" });
    const ref = (await get()).workspaces[0].owner.ref;
    expect((await get(`?q=${ref}`)).total).toBe(1);
  });
  test("owner handles are not a plain hash of the key (an IPv4 address could be brute-forced back from one)", async () => {
    const { createHash } = await import("node:crypto");
    createPlayground({ ownerKey: "203.0.113.5::c" });
    const ref = (await get()).workspaces[0].owner.ref;
    expect(ref).not.toBe(createHash("sha256").update("203.0.113.5::c").digest("hex").slice(0, 8));
  });
});

describe("legacy and damaged records do not break the table", () => {
  test("no owner key, no dates, unknown fields: still one row, numbers null, nothing throws", async () => {
    const ok = createPlayground({ ownerKey: "c::d" });
    const rec = createPlayground({ ownerKey: "a::b" }) as any;
    delete rec.ownerKey; rec.createdAt = "garbage"; rec.lastSeenAt = undefined; rec.expiresAt = undefined; rec.warned = undefined;
    const res = await app.request("/api/dash/workspaces?sort=age", { headers: adminH });
    expect(res.status).toBe(200);
    const b = (await res.json()) as any;
    expect(b.total).toBe(2);
    const w = b.workspaces.find((x: any) => x.id === rec.id);
    expect(w).toMatchObject({ ageSec: null, idleSec: null, expiresInSec: null, warned: false });
    expect(w.owner.kind).toBe("anonymous");
    expect(b.workspaces.find((x: any) => x.id === ok.id).ageSec).toBeGreaterThanOrEqual(0);
    for (const s of ["status", "owner", "seat", "lesson", "age", "expires", "idle", "activity", "created"]) expect((await app.request(`/api/dash/workspaces?sort=${s}`, { headers: adminH })).status).toBe(200);
  });
  test("preview and agent flags only claim anything for a workspace that is active", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    configureAdminWorkspaces({ agentActive: () => true });
    expect((await get()).workspaces[0].agentActive).toBe(true);
    rec.status = "sleeping";
    expect((await get()).workspaces[0].agentActive).toBe(false);
  });
});

describe("caches: one lookup however many tabs", () => {
  test("two cold polls at once share one email query; the answer is cached; a failing lookup is not cached", async () => {
    let calls = 0;
    let fail = true;
    setOwnerEmailResolver(async (ids) => { calls++; await Bun.sleep(20); if (fail) throw new Error("db down"); return new Map(ids.map((i) => [i, `${i}@x.co`])); });
    createPlayground({ ownerKey: "user:u1", userId: "u1" });
    const [a, b] = await Promise.all([get(), get()]);
    expect(calls).toBe(1);
    expect(a.workspaces[0].owner.email).toBeNull();
    expect(b.workspaces[0].owner.email).toBeNull();
    fail = false;
    expect((await get()).workspaces[0].owner.email).toBe("u1@x.co"); // the failure was not remembered
    expect(calls).toBe(2);
    await get(); await get();
    expect(calls).toBe(2); // cached
  });
  test("the email lookup is one batched call for all owners, never one per row", async () => {
    const batches: number[] = [];
    setOwnerEmailResolver(async (ids) => { batches.push(ids.length); return new Map(); });
    for (let i = 0; i < 60; i++) createPlayground({ ownerKey: `user:u${i}`, userId: `u${i}` });
    await get("?limit=200");
    expect(batches).toEqual([60]);
  });
});

describe("ended list: every way a workspace ends is recorded exactly once", () => {
  const countOf = (id: string) => listEnded().filter((e) => e.rec.id === id).length;
  test("explicit destroy (and a second destroy)", () => {
    const r = createPlayground({ ownerKey: "a::1" });
    destroyPlayground(r.id); destroyPlayground(r.id);
    expect(countOf(r.id)).toBe(1);
  });
  test("expiry sweep (and a second sweep)", () => {
    const r = createPlayground({ ownerKey: "a::2", now: Date.now() - 3 * 3_600_000, ttlMin: 60 });
    sweepPlaygrounds(); sweepPlaygrounds();
    expect(countOf(r.id)).toBe(1);
  });
  test("kill switch (and a second one)", () => {
    const r = createPlayground({ ownerKey: "a::3" });
    nukePlaygrounds(); nukePlaygrounds();
    expect(countOf(r.id)).toBe(1);
  });
  test("seat revoke and seat expiry", async () => {
    const [s1, s2] = await addSeats([{ label: "A", key: "k-aaaaaaaaaaaa" }, { label: "B", key: "k-bbbbbbbbbbbb" }]);
    const a = createPlayground({ ownerKey: `seat:${s1!.id}::x`, seatId: s1!.id });
    const b = createPlayground({ ownerKey: `seat:${s2!.id}::y`, seatId: s2!.id });
    await endSeatWorkspace(a.id, "revoked"); await endSeatWorkspace(a.id, "revoked");
    await endSeatWorkspace(b.id, "expired");
    expect(countOf(a.id)).toBe(1);
    expect(countOf(b.id)).toBe(1);
  });
  test("reconciler marks a missing workspace lost (and a second pass does not duplicate it)", async () => {
    const r = createPlayground({ ownerKey: "a::5", now: Date.now() - 120_000 });
    await reconcile(); await reconcile();
    expect(countOf(r.id)).toBe(1);
  });
  test("only allowlisted fields ever leave, even for ended records that carry extra data", async () => {
    const r = createPlayground({ ownerKey: "203.0.113.7::SECRETCOOKIE" });
    Object.assign(r, { terminalWs: "ws://SECRET", key: "SECRETKEY" });
    destroyPlayground(r.id);
    const t = await (await app.request("/api/dash/workspaces?include=ended", { headers: adminH })).text();
    for (const s of ["SECRET", "203.0.113.7", "terminalWs"]) expect(t).not.toContain(s);
  });
  test("churn: 1,000 workspaces created and destroyed keep exactly the newest 200, in order", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 1000; i++) { const r = createPlayground({ ownerKey: `o${i}::c` }); ids.push(r.id); destroyPlayground(r.id); }
    expect(listEnded().length).toBe(MAX_ENDED);
    expect(listEnded().map((e) => e.rec.id)).toEqual(ids.slice(-MAX_ENDED));
    const b = await get("?include=ended&limit=200");
    expect(b.total).toBe(MAX_ENDED);
  });
});
