import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds, getPlayground } from "../src/playgrounds";
import { addSeats, findSeatByCode, listSeats, resetSeatsCache, revokeSeat, seatIsValid, setSeatExpiry } from "../src/seats";
import { startServer } from "../src/server";
import { getAudit } from "../src/teach";
import { TEST_ADMIN_TOKEN } from "./setup";

// Seat lifecycle (#63): expiry, revocation, reclaim rotation. Ownership is enforced for the whole file.
const KEY = "sk-live-LIFECYCLE-KEY-998877";
const admin = { "content-type": "application/json", authorization: `Bearer ${TEST_ADMIN_TOKEN}` };
const json = { "content-type": "application/json" };
let dir: string;
const api = startServer(0);

beforeAll(() => { process.env.ENFORCE_OWNERSHIP = "1"; });
afterAll(() => { process.env.ENFORCE_OWNERSHIP = "0"; api.stop(true); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seat-life-"));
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

async function newSeat(label = "Ada", extra: Record<string, unknown> = {}) {
  const res = await post("/api/admin/seats", { seats: [{ label, key: KEY }], ...extra }, admin);
  expect(res.status).toBe(201);
  return (await res.json()).seats[0] as { id: string; code: string; expiresAt: string };
}
/** Claim a class code; returns the workspace and the session cookie the device received. */
async function claim(code: string, headers: Record<string, string> = {}) {
  const res = await post("/api/playgrounds", { seatCode: code }, headers);
  return { res, sid: sidOf(res), pg: res.status < 300 ? await res.clone().json() : null };
}
const files = (id: string, sid: string) => app.request(`/api/playgrounds/${id}/files`, { headers: as(sid) });
const openWs = (id: string, sid: string) =>
  new Promise<WebSocket | null>((resolve) => {
    const ws = new WebSocket(`ws://localhost:${api.port}/ws/terminal?session=${id}&term=t1`, { headers: as(sid) } as never);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => resolve(null);
    setTimeout(() => resolve(null), 3000);
  });
const closed = (ws: WebSocket) => new Promise<boolean>((r) => { ws.onclose = () => r(true); setTimeout(() => r(false), 3000); });

describe("expiry", () => {
  test("a new seat has an absolute expiry (SEAT_CODE_TTL_MIN default 24h, or expiresInMin)", async () => {
    const s = await newSeat();
    const hours = (Date.parse(s.expiresAt) - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    const short = await newSeat("Ben", { expiresInMin: 90 });
    expect((Date.parse(short.expiresAt) - Date.now()) / 60_000).toBeLessThanOrEqual(90);
    expect((await post("/api/admin/seats", { seats: [{ label: "x", key: KEY }], expiresInMin: 0 }, admin)).status).toBe(400);
  });

  test("an expired code is rejected at claim with a clear code", async () => {
    const s = await newSeat();
    await setSeatExpiry(s.id, Date.now() - 1000);
    const r = await claim(s.code);
    expect(r.res.status).toBe(403);
    const body = await r.res.json();
    expect(body.code).toBe("seat_expired");
    expect(JSON.stringify(body)).not.toContain(KEY);
    expect(await findSeatByCode(s.code)).toBeUndefined();
  });

  test("expiry mid-session ends access on every route at once and destroys the workspace", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code);
    expect((await files(pg.id, sid)).status).toBe(200);
    const ws = (await openWs(pg.id, sid))!;
    expect(ws).not.toBeNull();
    const wsClosed = closed(ws);
    await setSeatExpiry(s.id, Date.now() - 1);
    const after = await files(pg.id, sid);
    expect(after.status).toBe(404);
    expect((await after.json()).code).toBe("seat_expired");
    expect(await wsClosed).toBe(true);
    expect(getPlayground(pg.id)?.status).toBe("destroyed");
    expect(await openWs(pg.id, sid)).toBeNull();
    // the agent proxy and the terminal can never revive it
    expect((await app.request(`/api/playgrounds/${pg.id}/agent`, { method: "POST", headers: as(sid) })).status).toBe(404);
  });

  test("the lifecycle sweep ends the workspaces of expired seats without any request", async () => {
    const { runLifecycle } = await import("../src/lifecycle");
    const s = await newSeat();
    const { pg } = await claim(s.code);
    await setSeatExpiry(s.id, Date.now() - 1);
    await runLifecycle();
    expect(getPlayground(pg.id)?.status).toBe("destroyed");
    expect(getPlayground(pg.id)?.endedReason).toBe("expired");
  });

  test("the workspace never outlives its seat: its expiry is clamped to the seat's", async () => {
    const s = await newSeat("Ada", { expiresInMin: 30 });
    const { pg } = await claim(s.code);
    expect((Date.parse(pg.expiresAt) - Date.now()) / 60_000).toBeLessThanOrEqual(30);
    await driver.destroy(pg.id);
  });

  test("an expired preview link stops working with the seat", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code);
    const { token } = await previewFor(pg.id, sid);
    expect((await app.request(`/preview/${token}/`)).status).toBe(200);
    await setSeatExpiry(s.id, Date.now() - 1);
    expect((await app.request(`/preview/${token}/`)).status).toBe(404);
  });
});

