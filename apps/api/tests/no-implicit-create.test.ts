import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearGuided } from "../src/guided";
import { clearPlaygrounds, createPlayground, getPlayground, setCreationPaused } from "../src/playgrounds";
import { addSeats, removeSeat, resetSeatsCache } from "../src/seats";
import { startServer } from "../src/server";

// Workspaces are created ONLY by POST /api/playgrounds. Every other route and the terminal websocket
// are resume-only: unknown / destroyed / paused / revoked => not found, and nothing is created.

import { TEST_ADMIN_TOKEN } from "./setup";
const TOKEN = TEST_ADMIN_TOKEN;
let dir: string;
const api = startServer(0);
const json = { "content-type": "application/json" };
const create = (headers: Record<string, string> = {}, body: unknown = {}) =>
  app.request("/api/playgrounds", { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });
const cookieFrom = (res: Response) => /rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";

/** Resolves with how the upgrade ended: "open" (and a ready frame) or the failing HTTP-ish outcome. */
const connect = (id: string, headers: Record<string, string> = {}, term = "t1") =>
  new Promise<"open" | "refused">((resolve) => {
    const ws = new WebSocket(`ws://localhost:${api.port}/ws/terminal?session=${id}&term=${term}`, { headers } as never);
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.type === "ready") { ws.close(); resolve("open"); }
      if (m.type === "error") resolve("refused");
    };
    ws.onerror = () => resolve("refused");
    ws.onclose = () => resolve("refused");
    setTimeout(() => resolve("refused"), 4000);
  });
const upgradeStatus = async (id: string, headers: Record<string, string> = {}) =>
  (await fetch(`http://localhost:${api.port}/ws/terminal?session=${id}&term=t1`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers } })).status;

beforeAll(() => { process.env.ENFORCE_OWNERSHIP = "1"; });
afterAll(() => { process.env.ENFORCE_OWNERSHIP = "0"; api.stop(true); clearPlaygrounds(); clearGuided(); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "noimp-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.ADMIN_TOKEN = TOKEN;
  resetSeatsCache();
  clearPlaygrounds();
  clearGuided();
});
afterEach(() => {
  delete process.env.SEATS_FILE;
  process.env.ADMIN_TOKEN = TOKEN;
  delete process.env.MAX_WORKSPACES_GLOBAL;
  delete process.env.MAX_WORKSPACES_PER_IP;
  setCreationPaused(false);
  rmSync(dir, { recursive: true, force: true });
});

const ghost = () => `ghost-${crypto.randomUUID()}`;

describe("unknown ids are not found and create nothing", () => {
  test("terminal websocket: 404 at upgrade and no workspace appears", async () => {
    for (const ownership of ["1", "0"]) {
      process.env.ENFORCE_OWNERSHIP = ownership;
      const id = ghost();
      expect(await upgradeStatus(id)).toBe(404);
      expect(await connect(id)).toBe("refused");
      expect(await driver.list()).not.toContain(id);
      expect(getPlayground(id)).toBeUndefined();
    }
    process.env.ENFORCE_OWNERSHIP = "1";
  });

  test("every workspace-scoped HTTP route returns 404 and creates nothing", async () => {
    for (const ownership of ["1", "0"]) {
      process.env.ENFORCE_OWNERSHIP = ownership;
      const id = ghost();
      const routes: [string, string][] = [
        ["GET", "/files"], ["GET", "/tree"], ["GET", "/files/content?path=a.txt"], ["PUT", "/files/content"],
        ["DELETE", "/files?path=a.txt"], ["POST", "/files/rename"], ["GET", "/files/diff?path=a.txt"], ["POST", "/files/reset"],
        ["POST", "/upload"], ["GET", "/download"], ["GET", "/preview?port=3000"], ["POST", "/preview/ensure"],
        ["GET", "/agent-status"], ["POST", "/heartbeat"], ["GET", "/layout"], ["PUT", "/layout"], ["POST", "/check"],
        ["POST", "/solve"], ["POST", "/grade"], ["POST", "/agent/run"], ["GET", "/agent/pending"], ["GET", "/snapshot.tar"],
        ["POST", "/agent/start"], ["GET", "/agent/api/session"], ["GET", "/"],
      ];
      for (const [method, path] of routes) {
        const r = await app.request(`/api/playgrounds/${id}${path === "/" ? "" : path}`, {
          method, headers: json, body: method === "GET" || method === "DELETE" ? undefined : "{}",
        });
        expect([ownership, method, path, r.status]).toEqual([ownership, method, path, 404]);
      }
      expect(await driver.list()).not.toContain(id);
    }
    process.env.ENFORCE_OWNERSHIP = "1";
  });
});

