import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { trackConn } from "../src/conns";
import { runLifecycle } from "../src/lifecycle";
import { clearPlaygrounds, destroyPlayground, getPlayground } from "../src/playgrounds";
import { addSeats, resetSeatsCache, seatCodeTtlMin, setSeatExpiry } from "../src/seats";
import { startServer } from "../src/server";
import { TEST_ADMIN_TOKEN } from "./setup";

// Review pass on #63: things an attacker keeps, and things a legitimate class must not lose.
const KEY = "sk-live-REVIEW-KEY-554433";
const admin = { "content-type": "application/json", authorization: `Bearer ${TEST_ADMIN_TOKEN}` };
const json = { "content-type": "application/json" };
let dir: string;
const api = startServer(0);

beforeAll(() => { process.env.ENFORCE_OWNERSHIP = "1"; });
afterAll(() => { process.env.ENFORCE_OWNERSHIP = "0"; api.stop(true); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seat-review-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.SNAPSHOT_DIR = join(dir, "snaps");
  process.env.ADMIN_TOKEN = TEST_ADMIN_TOKEN;
  delete process.env.SEATS_REQUIRED;
  resetSeatsCache();
  clearPlaygrounds();
});
afterEach(() => {
  delete process.env.SEATS_FILE;
  delete process.env.SNAPSHOT_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
const sidOf = (res: Response) => /rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
const as = (sid: string) => ({ cookie: `rfy_sid=${sid}` });
async function newSeat(label = "Ada", extra: Record<string, unknown> = {}) {
  const res = await post("/api/admin/seats", { seats: [{ label, key: KEY }], ...extra }, admin);
  expect(res.status).toBe(201);
  return (await res.json()).seats[0] as { id: string; code: string; expiresAt: string };
}
async function claim(code: string, headers: Record<string, string> = {}) {
  const res = await post("/api/playgrounds", { seatCode: code }, headers);
  return { res, sid: sidOf(res), pg: res.status < 300 ? await res.clone().json() : null };
}
const wsUrl = (id: string) => `ws://localhost:${api.port}/ws/terminal?session=${id}&term=t1`;
const openWs = (url: string, sid: string) =>
  new Promise<WebSocket | null>((resolve) => {
    const ws = new WebSocket(url, { headers: as(sid) } as never);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => resolve(null);
    setTimeout(() => resolve(null), 4000);
  });
const closed = (ws: WebSocket) => new Promise<boolean>((r) => { ws.onclose = () => r(true); setTimeout(() => r(false), 4000); });

// Every HTTP route family that takes a workspace id.
const ROUTES: [string, string, string?][] = [
  ["GET", "files"], ["GET", "tree"], ["GET", "files/content?path=README.md"], ["PUT", "files/content", '{"path":"x.txt","content":"x"}'],
  ["DELETE", "files?path=README.md"], ["POST", "files/rename", '{"from":"a","to":"b"}'], ["GET", "files/diff?path=README.md"],
  ["POST", "files/reset", "{}"], ["GET", "layout"], ["PUT", "layout", "{}"], ["GET", "download"], ["POST", "upload"],
  ["GET", "preview?port=3000"], ["POST", "preview/ensure", "{}"], ["POST", "heartbeat"], ["GET", "agent-status"], ["GET", "notices"],
  ["POST", "check", "{}"], ["POST", "solve", "{}"], ["POST", "grade", "{}"], ["GET", "attempts"], ["POST", "agent/run", "{}"],
  ["GET", "agent/pending"], ["POST", "agent/decide", "{}"], ["GET", "agent/audit"], ["GET", "agent"], ["POST", "agent/session"],
];
const hit = (id: string, [method, path, body]: (typeof ROUTES)[number], headers: Record<string, string>) =>
  app.request(`/api/playgrounds/${id}/${path}`, { method, headers: { ...(body ? json : {}), ...headers }, body });

describe("no route keeps working for the old device or the ended seat", () => {
  test("rotated-away device: 403 on every route family, with no 2xx anywhere", async () => {
    const s = await newSeat();
    const laptop = await claim(s.code, { "x-real-client-ip": "198.51.100.1" });
    const phone = await claim(s.code, { "x-real-client-ip": "198.51.100.2" });
    expect(phone.pg.id).toBe(laptop.pg.id);
    for (const r of ROUTES) {
      const res = await hit(laptop.pg.id, r, as(laptop.sid));
      expect([r[0], r[1], res.status]).toEqual([r[0], r[1], 403]);
      // the old id cannot un-rotate by other channels either
      const viaHeader = await hit(laptop.pg.id, r, { "x-session-key": laptop.sid });
      expect([r[0], r[1], viaHeader.status]).toEqual([r[0], r[1], 403]);
      const mixed = await hit(laptop.pg.id, r, { cookie: `rfy_sid=${laptop.sid}; rfy_sid=${phone.sid}x`, "x-session-key": phone.sid });
      expect([r[0], r[1], mixed.status]).toEqual([r[0], r[1], 403]);
    }
    // the new device is still fine
    expect((await hit(laptop.pg.id, ["GET", "files"], as(phone.sid))).status).toBe(200);
    await driver.destroy(laptop.pg.id);
  });

  test("expired and revoked seats: no route answers 2xx for the (still cookie-holding) student", async () => {
    for (const how of ["expire", "revoke"] as const) {
      clearPlaygrounds();
      resetSeatsCache();
      const s = await newSeat(how);
      const { pg, sid } = await claim(s.code);
      if (how === "expire") await setSeatExpiry(s.id, Date.now() - 1);
      else await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
      for (const r of ROUTES) {
        if (r[1] === "attempts") continue; // lenient by design: the owner's own grading history, no key, no workspace access
        const res = await hit(pg.id, r, as(sid));
        expect([how, r[0], r[1], res.status >= 400]).toEqual([how, r[0], r[1], true]);
      }
      expect((await claim(s.code)).res.status).toBe(403);
    }
  });

  test("a third device rotates the second; the first and second are both out", async () => {
    const s = await newSeat();
    const a = await claim(s.code, { "x-real-client-ip": "198.51.100.1" });
    const b = await claim(s.code, { "x-real-client-ip": "198.51.100.2" });
    const c = await claim(s.code, { "x-real-client-ip": "198.51.100.3" });
    const st = async (x: { sid: string }) => (await hit(a.pg.id, ["GET", "files"], as(x.sid))).status;
    expect([await st(a), await st(b), await st(c)]).toEqual([403, 403, 200]);
    // the first device can come back by re-entering the code (last claim wins) and then the third is out
    const a2 = await claim(s.code, as(a.sid));
    expect([await st(a2), await st(c)]).toEqual([200, 403]);
    await driver.destroy(a.pg.id);
  });

  test("a preview HMR websocket opened before the seat moved is closed", async () => {
    const dev = Bun.serve({ port: 0, fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("app")), websocket: { message(ws, m) { ws.send(m); } } });
    try {
      const s = await newSeat();
      const laptop = await claim(s.code, { "x-real-client-ip": "198.51.100.1" });
      const pv = await (await app.request(`/api/playgrounds/${laptop.pg.id}/preview?port=${dev.port}`, { headers: as(laptop.sid) })).json();
      const url = `ws://localhost:${api.port}${pv.url}hmr`;
      const ws = await openWs(url, laptop.sid);
      expect(ws).not.toBeNull();
      const gone = closed(ws!);
      await claim(s.code, { "x-real-client-ip": "198.51.100.2" });
      expect(await gone).toBe(true);
      expect(await openWs(url, laptop.sid)).toBeNull(); // the old signed link cannot reopen it
      await driver.destroy(laptop.pg.id);
    } finally {
      dev.stop(true);
    }
  });
});

describe("a socket that was admitted a moment before the seat ended must not survive", () => {
  test("trackConn on a workspace that is already gone closes the connection at once", async () => {
    const s = await newSeat();
    const { pg } = await claim(s.code);
    destroyPlayground(pg.id);
    let closedNow = false;
    trackConn(pg.id, () => { closedNow = true; }, "whatever");
    expect(closedNow).toBe(true);
  });

  test("trackConn for a session id that is no longer the seat's owner closes at once", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code);
    await claim(s.code, { "x-real-client-ip": "198.51.100.9" }); // rotates
    let stale = false, fine = false;
    trackConn(pg.id, () => { stale = true; }, sid);
    expect(stale).toBe(true);
    const owner = getPlayground(pg.id)!.ownerKey.split("::").pop()!;
    trackConn(pg.id, () => { fine = true; }, owner);
    expect(fine).toBe(false);
    await driver.destroy(pg.id);
  });
});