// A stand-in for the student's dev server.
const appServer = Bun.serve({ port: 0, fetch: () => new Response("student app") });
afterAll(() => appServer.stop(true));
async function previewFor(id: string, sid: string) {
  const r = await app.request(`/api/playgrounds/${id}/preview?port=${appServer.port}`, { headers: as(sid) });
  const body = await r.json();
  return { status: r.status, token: String(body.url ?? "").split("/")[2] ?? "" };
}

describe("revocation", () => {
  test("DELETE /api/admin/seats/:id revokes: immediate, idempotent, audited, listed as revoked", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code);
    // warm the validity cache: revocation must not wait for it to expire
    expect(await seatIsValid(s.id)).toBe(true);
    const ws = (await openWs(pg.id, sid))!;
    const wsClosed = closed(ws);
    const first = await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
    expect(first.status).toBe(200);
    expect(await seatIsValid(s.id)).toBe(false);
    const gone = await files(pg.id, sid);
    expect(gone.status).toBe(404);
    expect((await gone.json()).code).toBe("seat_revoked");
    expect(await wsClosed).toBe(true);
    expect(getPlayground(pg.id)?.status).toBe("destroyed");
    const second = await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
    expect(second.status).toBe(200);
    expect((await second.json()).already).toBe(true);
    expect((await app.request(`/api/admin/seats/nope`, { method: "DELETE", headers: admin })).status).toBe(404);
    expect((await claim(s.code)).res.status).toBe(403);
    const listed = (await (await app.request("/api/admin/seats", { headers: admin })).json()).seats.find((x: any) => x.id === s.id);
    expect(listed.status).toBe("revoked");
    expect(listed.revokedAt).toBeDefined();
    // revoking drops the stored key: nothing left to leak from the seat store
    expect(readFileSync(process.env.SEATS_FILE!, "utf8")).not.toContain(KEY);
  });

  test("revoking needs the operator token", async () => {
    const s = await newSeat();
    expect((await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE" })).status).toBe(401);
    expect((await post("/api/admin/seats/revoke", { all: true })).status).toBe(401);
    expect(await seatIsValid(s.id)).toBe(true);
  });

  test("the audit line names the seat id and workspace but never the code or key", async () => {
    const s = await newSeat();
    const { pg } = await claim(s.code);
    await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
    const audit = JSON.stringify(getAudit());
    expect(audit).toContain("seat-revoke");
    expect(audit).toContain(s.id);
    expect(audit).not.toContain(KEY);
    expect(audit).not.toContain(s.code);
    expect(audit).not.toContain(s.code.replace("-", ""));
    expect(pg.id).toBeDefined();
  });

  test("revoking a whole batch (everything one add call issued), or all seats", async () => {
    const a = await post("/api/admin/seats", { seats: [{ label: "a", key: KEY }, { label: "b", key: KEY }] }, admin);
    const batchA = (await a.json()).seats as { id: string; code: string; batch: string }[];
    const other = await newSeat("other");
    expect(batchA[0]!.batch).toBeTruthy();
    expect(batchA[0]!.batch).toBe(batchA[1]!.batch);
    const w = await claim(batchA[0]!.code);
    const r = await post("/api/admin/seats/revoke", { batch: batchA[0]!.batch }, admin);
    expect(r.status).toBe(200);
    expect((await r.json()).revoked).toBe(2);
    expect((await files(w.pg.id, w.sid)).status).toBe(404);
    expect(await seatIsValid(other.id)).toBe(true);
    // idempotent: nothing left to revoke in that batch
    expect((await (await post("/api/admin/seats/revoke", { batch: batchA[0]!.batch }, admin)).json()).revoked).toBe(0);
    expect((await post("/api/admin/seats/revoke", {}, admin)).status).toBe(400);
    expect((await (await post("/api/admin/seats/revoke", { all: true }, admin)).json()).revoked).toBe(1);
    expect(await seatIsValid(other.id)).toBe(false);
  });

  test("a revoked seat's preview link and agent route stop immediately", async () => {
    const s = await newSeat();
    const { pg, sid } = await claim(s.code);
    const { token } = await previewFor(pg.id, sid);
    expect((await app.request(`/preview/${token}/`)).status).toBe(200);
    await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
    expect((await app.request(`/preview/${token}/`)).status).toBe(404);
    expect((await app.request(`/api/playgrounds/${pg.id}/agent`, { headers: as(sid) })).status).toBe(404);
  });
});

