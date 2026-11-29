import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";

beforeEach(() => clearPlaygrounds());
afterEach(() => {
  delete process.env.MAX_WORKSPACES_PER_IP;
  delete process.env.MAX_WORKSPACES_GLOBAL;
});

/** `peer` is the TCP peer the real server hands to the app (c.env.peer); undefined = in-process call. */
const create = (headers: Record<string, string>, peer?: string) =>
  app.request(
    "/api/playgrounds",
    { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" },
    peer === undefined ? undefined : { peer },
  );
const cleanup = async (res: Response[]) => {
  for (const r of res) if (r.status === 201) await driver.destroy((await r.clone().json()).id);
};

describe("real client IP (trusted only via loopback Caddy)", () => {
  test("loopback peer (Caddy): X-Real-Client-IP separates classmates", async () => {
    process.env.MAX_WORKSPACES_PER_IP = "1";
    const a = await create({ "x-real-client-ip": "198.51.100.10" }, "127.0.0.1");
    const b = await create({ "x-real-client-ip": "198.51.100.11" }, "127.0.0.1");
    const a2 = await create({ "x-real-client-ip": "198.51.100.10" }, "::1");
    expect([a.status, b.status, a2.status]).toEqual([201, 201, 429]);
    await cleanup([a, b]);
  });

  test("non-loopback peer: every client-supplied IP header is ignored, the socket address counts", async () => {
    process.env.MAX_WORKSPACES_PER_IP = "1";
    const spoof = (n: number) => ({
      "x-real-client-ip": `192.0.2.${n}`,
      "x-forwarded-for": `192.0.2.${n}`,
      "cf-connecting-ip": `192.0.2.${n}`,
    });
    const a = await create(spoof(1), "203.0.113.9");
    const b = await create(spoof(2), "203.0.113.9"); // same socket peer, "different" spoofed ip
    const c = await create(spoof(3), "203.0.113.77");
    expect([a.status, b.status, c.status]).toEqual([201, 429, 201]);
    await cleanup([a, c]);
  });

  test("loopback peer: only X-Real-Client-IP is read, X-Forwarded-For / CF-Connecting-IP are not", async () => {
    process.env.MAX_WORKSPACES_PER_IP = "1";
    const a = await create({ "x-forwarded-for": "192.0.2.1", "cf-connecting-ip": "192.0.2.1" }, "127.0.0.1");
    const b = await create({ "x-forwarded-for": "192.0.2.2", "cf-connecting-ip": "192.0.2.2" }, "127.0.0.1");
    expect([a.status, b.status]).toEqual([201, 429]);
    await cleanup([a]);
  });

  test("a garbage X-Real-Client-IP falls back to the socket peer", async () => {
    process.env.MAX_WORKSPACES_PER_IP = "1";
    const a = await create({ "x-real-client-ip": "not-an-ip" }, "127.0.0.1");
    const b = await create({ "x-real-client-ip": "<script>" }, "127.0.0.1");
    expect([a.status, b.status]).toEqual([201, 429]);
    await cleanup([a]);
  });
});