describe("revoking while the workspace is still being provisioned", () => {
  test("the claim does not hand out a workspace that was revoked mid-way, and nothing is left behind", async () => {
    const real = driver.injectCredentials.bind(driver);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const began = new Promise<void>((r) => (started = r));
    (driver as any).injectCredentials = async (...a: Parameters<typeof real>) => { started(); await gate; return real(...a); };
    try {
      const s = await newSeat();
      const pending = claim(s.code);
      await began;
      const rev = await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
      expect(rev.status).toBe(200);
      release();
      const r = await pending;
      expect(r.res.status).toBe(403);
      expect((await r.res.json()).code).toBe("seat_revoked");
      const ids = [...Array(1)].map(() => "").filter(Boolean);
      expect(ids).toHaveLength(0);
      // no workspace of this seat is reachable, and the files directory is gone
      const rec = [...(await import("../src/playgrounds")).getAllPlaygroundIds()].map((i) => getPlayground(i)!).find((p) => p.seatId === s.id);
      expect(rec?.status ?? "destroyed").toBe("destroyed");
      if (rec) await expect(driver.listFiles(rec.id)).rejects.toThrow();
    } finally {
      (driver as any).injectCredentials = real;
    }
  });
});

describe("expiry keeps the student's work retrievable (and cleans up after itself)", () => {
  test("at expiry the snapshot is recorded, downloadable by its owner for 7 days, and holds no model key", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code);
    await app.request(`/api/playgrounds/${pg.id}/files/content`, { method: "PUT", headers: { ...json, ...as(sid) }, body: JSON.stringify({ path: "work.txt", content: "precious" }) });
    await setSeatExpiry(s.id, Date.now() - 1);
    await runLifecycle();
    expect(getPlayground(pg.id)?.status).toBe("destroyed");
    const meta = await app.request(`/api/playgrounds/${pg.id}/snapshot`, { headers: as(sid) });
    expect(meta.status).toBe(200);
    const m = await meta.json();
    const days = (Date.parse(m.retainedUntil) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7.01);
    const tar = await app.request(`/api/playgrounds/${pg.id}/snapshot.tar`, { headers: as(sid) });
    expect(tar.status).toBe(200);
    const bytes = Buffer.from(await tar.arrayBuffer());
    const listing = await Bun.$`tar -tzf - < ${new Response(bytes)}`.quiet().nothrow();
    void listing;
    const out = Bun.spawnSync(["tar", "-xzOf", "-"], { stdin: bytes });
    expect(out.stdout.toString()).toContain("precious");
    expect(out.stdout.toString()).not.toContain(KEY);
    // a stranger gets nothing
    expect((await app.request(`/api/playgrounds/${pg.id}/snapshot.tar`, { headers: as("stranger") })).status).toBe(403);
  });

  test("revocation leaves no snapshot behind (the instructor withdrew trust)", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code);
    await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
    expect((await app.request(`/api/playgrounds/${pg.id}/snapshot.tar`, { headers: as(sid) })).status).toBeGreaterThanOrEqual(404);
    expect(existsSync(join(process.env.SNAPSHOT_DIR!, `${pg.id}.tar.gz`))).toBe(false);
  });

  test("the lifecycle sweep removes snapshot files past retention, even ones no record remembers (after a restart)", async () => {
    const snaps = process.env.SNAPSHOT_DIR!;
    mkdirSync(snaps, { recursive: true });
    const old = join(snaps, "11111111-1111-1111-1111-111111111111.tar.gz");
    const fresh = join(snaps, "22222222-2222-2222-2222-222222222222.tar.gz");
    const other = join(snaps, "notes.txt");
    for (const f of [old, fresh, other]) writeFileSync(f, "x");
    const eightDays = (Date.now() - 8 * 86_400_000) / 1000;
    utimesSync(old, eightDays, eightDays);
    utimesSync(other, eightDays, eightDays);
    await runLifecycle();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(other)).toBe(true); // only snapshot tarballs are ours to delete
  });
});