describe("destroyed ids stay destroyed", () => {
  test("after DELETE, websocket and file routes are not found and the workspace is not revived", async () => {
    const res = await create();
    const id = (await res.json()).id;
    const h = { cookie: `rfy_sid=${cookieFrom(res)}` };
    expect(await connect(id, h)).toBe("open");
    expect((await app.request(`/api/playgrounds/${id}`, { method: "DELETE", headers: h })).status).toBe(200);
    await driver.destroy(id);
    expect(await upgradeStatus(id, h)).toBe(404);
    expect(await connect(id, h)).toBe("refused");
    for (const p of ["/files", "/tree", "/files/content?path=README.md", "/layout"]) {
      expect([p, (await app.request(`/api/playgrounds/${id}${p}`, { headers: h })).status]).toEqual([p, 404]);
    }
    expect(await driver.list()).not.toContain(id);
  });

  test("a record the sweeper destroyed is not reachable either", async () => {
    const res = await create();
    const id = (await res.json()).id;
    const h = { cookie: `rfy_sid=${cookieFrom(res)}` };
    getPlayground(id)!.status = "destroyed";
    await driver.destroy(id);
    expect(await upgradeStatus(id, h)).toBe(404);
    expect((await app.request(`/api/playgrounds/${id}/files`, { headers: h })).status).toBe(404);
    expect(await driver.list()).not.toContain(id);
  });
});

describe("the owner check fails closed", () => {
  test("a record with no owner recorded denies everyone (HTTP and websocket)", async () => {
    const rec = createPlayground({ ownerKey: "" });
    await driver.create(rec.id);
    for (const ownership of ["1"]) process.env.ENFORCE_OWNERSHIP = ownership;
    expect((await app.request(`/api/playgrounds/${rec.id}/files`)).status).toBe(403);
    expect((await app.request(`/api/playgrounds/${rec.id}/files`, { headers: { cookie: "rfy_sid=anon" } })).status).toBe(403);
    expect(await upgradeStatus(rec.id)).toBe(403);
    expect(await upgradeStatus(rec.id, { cookie: "rfy_sid=anon" })).toBe(403);
    await driver.destroy(rec.id);
  });

  test("unknown id with the wrong caller is still 404 rather than reaching a handler", async () => {
    expect((await app.request(`/api/playgrounds/${ghost()}/files`, { headers: { cookie: "rfy_sid=attacker" } })).status).toBe(404);
  });
});