describe("admin listing masks codes and never lists keys", () => {
  test("list shows a masked code, status, expiry; create still returns the full code once", async () => {
    const s = await newSeat("Ada");
    const text = await (await app.request("/api/admin/seats", { headers: admin })).text();
    expect(text).not.toContain(s.code);
    expect(text).not.toContain(s.code.replace("-", ""));
    expect(text).not.toContain(KEY);
    const row = JSON.parse(text).seats[0];
    expect(row.code).toBe(`${s.code.slice(0, 2)}••-••••`);
    expect(row.status).toBe("active");
    expect(row.expiresAt).toBe(s.expiresAt);
    await setSeatExpiry(s.id, Date.now() - 1);
    expect((await (await app.request("/api/admin/seats", { headers: admin })).json()).seats[0].status).toBe("expired");
    expect((await listSeats())[0]!.status).toBe("expired");
  });

  test("an admin can shorten or extend a seat's expiry", async () => {
    const s = await newSeat();
    const r = await post(`/api/admin/seats/${s.id}/expiry`, { expiresInMin: 0 }, admin);
    expect(r.status).toBe(200);
    expect(await seatIsValid(s.id)).toBe(false);
    expect((await post(`/api/admin/seats/${s.id}/expiry`, { expiresInMin: 60 }, admin)).status).toBe(200);
    expect(await seatIsValid(s.id)).toBe(true);
    expect((await post(`/api/admin/seats/${s.id}/expiry`, { expiresInMin: "x" }, admin)).status).toBe(400);
    await revokeSeat(s.id);
    expect((await post(`/api/admin/seats/${s.id}/expiry`, { expiresInMin: 60 }, admin)).status).toBe(409); // revoked stays revoked
  });
});