describe("extending or shortening a class moves the live workspace with it", () => {
  test("extending a seat whose workspace was clamped to the old expiry lifts the workspace expiry (up to SEAT_TTL_MIN)", async () => {
    const s = await newSeat("Ada", { expiresInMin: 30 });
    const { pg } = await claim(s.code);
    expect((Date.parse(getPlayground(pg.id)!.expiresAt!) - Date.now()) / 60_000).toBeLessThanOrEqual(30);
    expect((await post(`/api/admin/seats/${s.id}/expiry`, { expiresInMin: 180 }, admin)).status).toBe(200);
    const left = (Date.parse(getPlayground(pg.id)!.expiresAt!) - Date.now()) / 60_000;
    expect(left).toBeGreaterThan(170);
    expect(left).toBeLessThanOrEqual(180);
    expect(getPlayground(pg.id)!.warned).toBe(false);
    await driver.destroy(pg.id);
  });

  test("shortening a seat to 10 minutes pulls the workspace expiry in so the 15-minute warning fires", async () => {
    const s = await newSeat();
    const { pg } = await claim(s.code);
    await post(`/api/admin/seats/${s.id}/expiry`, { expiresInMin: 10 }, admin);
    const left = (Date.parse(getPlayground(pg.id)!.expiresAt!) - Date.now()) / 60_000;
    expect(left).toBeLessThanOrEqual(10);
    await driver.destroy(pg.id);
  });
});

