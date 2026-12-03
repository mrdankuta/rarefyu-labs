import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { clearPlaygrounds, getPlayground, setCreationPaused } from "../src/playgrounds";
import { resetSeatsCache, revokeSeat, setSeatExpiry } from "../src/seats";
import { startServer } from "../src/server";
import { TEST_ADMIN_TOKEN } from "./setup";

const KEY = "sk-live-HIBERNATE-KEY-123456";
const admin = { "content-type": "application/json", authorization: `Bearer ${TEST_ADMIN_TOKEN}` };
const json = { "content-type": "application/json" };
let dir: string;
const api = startServer(0);

beforeAll(() => { process.env.ENFORCE_OWNERSHIP = "1"; });
afterAll(() => { process.env.ENFORCE_OWNERSHIP = "0"; api.stop(true); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seat-hib-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.ADMIN_TOKEN = TEST_ADMIN_TOKEN;
  delete process.env.SEATS_REQUIRED;
  resetSeatsCache();
  clearPlaygrounds();
});
afterEach(() => {
  delete process.env.SEATS_FILE;
  rmSync(dir, { recursive: true, force: true });
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
const sidOf = (res: Response) => /rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
const as = (sid: string) => ({ cookie: `rfy_sid=${sid}` });

async function newSeat(label = "Ada") {
  const res = await post("/api/admin/seats", { seats: [{ label, key: KEY }] }, admin);
  expect(res.status).toBe(201);
  return (await res.json()).seats[0] as { id: string; code: string };
}

async function claim(code: string, headers: Record<string, string> = {}) {
  const res = await post("/api/playgrounds", { seatCode: code }, headers);
  return { res, sid: sidOf(res), pg: res.status < 300 ? await res.clone().json() : null };
}

const openWs = (id: string, sid: string) =>
  new Promise<WebSocket | null>((resolve) => {
    const ws = new WebSocket(`ws://localhost:${api.port}/ws/terminal?session=${id}&term=t1`, { headers: as(sid) } as never);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => resolve(null);
    setTimeout(() => resolve(null), 3000);
  });

const closed = (ws: WebSocket) => new Promise<boolean>((r) => { ws.onclose = () => r(true); setTimeout(() => r(false), 3000); });

describe("seat leave / hibernate vs explicit delete", () => {
  test("public record exposes isSeat without leaking seatId", async () => {
    const s = await newSeat();
    const seatClaim = await claim(s.code, { "x-real-client-ip": "198.51.100.10" });
    expect(seatClaim.pg.isSeat).toBe(true);
    expect(JSON.stringify(seatClaim.pg)).not.toContain("seatId");

    const plainRes = await post("/api/playgrounds", {}, { "x-real-client-ip": "198.51.100.11" });
    expect(plainRes.status).toBe(201);
    const plain = await plainRes.json();
    expect(plain.isSeat).toBe(false);
  });

  test("hibernating a seat workspace preserves files, closes sockets, and resumes via seat code", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code, { "x-real-client-ip": "198.51.100.20" });

    // Create a learner file in the workspace
    const put = await app.request(`/api/playgrounds/${pg.id}/files/content`, {
      method: "PUT",
      headers: { ...json, ...as(sid) },
      body: JSON.stringify({ path: "notes/work.txt", content: "keep my work safe\n" }),
    });
    expect(put.status).toBe(200);

    const ws = (await openWs(pg.id, sid))!;
    expect(ws).not.toBeNull();
    const wsClosed = closed(ws);

    // Hibernate
    const hib = await app.request(`/api/playgrounds/${pg.id}/hibernate`, { method: "POST", headers: as(sid) });
    expect(hib.status).toBe(200);
    const hibBody = await hib.json();
    expect(hibBody.ok).toBe(true);
    expect(hibBody.status).toBe("sleeping");
    expect(getPlayground(pg.id)?.status).toBe("sleeping");
    expect(await wsClosed).toBe(true);

    // /api/workspaces/current still sees the paused seat workspace
    const cur = await app.request("/api/workspaces/current", { headers: as(sid) });
    expect(cur.status).toBe(200);
    const curBody = await cur.json();
    expect(curBody.id).toBe(pg.id);
    expect(curBody.status).toBe("sleeping");

    // Re-entering the same seat code wakes and resumes the same workspace with files intact
    const reclaimed = await claim(s.code, { ...as(sid), "x-real-client-ip": "198.51.100.20" });
    expect(reclaimed.res.status).toBe(200);
    expect(reclaimed.pg.id).toBe(pg.id);
    expect(reclaimed.pg.resumed).toBe(true);
    expect(reclaimed.pg.status).toBe("active");

    const fileRes = await app.request(`/api/playgrounds/${pg.id}/files/content?path=notes/work.txt`, { headers: as(sid) });
    expect(fileRes.status).toBe(200);
    expect((await fileRes.json()).content).toBe("keep my work safe\n");
  });

  test("re-entering the seat code from a different device after hibernate rotates owner and preserves files", async () => {
    const s = await newSeat();
    const first = await claim(s.code, { "x-real-client-ip": "198.51.100.30" });
    await app.request(`/api/playgrounds/${first.pg.id}/files/content`, {
      method: "PUT",
      headers: { ...json, ...as(first.sid) },
      body: JSON.stringify({ path: "app.js", content: "console.log('hi');\n" }),
    });
    expect((await app.request(`/api/playgrounds/${first.pg.id}/hibernate`, { method: "POST", headers: as(first.sid) })).status).toBe(200);

    const second = await claim(s.code, { "x-real-client-ip": "198.51.100.31" });
    expect(second.res.status).toBe(200);
    expect(second.pg.id).toBe(first.pg.id);
    expect(second.pg.status).toBe("active");
    expect(second.sid).not.toBe(first.sid);

    // New device has the file; old device is told seat_moved
    const f2 = await app.request(`/api/playgrounds/${second.pg.id}/files/content?path=app.js`, { headers: as(second.sid) });
    expect(f2.status).toBe(200);
    expect((await f2.json()).content).toBe("console.log('hi');\n");

    const f1 = await app.request(`/api/playgrounds/${first.pg.id}/files`, { headers: as(first.sid) });
    expect(f1.status).toBe(403);
    expect((await f1.json()).code).toBe("seat_moved");
  });

  test("reclaiming a hibernated seat honors creation pause", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code, { "x-real-client-ip": "198.51.100.40" });
    await app.request(`/api/playgrounds/${pg.id}/hibernate`, { method: "POST", headers: as(sid) });

    setCreationPaused(true);
    try {
      const blocked = await claim(s.code, { ...as(sid), "x-real-client-ip": "198.51.100.40" });
      expect(blocked.res.status).toBe(503);
      expect((await blocked.res.json()).code).toBe("paused");
    } finally {
      setCreationPaused(false);
    }
  });

  test("explicit DELETE destroys the workspace and removes files; re-entering starts fresh", async () => {
    const s = await newSeat();
    const first = await claim(s.code, { "x-real-client-ip": "198.51.100.50" });
    await app.request(`/api/playgrounds/${first.pg.id}/files/content`, {
      method: "PUT",
      headers: { ...json, ...as(first.sid) },
      body: JSON.stringify({ path: "secret.txt", content: "should be gone" }),
    });

    const del = await app.request(`/api/playgrounds/${first.pg.id}`, { method: "DELETE", headers: as(first.sid) });
    expect(del.status).toBe(200);
    expect(getPlayground(first.pg.id)?.status).toBe("destroyed");

    const delAgain = await app.request(`/api/playgrounds/${first.pg.id}`, { method: "DELETE", headers: as(first.sid) });
    expect(delAgain.status).toBe(200);
    expect(await delAgain.json()).toEqual({ ok: true });

    const second = await claim(s.code, { ...as(first.sid), "x-real-client-ip": "198.51.100.50" });
    expect(second.res.status).toBe(201);
    expect(second.pg.id).not.toBe(first.pg.id);
    const oldFile = await app.request(`/api/playgrounds/${second.pg.id}/files/content?path=secret.txt`, { headers: as(second.sid) });
    expect(oldFile.status).toBe(404);
  });

  test("hibernate enforces ownership and fails closed on revoked or expired seats", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code, { "x-real-client-ip": "198.51.100.60" });

    const stranger = await app.request(`/api/playgrounds/${pg.id}/hibernate`, {
      method: "POST",
      headers: { cookie: "rfy_sid=not-the-owner" },
    });
    expect(stranger.status).toBe(403);

    await revokeSeat(s.id);
    const revoked = await app.request(`/api/playgrounds/${pg.id}/hibernate`, { method: "POST", headers: as(sid) });
    expect(revoked.status).toBe(404);
    expect((await revoked.json()).code).toBe("seat_revoked");

    const s2 = await newSeat("Ben");
    const c2 = await claim(s2.code, { "x-real-client-ip": "198.51.100.61" });
    await setSeatExpiry(s2.id, Date.now() - 1);
    const expired = await app.request(`/api/playgrounds/${c2.pg.id}/hibernate`, { method: "POST", headers: as(c2.sid) });
    expect(expired.status).toBe(404);
    expect((await expired.json()).code).toBe("seat_expired");
  });
});
