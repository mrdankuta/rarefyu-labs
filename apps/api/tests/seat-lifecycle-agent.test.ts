import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";
import { resetSeatsCache } from "../src/seats";
import { startServer } from "../src/server";
import { TEST_ADMIN_TOKEN } from "./setup";

// Agent streams opened before a seat is revoked / moved must be cut (SSE and websocket), not just refused afresh.
const STUB = new URL("./fixtures/fake-opencode.ts", import.meta.url).pathname;
const admin = { "content-type": "application/json", authorization: `Bearer ${TEST_ADMIN_TOKEN}` };
let dir: string;
let api: ReturnType<typeof startServer>;
const local = driver.backend === "local";
const d = local ? describe : describe.skip;

beforeAll(() => {
  if (!local) return;
  process.env.ENFORCE_OWNERSHIP = "1";
  (driver as unknown as { opencode: string[] }).opencode = [STUB];
  api = startServer(0);
});
afterAll(() => { process.env.ENFORCE_OWNERSHIP = "0"; api?.stop(true); });
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seat-agent-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.ADMIN_TOKEN = TEST_ADMIN_TOKEN;
  resetSeatsCache();
  clearPlaygrounds();
});
afterEach(() => { delete process.env.SEATS_FILE; rmSync(dir, { recursive: true, force: true }); });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const sidOf = (res: Response) => /rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
async function seatWorkspace(ip: string) {
  const s = (await (await post("/api/admin/seats", { seats: [{ label: "a", key: "sk-agent-seat-key-1" }] }, admin)).json()).seats[0];
  const res = await post("/api/playgrounds", { seatCode: s.code }, { "x-real-client-ip": ip });
  const id = (await res.json()).id as string;
  const sid = sidOf(res);
  expect((await app.request(`/api/playgrounds/${id}/agent`, { method: "POST", headers: { cookie: `rfy_sid=${sid}` } })).status).toBe(200);
  return { s, id, sid };
}
/** Read an SSE stream until it ends; resolves true when it ended on its own within the timeout. */
async function endsWithin(res: Response, ms: number) {
  const reader = res.body!.getReader();
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await Promise.race([reader.read(), new Promise<null>((x) => setTimeout(() => x(null), 400))]);
    if (r && r.done) return true;
  }
  reader.cancel().catch(() => {});
  return false;
}

d("open agent connections end with the seat", () => {
  for (const how of ["revoke", "moved"] as const) {
    test(`SSE and agent websocket opened before ${how} are cut`, async () => {
      const { s, id, sid } = await seatWorkspace("198.51.100.77");
      const cookie = `rfy_sid=${sid}`;
      const sse = await fetch(`http://127.0.0.1:${api.port}/api/playgrounds/${id}/agent/api/event`, { headers: { cookie } });
      expect(sse.status).toBe(200);
      const ws = await new Promise<WebSocket>((res, rej) => {
        const w = new WebSocket(`ws://127.0.0.1:${api.port}/api/playgrounds/${id}/agent/api/pty/p1/connect`, { headers: { cookie } } as never);
        w.onopen = () => res(w);
        w.onerror = () => rej(new Error("refused"));
      });
      const wsClosed = new Promise<boolean>((r) => { ws.onclose = () => r(true); setTimeout(() => r(false), 5000); });
      if (how === "revoke") await app.request(`/api/admin/seats/${s.id}`, { method: "DELETE", headers: admin });
      else await post("/api/playgrounds", { seatCode: s.code }, { "x-real-client-ip": "198.51.100.78" });
      expect(await endsWithin(sse, 5000)).toBe(true);
      expect(await wsClosed).toBe(true);
      await driver.destroy(id).catch(() => {});
    });
  }
});