describe("pause and seat revocation reach the websocket", () => {
  test("creation paused: students already working keep their terminal; only waking a stopped workspace is refused", async () => {
    const res = await create();
    const id = (await res.json()).id;
    const h = { cookie: `rfy_sid=${cookieFrom(res)}` };
    expect(await connect(id, h)).toBe("open");
    setCreationPaused(true);
    // live workspace: reconnect (refresh) still works, files still readable
    expect(await connect(id, h)).toBe("open");
    expect((await app.request(`/api/playgrounds/${id}/files`, { headers: h })).status).toBe(200);
    // the same workspace once hibernated would have to be started again: refused while paused
    getPlayground(id)!.status = "sleeping";
    expect(await upgradeStatus(id, h)).toBe(503);
    expect(await connect(id, h)).toBe("refused");
    expect(getPlayground(id)!.status).toBe("sleeping");
    // the heartbeat is the other way a hibernated workspace wakes: also refused, and it stays asleep
    const hb = await app.request(`/api/playgrounds/${id}/heartbeat`, { method: "POST", headers: h });
    expect(hb.status).toBe(503);
    expect(getPlayground(id)!.status).toBe("sleeping");
    setCreationPaused(false);
    expect(await connect(id, h)).toBe("open");
    await driver.destroy(id);
  });

  test("kill switch destroys everything, then the websocket finds nothing to resume", async () => {
    const res = await create();
    const id = (await res.json()).id;
    const h = { cookie: `rfy_sid=${cookieFrom(res)}` };
    const kill = await app.request("/api/playgrounds?pause=1", { method: "DELETE", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(kill.status).toBe(200);
    expect(await upgradeStatus(id, h)).toBe(404);
    expect(await driver.list()).not.toContain(id);
  });

  test("a seat that is revoked out from under a live workspace makes it unreachable", async () => {
    const [seat] = await addSeats([{ label: "a", key: "sk-key-number-1" }]);
    const res = await create({}, { seatCode: seat!.code });
    expect(res.status).toBe(201);
    const id = (await res.json()).id;
    const h = { cookie: `rfy_sid=${cookieFrom(res)}` };
    expect(await connect(id, h)).toBe("open");
    await removeSeat(seat!.id); // revoked in the seat store only (e.g. directly in Convex)
    expect(await upgradeStatus(id, h)).toBe(404);
    expect(await connect(id, h)).toBe("refused");
    expect((await app.request(`/api/playgrounds/${id}/files`, { headers: h })).status).toBe(404);
    await driver.destroy(id);
  });
});

describe("caps hold on every creation path", () => {
  test("creation route: global and per-IP caps", async () => {
    process.env.MAX_WORKSPACES_GLOBAL = "1";
    const a = await create({ "x-real-client-ip": "198.51.100.9", "x-session-key": "a" });
    const b = await create({ "x-real-client-ip": "198.51.100.10", "x-session-key": "b" });
    expect([a.status, b.status]).toEqual([201, 503]);
    await driver.destroy((await a.json()).id);
  });

  test("guided route: pause, global cap and per-IP cap apply too", async () => {
    const g = (user: string, ip = "198.51.100.20") =>
      app.request("/api/guided-sessions", { method: "POST", headers: { ...json, "x-test-user": user, "x-real-client-ip": ip }, body: JSON.stringify({ track: "demo-agent" }) });
    setCreationPaused(true);
    expect((await g("g1")).status).toBe(503);
    setCreationPaused(false);
    process.env.MAX_WORKSPACES_GLOBAL = "1";
    const first = await g("g2", "198.51.100.21");
    expect(first.status).toBe(201);
    expect((await g("g3", "198.51.100.22")).status).toBe(503);
    await driver.destroy((await first.json()).id);
  });

  test("websocket and file routes never consume capacity or make records", async () => {
    process.env.MAX_WORKSPACES_GLOBAL = "5";
    for (let i = 0; i < 5; i++) {
      const id = ghost();
      await upgradeStatus(id);
      await app.request(`/api/playgrounds/${id}/files`);
    }
    const res = await create();
    expect(res.status).toBe(201);
    await driver.destroy((await res.json()).id);
  });
});

describe("legitimate flows still work", () => {
  test("owner refreshes the page and reconnects the terminal to their own workspace", async () => {
    const res = await create();
    const id = (await res.json()).id;
    const h = { cookie: `rfy_sid=${cookieFrom(res)}` };
    expect(await connect(id, h)).toBe("open");
    // refresh: landing finds the live workspace, page loads it, terminal reattaches
    const cur = await app.request("/api/workspaces/current", { headers: h });
    expect((await cur.json()).id).toBe(id);
    expect((await app.request(`/api/playgrounds/${id}`, { headers: h })).status).toBe(200);
    expect(await connect(id, h)).toBe("open");
    expect(await connect(id, h)).toBe("open"); // dropped websocket, reconnect
    await driver.destroy(id);
  });

  test("seat claim on a new device lands in the seat's existing workspace and can open its terminal", async () => {
    const [seat] = await addSeats([{ label: "a", key: "sk-key-number-2" }]);
    const first = await create({}, { seatCode: seat!.code });
    const id = (await first.json()).id;
    const again = await create({}, { seatCode: seat!.code });
    expect(again.status).toBe(200);
    const body = await again.json();
    expect(body.id).toBe(id);
    expect(await connect(id, { cookie: `rfy_sid=${cookieFrom(again)}` })).toBe("open");
    await driver.destroy(id);
  });

  test("a sleeping (idle-hibernated) workspace is resumed by its owner's reconnect", async () => {
    const res = await create();
    const id = (await res.json()).id;
    const h = { cookie: `rfy_sid=${cookieFrom(res)}` };
    getPlayground(id)!.status = "sleeping";
    expect(await connect(id, h)).toBe("open");
    await driver.destroy(id);
  });
});
