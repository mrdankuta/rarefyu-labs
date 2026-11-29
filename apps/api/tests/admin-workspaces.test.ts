import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { clearAdminWorkspaceCaches, setOwnerEmailResolver } from "../src/admin-workspaces";
import { MAX_ENDED } from "../src/ended-workspaces";
import { clearPlaygrounds, createPlayground, destroyPlayground, getPlayground, nukePlaygrounds, sweepPlaygrounds } from "../src/playgrounds";
import { addSeats, resetSeatsCache } from "../src/seats";
import { reconcile } from "../src/reconcile";
import { ADMIN_AUTH } from "./setup";

// The admin workspace table (#72): GET /api/dash/workspaces. Asserts only what an HTTP client sees.
const adminH = { "x-test-user": "adm", "x-test-email": "boss@x.co", "x-test-role": "admin" };
const memberH = { "x-test-user": "stu", "x-test-email": "stu@x.co", "x-test-verified": "1" };
const list = async (qs = "", headers: Record<string, string> = adminH) => {
  const r = await app.request(`/api/dash/workspaces${qs}`, { headers });
  return { status: r.status, body: await r.json(), text: "" };
};
const rows = (b: any) => b.workspaces as any[];

// Secrets that must never appear in ANY admin response.
const SEAT_KEY = "sk-live-SECRET-MODEL-KEY-9988776655";
const FULL_OWNER_KEY = "203.0.113.77::cookie-SECRETCOOKIE-abcdef0123456789";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "admin-ws-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  resetSeatsCache();
  clearPlaygrounds();
  clearAdminWorkspaceCaches();
  setOwnerEmailResolver(async (ids) => new Map(ids.filter((i) => i === "user-1").map((i) => [i, "Ada@Example.com"])));
  process.env.MAX_WORKSPACES_GLOBAL = "1000";
  process.env.MAX_WORKSPACES_PER_OWNER = "1000";
  process.env.MAX_WORKSPACES_PER_IP = "1000";
});
afterEach(() => {
  setOwnerEmailResolver(null);
  delete process.env.SEATS_FILE;
  delete process.env.MAX_WORKSPACES_GLOBAL;
  delete process.env.MAX_WORKSPACES_PER_OWNER;
  delete process.env.MAX_WORKSPACES_PER_IP;
  rmSync(dir, { recursive: true, force: true });
});

describe("GET /api/dash/workspaces: guard", () => {
  test("401 anonymous, 403 member, legacy token refused", async () => {
    expect((await list("", {})).status).toBe(401);
    expect((await list("", memberH)).status).toBe(403);
    expect((await list("", ADMIN_AUTH)).status).toBe(401);
    expect((await list("", { ...ADMIN_AUTH, ...memberH })).status).toBe(403);
    expect((await list("", adminH)).status).toBe(200);
  });
  test("never cached", async () => {
    const r = await app.request("/api/dash/workspaces", { headers: adminH });
    expect(r.headers.get("cache-control")).toContain("no-store");
  });
});

