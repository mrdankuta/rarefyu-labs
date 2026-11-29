import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";

// The server mints session ids. A client-chosen rfy_sid is ignored, and the x-session-key tool header is not an
// identity channel when ownership is enforced (production).
beforeAll(() => { process.env.ENFORCE_OWNERSHIP = "1"; });
afterAll(() => { process.env.ENFORCE_OWNERSHIP = "0"; });
beforeEach(() => clearPlaygrounds());

const json = { "content-type": "application/json" };
const create = (headers: Record<string, string> = {}) =>
  app.request("/api/playgrounds", { method: "POST", headers: { ...json, ...headers }, body: "{}" });
const sidOf = (res: Response) => /rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

describe("session ids are minted by the server", () => {
  test("a client-chosen rfy_sid is ignored: a different id is minted and the chosen one owns nothing", async () => {
    const chosen = "attacker-chosen-id-1234";
    const res = await create({ cookie: `rfy_sid=${chosen}`, "x-real-client-ip": "198.51.100.20" });
    expect(res.status).toBe(201);
    const minted = sidOf(res);
    expect(minted).toBeTruthy();
    expect(minted).not.toBe(chosen);
    const id = (await res.json()).id;
    expect((await app.request(`/api/playgrounds/${id}/files`, { headers: { cookie: `rfy_sid=${chosen}` } })).status).toBe(403);
    expect((await app.request(`/api/playgrounds/${id}/files`, { headers: { cookie: `rfy_sid=${minted}` } })).status).toBe(200);
    await driver.destroy(id);
  });

  test("a returning client presenting its minted id keeps its workspace (no new cookie, same owner)", async () => {
    const first = await create({ "x-real-client-ip": "198.51.100.21" });
    const sid = sidOf(first)!;
    const id = (await first.json()).id;
    const again = await create({ cookie: `rfy_sid=${sid}`, "x-real-client-ip": "198.51.100.21" });
    expect(again.status).toBe(429); // per-owner cap reached: it was recognised as the same owner
    await driver.destroy(id);
  });

  test("x-session-key cannot choose or impersonate a session while ownership is enforced", async () => {
    const victim = await create({ "x-real-client-ip": "198.51.100.22" });
    const vsid = sidOf(victim)!;
    const vid = (await victim.json()).id;
    // attacker presents the victim's id in the tool header
    expect((await app.request(`/api/playgrounds/${vid}/files`, { headers: { "x-session-key": vsid } })).status).toBe(403);
    // and creating with a chosen header key gets a server-minted cookie, not the chosen identity
    const mine = await create({ "x-session-key": "chosen-key", "x-real-client-ip": "198.51.100.23" });
    expect(mine.status).toBe(201);
    expect(sidOf(mine)).toBeTruthy();
    expect(sidOf(mine)).not.toBe("chosen-key");
    const mid = (await mine.json()).id;
    expect((await app.request(`/api/playgrounds/${mid}/files`, { headers: { "x-session-key": "chosen-key" } })).status).toBe(403);
    await driver.destroy(vid);
    await driver.destroy(mid);
  });
});