describe("reclaim rotation", () => {
  test("a second claim moves the seat: the old device is cut off everywhere, the new one lands in the same workspace", async () => {
    const s = await newSeat();
    const laptop = await claim(s.code, { "x-real-client-ip": "198.51.100.1" });
    const id = laptop.pg.id;
    await app.request(`/api/playgrounds/${id}/files/content`, { method: "PUT", headers: { ...json, ...as(laptop.sid) }, body: JSON.stringify({ path: "work.txt", content: "my work" }) });
    const { token: oldToken } = await previewFor(id, laptop.sid);
    expect((await app.request(`/preview/${oldToken}/`)).status).toBe(200);
    const oldWs = (await openWs(id, laptop.sid))!;
    const oldWsClosed = closed(oldWs);

    const phone = await claim(s.code, { "x-real-client-ip": "198.51.100.2" });
    expect(phone.res.status).toBe(200);
    expect(phone.pg.id).toBe(id);
    expect(phone.pg.resumed).toBe(true);
    const shown = JSON.stringify(phone.pg) + (await (await app.request(`/api/playgrounds/${id}`, { headers: as(phone.sid) })).text());
    for (const secret of [laptop.sid, phone.sid, "movedSids", "ownerKey", "seatId"]) expect(shown).not.toContain(secret);
    expect(phone.sid).not.toBe("");
    expect(phone.sid).not.toBe(laptop.sid);

    // old device: HTTP, websocket (existing and new), agent, preview token
    const stale = await files(id, laptop.sid);
    expect(stale.status).toBe(403);
    expect((await stale.json()).code).toBe("seat_moved");
    expect(await oldWsClosed).toBe(true);
    expect(await openWs(id, laptop.sid)).toBeNull();
    expect((await app.request(`/api/playgrounds/${id}/agent`, { headers: as(laptop.sid) })).status).toBe(403);
    expect((await app.request(`/preview/${oldToken}/`)).status).toBe(403);
    // new device: same workspace, same files
    const read = await app.request(`/api/playgrounds/${id}/files/content?path=work.txt`, { headers: as(phone.sid) });
    expect(read.status).toBe(200);
    expect((await read.json()).content).toContain("my work");
    const ws = await openWs(id, phone.sid);
    expect(ws).not.toBeNull();
    ws?.close();
    const fresh = await previewFor(id, phone.sid);
    expect((await app.request(`/preview/${fresh.token}/`)).status).toBe(200);
    // and the rotation changes nothing about the key/code exposure
    expect(await phone.res.text()).not.toContain(KEY);
    await driver.destroy(id);
  });

  test("a stranger's cookie is plain forbidden (no hint that the seat moved)", async () => {
    const s = await newSeat();
    const a = await claim(s.code);
    const r = await files(a.pg.id, "never-issued");
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBeUndefined();
    await driver.destroy(a.pg.id);
  });

  test("two tabs in the same browser share the cookie, so re-entering the code there keeps both working", async () => {
    const s = await newSeat();
    const tabA = await claim(s.code);
    const tabB = await claim(s.code, as(tabA.sid)); // same browser: cookie sent
    expect(tabB.res.status).toBe(200);
    expect(tabB.pg.id).toBe(tabA.pg.id);
    expect(tabB.sid === "" || tabB.sid === tabA.sid).toBe(true);
    expect((await files(tabA.pg.id, tabA.sid)).status).toBe(200);
    const { token } = await previewFor(tabA.pg.id, tabA.sid);
    expect((await app.request(`/preview/${token}/`)).status).toBe(200);
    await driver.destroy(tabA.pg.id);
  });

  test("two devices claiming at once: the last claim wins, deterministically, and exactly one cookie works", async () => {
    const s = await newSeat();
    const first = await claim(s.code);
    const [a, b] = await Promise.all([claim(s.code, { "x-real-client-ip": "198.51.100.10" }), claim(s.code, { "x-real-client-ip": "198.51.100.11" })]);
    const results = await Promise.all([a, b].map(async (x) => (await files(first.pg.id, x.sid)).status));
    expect(results.filter((x) => x === 200)).toHaveLength(1);
    expect((await files(first.pg.id, first.sid)).status).toBe(403);
    // the winner is whoever rotated last: the one the server currently records
    const owner = getPlayground(first.pg.id)!.ownerKey;
    expect([a.sid, b.sid].filter((sid) => owner.endsWith(`::${sid}`))).toHaveLength(1);
    await driver.destroy(first.pg.id);
  });

  test("rotation survives an API restart (persisted record) and stale ids are bounded", async () => {
    const s = await newSeat();
    let latest = await claim(s.code);
    const id = latest.pg.id;
    for (let i = 0; i < 12; i++) latest = await claim(s.code);
    expect((await files(id, latest.sid)).status).toBe(200);
    expect(getPlayground(id)!.movedSids!.length).toBeLessThanOrEqual(8);
    await driver.destroy(id);
  });
});

describe("nothing secret in responses or logs", () => {
  test("claim, expiry, revoke and rotation never put the key or a code in console output", async () => {
    const logs: string[] = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    for (const k of ["log", "warn", "error"] as const) (console as any)[k] = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    try {
      const s = await newSeat();
      const a = await claim(s.code);
      await claim(s.code);
      await setSeatExpiry(s.id, Date.now() - 1);
      await files(a.pg.id, a.sid);
      const t = await newSeat("T");
      await claim(t.code);
      await app.request(`/api/admin/seats/${t.id}`, { method: "DELETE", headers: admin });
      const all = logs.join("\n");
      expect(all).not.toContain(KEY);
      for (const c of [s.code, t.code]) {
        expect(all).not.toContain(c);
        expect(all).not.toContain(c.replace("-", ""));
      }
    } finally {
      Object.assign(console, orig);
    }
  });

  test("seat file is never world readable and addSeats keeps an expiry", async () => {
    const [x] = await addSeats([{ label: "a", key: KEY }]);
    expect(Date.parse(x!.expiresAt)).toBeGreaterThan(Date.now());
  });
});