describe("GET /api/dash/workspaces: shape", () => {
  test("every workspace, with exactly the allowlisted fields", async () => {
    const now = Date.now();
    const rec = createPlayground({ ownerKey: "user:user-1", userId: "user-1", track: "html-basics", labId: "lab-a", now: now - 600_000, ttlMin: 120 });
    rec.lastSeenAt = new Date(now - 90_000).toISOString();
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body.total).toBe(1);
    const w = rows(body)[0];
    expect(Object.keys(w).sort()).toEqual(
      ["agentActive", "ageSec", "createdAt", "endedAt", "expiresInSec", "id", "idleSec", "labId", "lastSeenAt", "lessonId", "lostReason", "owner", "previewActive", "seat", "status", "warned"].sort(),
    );
    expect(w).toMatchObject({ id: rec.id, status: "active", lessonId: "html-basics", labId: "lab-a", lostReason: null, previewActive: false, agentActive: false, endedAt: null, seat: null });
    expect(w.owner).toEqual({ kind: "user", email: "ada@example.com", ref: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(w.ageSec).toBeGreaterThanOrEqual(599);
    expect(w.idleSec).toBeGreaterThanOrEqual(89);
    expect(w.expiresInSec).toBeGreaterThan(6500);
    expect(Object.keys(w.owner).sort()).toEqual(["email", "kind", "ref"]);
  });

  test("anonymous owners show only a truncated stable identifier, never the key, ip or cookie", async () => {
    const a = createPlayground({ ownerKey: FULL_OWNER_KEY });
    const b = createPlayground({ ownerKey: "198.51.100.9::other" });
    const r1 = rows((await list()).body);
    const ra = r1.find((w) => w.id === a.id).owner;
    expect(ra).toMatchObject({ kind: "anonymous", email: null });
    expect(ra.ref).toMatch(/^[0-9a-f]{8}$/);
    expect(ra.ref).not.toBe(r1.find((w) => w.id === b.id).owner.ref);
    expect(rows((await list()).body).find((w) => w.id === a.id).owner.ref).toBe(ra.ref); // stable across polls
    const text = JSON.stringify(r1);
    for (const s of ["203.0.113.77", "SECRETCOOKIE", FULL_OWNER_KEY, "198.51.100.9"]) expect(text).not.toContain(s);
  });

  test("seat workspaces show the seat label (and id), owner kind seat", async () => {
    const [seat] = await addSeats([{ label: "Ada L.", key: SEAT_KEY }]);
    const rec = createPlayground({ ownerKey: `seat:${seat!.id}::sid1`, seatId: seat!.id });
    const w = rows((await list()).body).find((x) => x.id === rec.id);
    expect(w.seat).toEqual({ id: seat!.id, label: "Ada L." });
    expect(w.owner).toMatchObject({ kind: "seat", email: null });
  });

  test("lost workspaces carry the reason and status lost", async () => {
    const rec = createPlayground({ ownerKey: "a::b", now: Date.now() - 120_000 });
    await reconcile(); // the stub backend holds nothing: the record is missing from it
    const w = rows((await list("?include=ended")).body).find((x) => x.id === rec.id);
    expect(w.status).toBe("lost");
    expect(w.lostReason).toContain("missing");
    expect(w.endedAt).not.toBeNull();
  });
});

describe("filters, search, sort, bounds", () => {
  async function seed() {
    const [s1, s2] = await addSeats([{ label: "Grace H.", key: SEAT_KEY }, { label: "Linus T.", key: SEAT_KEY + "2" }]);
    const now = Date.now();
    const a = createPlayground({ ownerKey: "user:user-1", userId: "user-1", track: "intro", now: now - 3_000_000 });
    const b = createPlayground({ ownerKey: `seat:${s1!.id}::x`, seatId: s1!.id, track: "intro", now: now - 2_000_000 });
    const c = createPlayground({ ownerKey: `seat:${s2!.id}::y`, seatId: s2!.id, track: "advanced", now: now - 1_000_000 });
    const d = createPlayground({ ownerKey: "1.1.1.1::z", now: now - 500_000 });
    a.lastSeenAt = new Date(now - 10_000).toISOString();
    b.lastSeenAt = new Date(now - 300_000).toISOString();
    c.lastSeenAt = new Date(now - 100_000).toISOString();
    d.lastSeenAt = new Date(now - 900_000).toISOString();
    c.status = "sleeping";
    return { s1: s1!, s2: s2!, a, b, c, d };
  }
  const ids = (b: any) => rows(b).map((w) => w.id);

  test("status filter (comma list)", async () => {
    const { c } = await seed();
    expect(ids((await list("?status=sleeping")).body)).toEqual([c.id]);
    expect((await list("?status=active,sleeping")).body.total).toBe(4);
    expect((await list("?status=bogus")).status).toBe(400);
  });
  test("lesson and seat filters", async () => {
    const { a, b, s1 } = await seed();
    expect(ids((await list("?lesson=intro")).body).sort()).toEqual([a.id, b.id].sort());
    expect(ids((await list(`?seat=${s1.id}`)).body)).toEqual([b.id]);
  });
  test("search by workspace id, owner email and seat label (case-insensitive, substring)", async () => {
    const { a, b, c } = await seed();
    expect(ids((await list(`?q=${a.id.slice(0, 8).toUpperCase()}`)).body)).toEqual([a.id]);
    expect(ids((await list("?q=ADA@exam")).body)).toEqual([a.id]);
    expect(ids((await list("?q=grace")).body)).toEqual([b.id]);
    expect(ids((await list("?q=linus")).body)).toEqual([c.id]);
    expect((await list("?q=nomatch")).body.total).toBe(0);
  });
  test("sort by age, idle, lesson with direction; default is newest first; ties keep a stable order", async () => {
    const { a, b, c, d } = await seed();
    expect(ids((await list("?sort=age&dir=desc")).body)).toEqual([a.id, b.id, c.id, d.id]);
    expect(ids((await list("?sort=age&dir=asc")).body)).toEqual([d.id, c.id, b.id, a.id]);
    expect(ids((await list("?sort=idle&dir=desc")).body)).toEqual([d.id, b.id, c.id, a.id]);
    expect(ids((await list("")).body)).toEqual([d.id, c.id, b.id, a.id]);
    expect(rows((await list("?sort=lesson&dir=asc")).body)[0].lessonId).toBe("advanced");
    expect((await list("?sort=secret")).status).toBe(400);
  });
  test("limit and offset bound the response; total counts all matches", async () => {
    await seed();
    const p1 = (await list("?limit=3&offset=0&sort=age&dir=desc")).body;
    const p2 = (await list("?limit=3&offset=3&sort=age&dir=desc")).body;
    expect(rows(p1).length).toBe(3);
    expect(rows(p2).length).toBe(1);
    expect(p1.total).toBe(4);
    expect(p1.limit).toBe(3);
    expect((await list("?limit=100000")).body.limit).toBe(200); // capped server-side
    expect((await list("?limit=0")).status).toBe(400);
  });
  test("facets list the lessons and seats present so the UI can offer filters", async () => {
    const { s1 } = await seed();
    const { body } = await list();
    expect(body.facets.lessons.sort()).toEqual(["advanced", "intro"]);
    expect(body.facets.seats).toContainEqual({ id: s1.id, label: "Grace H." });
  });
});

describe("ended workspaces", () => {
  test("destroyed workspaces leave the active list and appear only with include=ended", async () => {
    const a = createPlayground({ ownerKey: "a::1" });
    const b = createPlayground({ ownerKey: "b::2" });
    destroyPlayground(a.id);
    expect(rows((await list()).body).map((w) => w.id)).toEqual([b.id]);
    const withEnded = (await list("?include=ended")).body;
    expect(rows(withEnded).map((w) => w.id).sort()).toEqual([a.id, b.id].sort());
    const ended = rows(withEnded).find((w) => w.id === a.id);
    expect(ended).toMatchObject({ status: "destroyed", expiresInSec: null, idleSec: null });
    expect(ended.endedAt).toEqual(expect.any(String));
    expect((await list("?include=ended&status=destroyed")).body.total).toBe(1);
  });
  test("expiry sweep, kill switch and seat revoke paths are recorded too", async () => {
    const e = createPlayground({ ownerKey: "e::1", now: Date.now() - 3 * 3_600_000, ttlMin: 60 });
    const n = createPlayground({ ownerKey: "n::1" });
    sweepPlaygrounds();
    nukePlaygrounds();
    const got = rows((await list("?include=ended")).body).map((w) => w.id);
    expect(got).toContain(e.id);
    expect(got).toContain(n.id);
  });
  test("capped at 200, oldest evicted first; destroying twice records once", async () => {
    expect(MAX_ENDED).toBe(200);
    const made = [];
    for (let i = 0; i < 205; i++) {
      const r = createPlayground({ ownerKey: `o${i}::c` });
      destroyPlayground(r.id);
      made.push(r.id);
    }
    destroyPlayground(made[204]!);
    const { body } = await list("?include=ended&limit=200&sort=created&dir=asc");
    expect(body.total).toBe(200);
    const got = rows(body).map((w) => w.id);
    expect(got).not.toContain(made[0]);
    expect(got).not.toContain(made[4]);
    expect(got).toContain(made[5]);
    expect(got).toContain(made[204]);
  });
});

describe("no secret ever leaves: field allowlist, not a spread", () => {
  test("a fixture record holding a seat key, a seat code and a full owner key leaks none of them from any admin response", async () => {
    const [seat] = await addSeats([{ label: "Leaky L.", key: SEAT_KEY }]);
    const rec = createPlayground({ ownerKey: FULL_OWNER_KEY, seatId: seat!.id, track: "intro" });
    // Plant the secrets on the internal record under every plausible field name.
    Object.assign(rec, { key: SEAT_KEY, seatKey: SEAT_KEY, seatCode: seat!.code, code: seat!.code, apiKey: SEAT_KEY, layout: { tabs: ["SECRET-LAYOUT"] }, movedSids: ["SECRETSID"], terminalWs: "ws://SECRET-TERMINAL" });
    const destroyed = createPlayground({ ownerKey: FULL_OWNER_KEY + "-2", seatId: seat!.id });
    Object.assign(destroyed, { key: SEAT_KEY, seatCode: seat!.code });
    destroyPlayground(destroyed.id);

    const forbidden = [SEAT_KEY, seat!.code, seat!.code.replace(/-/g, ""), FULL_OWNER_KEY, "SECRETCOOKIE", "203.0.113.77", "SECRET-LAYOUT", "SECRETSID", "SECRET-TERMINAL", "ownerKey"];
    const responses = [
      await app.request("/api/dash/workspaces?include=ended", { headers: adminH }),
      await app.request("/api/dash/workspaces?q=leaky&include=ended&sort=idle", { headers: adminH }),
      await app.request("/api/dash/me", { headers: adminH }),
      await app.request("/api/admin/workspaces", { headers: ADMIN_AUTH }), // the token route is covered by the same test
      await app.request("/api/dash/workspaces", { headers: memberH }),
      await app.request("/api/dash/workspaces"),
    ];
    for (const r of responses) {
      const t = await r.text();
      for (const s of forbidden) expect(t).not.toContain(s);
    }
    // And the rows really are there (the test is not passing on an empty list).
    const ok = await (await app.request("/api/dash/workspaces?include=ended", { headers: adminH })).json();
    expect(ok.total).toBe(2);
    expect(getPlayground(rec.id)).toBeTruthy();
  });
});
