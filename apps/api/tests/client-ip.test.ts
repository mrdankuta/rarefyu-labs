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

import { clientIp, isLoopback, normalizeIp } from "../src/client-ip";

describe("IP normalisation (one client = one key)", () => {
  test("v4-mapped, zone ids and case collapse; IPv6 keys are the /64", () => {
    expect(normalizeIp("::ffff:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIp("::FFFF:1.2.3.4")).toBe("1.2.3.4");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(normalizeIp("2001:DB8:1:2:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1:2::/64");
    expect(normalizeIp("2001:db8:1:2::9")).toBe(normalizeIp("2001:db8:1:2:ffff::1"));
    expect(normalizeIp("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(normalizeIp("203.0.113.9")).toBe("203.0.113.9");
  });
  test("loopback in every spelling is loopback; look-alikes are not", () => {
    for (const a of ["127.0.0.1", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "127.1.2.3", "0:0:0:0:0:0:0:1"]) expect(isLoopback(a)).toBe(true);
    for (const a of ["128.0.0.1", "::2", "::ffff:128.0.0.1", "10.0.0.1", "unknown", "127.evil.com", ""]) expect(isLoopback(a)).toBe(false);
  });
  test("rotating zone ids or v4-mapped forms from Caddy does not mint new identities", () => {
    const ctx = (h: string) => ({ env: { peer: "127.0.0.1" }, req: { header: (n: string) => (n === "x-real-client-ip" ? h : undefined) } });
    expect(clientIp(ctx("::ffff:1.2.3.4"))).toBe("1.2.3.4");
    expect(clientIp(ctx("fe80::1%a"))).toBe(clientIp(ctx("fe80::1%b")));
    expect(clientIp(ctx("1.2.3.4, 5.6.7.8"))).toBe("127.0.0.1");
    expect(clientIp(ctx(" 1.2.3.4 "))).toBe("1.2.3.4");
  });
});