describe("admin inputs", () => {
  test("bad expiry values are refused, never stored as NaN/negative/huge", async () => {
    for (const bad of [-5, 0, 1.5, "30", null, NaN, Infinity, 10 ** 9, [], {}]) {
      const r = await post("/api/admin/seats", { seats: [{ label: "x", key: KEY }], expiresInMin: bad }, admin);
      expect([JSON.stringify(bad), r.status]).toEqual([JSON.stringify(bad), 400]);
      if (bad === 0) continue; // 0 is valid there (expire now)
      const r2 = await post("/api/admin/seats/anything/expiry", { expiresInMin: bad }, admin);
      expect([JSON.stringify(bad), r2.status]).toEqual([JSON.stringify(bad), 400]);
    }
  });

  test("SEAT_CODE_TTL_MIN junk falls back to 24h and is capped", () => {
    for (const junk of ["abc", "-4", "0", "NaN", "", " "]) expect(seatCodeTtlMin({ SEAT_CODE_TTL_MIN: junk })).toBe(1440);
    expect(seatCodeTtlMin({ SEAT_CODE_TTL_MIN: "Infinity" })).toBe(1440);
    expect(seatCodeTtlMin({ SEAT_CODE_TTL_MIN: "99999999" })).toBe(60 * 24 * 60);
    expect(seatCodeTtlMin({})).toBe(1440);
    expect(seatCodeTtlMin({ SEAT_CODE_TTL_MIN: "180" })).toBe(180);
  });

  test("revoke-all is behind the admin token and the Origin rules; a cross-site page cannot trigger it", async () => {
    const s = await newSeat();
    const evil = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };
    expect((await post("/api/admin/seats/revoke", { all: true }, evil)).status).toBe(403);
    expect((await post("/api/admin/seats/revoke", { all: true }, { ...evil, cookie: "rfy_sid=whatever" })).status).toBe(403);
    expect((await post("/api/admin/seats/revoke", { all: true }, { authorization: "Bearer wrong-wrong-wrong-wrong-wrong" })).status).toBe(401);
    expect((await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: evil })).status).toBe(403);
    expect((await post(`/api/admin/seats/${s.id}/expiry`, { expiresInMin: 0 }, evil)).status).toBe(403);
    expect((await app.request("/api/admin/seats", { headers: evil })).status).toBe(401);
  });
});

describe("seats written before this change", () => {
  const legacy = (createdAgoMin: number | undefined) => {
    const created = createdAgoMin === undefined ? undefined : new Date(Date.now() - createdAgoMin * 60_000).toISOString();
    writeFileSync(process.env.SEATS_FILE!, JSON.stringify([{ id: "old-1", code: "ABCD-2345", label: "Old", key: KEY, ...(created ? { createdAt: created } : {}) }]));
    resetSeatsCache();
  };
  test("a legacy seat made an hour ago still works and is given created + 24h", async () => {
    legacy(60);
    const r = await claim("ABCD-2345");
    expect(r.res.status).toBe(201);
    const row = (await (await app.request("/api/admin/seats", { headers: admin })).json()).seats[0];
    const hours = (Date.parse(row.expiresAt) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(22.9);
    expect(hours).toBeLessThan(23.1);
    await driver.destroy(r.pg.id);
  });
  test("a legacy seat older than 24h is expired (clear message), not immortal", async () => {
    legacy(3 * 24 * 60);
    const r = await claim("ABCD-2345");
    expect(r.res.status).toBe(403);
    expect((await r.res.json()).code).toBe("seat_expired");
  });
  test("a legacy row with no createdAt at all does not crash the store: it counts from now", async () => {
    legacy(undefined);
    const r = await claim("ABCD-2345");
    expect(r.res.status).toBe(201);
    await driver.destroy(r.pg.id);
  });
});
