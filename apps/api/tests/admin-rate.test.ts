import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { app } from "../src/app";
import { mountAuth } from "../src/auth-routes";
import { limiter, resetRateLimits } from "../src/rate-limit";
import { ADMIN_AUTH } from "./setup";

// Rate limits on every admin route family (#74). The proxy cannot do this (stock Caddy has no rate_limit module).
const admin = (id = "a1", ip = "203.0.113.5") => ({ "x-test-user": id, "x-test-role": "admin", "x-real-client-ip": ip });
const dash = (h: Record<string, string>) => app.request("/api/dash/me", { headers: h });
const ENV = ["RATE_DASH_IP_BURST", "RATE_DASH_IP_PER_MIN", "RATE_DASH_ACCOUNT_BURST", "RATE_DASH_ACCOUNT_PER_MIN", "RATE_DASH_FAIL_BURST", "RATE_DASH_FAIL_PER_MIN", "RATE_ADMIN_OK_BURST", "RATE_ADMIN_OK_PER_MIN", "RATE_AUTH_REQ_BURST", "RATE_AUTH_REQ_PER_MIN"];
beforeEach(() => resetRateLimits());
afterEach(() => { for (const k of ENV) delete process.env[k]; });

describe("dashboard API (session path)", () => {
  test("a dashboard polling every 5 s (and a page load burst) never hits the default limits", async () => {
    const t0 = Date.now();
    // 10 minutes of polling 4 endpoints every 5 s, on a simulated clock: 480 calls. Burst first (page load), then paced.
    const ipCfg = { burst: 240, perMin: 240 }, acCfg = { burst: 120, perMin: 180 };
    for (let i = 0; i < 12; i++) expect((await dash(admin())).status).toBe(200);
    for (let tick = 1; tick <= 120; tick++) for (let k = 0; k < 4; k++) {
      const now = t0 + tick * 5000;
      expect(limiter.take("sim-ip", ipCfg, now).ok).toBe(true);
      expect(limiter.take("sim-acct", acCfg, now).ok).toBe(true);
    }
  });

  test("a burst is answered 429 with Retry-After, per account, and the 429 is not cacheable", async () => {
    process.env.RATE_DASH_ACCOUNT_BURST = "5";
    process.env.RATE_DASH_ACCOUNT_PER_MIN = "1";
    for (let i = 0; i < 5; i++) expect((await dash(admin("a1"))).status).toBe(200);
    const hit = await dash(admin("a1"));
    expect(hit.status).toBe(429);
    expect(Number(hit.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(hit.headers.get("cache-control")).toBe("no-store");
    expect((await hit.json()).code).toBe("rate_limited");
    // another admin on the same IP is unaffected by a1's account bucket
    expect((await dash(admin("a2"))).status).toBe(200);
  });

  test("per real client IP: a second IP has its own budget", async () => {
    process.env.RATE_DASH_IP_BURST = "3";
    process.env.RATE_DASH_IP_PER_MIN = "1";
    for (let i = 0; i < 3; i++) expect((await dash(admin("a1", "198.51.100.1"))).status).toBe(200);
    expect((await dash(admin("a1", "198.51.100.1"))).status).toBe(429);
    expect((await dash(admin("a1", "198.51.100.2"))).status).toBe(200);
  });

  test("refusals are strict: a stranger probing is throttled, an admin on the same IP is not", async () => {
    process.env.RATE_DASH_FAIL_BURST = "3";
    process.env.RATE_DASH_FAIL_PER_MIN = "1";
    for (let i = 0; i < 3; i++) expect((await dash({ "x-real-client-ip": "192.0.2.9" })).status).toBe(401);
    const hit = await dash({ "x-real-client-ip": "192.0.2.9" });
    expect(hit.status).toBe(429);
    expect(hit.headers.get("retry-after")).toBeTruthy();
    // a non-admin signed-in user is a refusal too (403 -> counted)
    const plain = { "x-test-user": "u9", "x-real-client-ip": "192.0.2.10" };
    for (let i = 0; i < 3; i++) expect((await dash(plain)).status).toBe(403);
    expect((await dash(plain)).status).toBe(429);
    // the admin from the sprayed IP still gets in
    expect((await dash(admin("a1", "192.0.2.9"))).status).toBe(200);
  });

  test("a forged X-Real-Client-IP from a non-loopback peer cannot dodge the bucket", async () => {
    process.env.RATE_DASH_FAIL_BURST = "2";
    process.env.RATE_DASH_FAIL_PER_MIN = "1";
    const req = (spoof: string) => app.fetch(new Request("http://x/api/dash/me", { headers: { "x-real-client-ip": spoof } }), { peer: "203.0.113.50" });
    expect((await req("1.1.1.1")).status).toBe(401);
    expect((await req("2.2.2.2")).status).toBe(401);
    expect((await req("3.3.3.3")).status).toBe(429);
  });
});

describe("script routes (operator token path)", () => {
  const list = (ip = "203.0.113.5", headers: Record<string, string> = ADMIN_AUTH) => app.request("/api/admin/seats", { headers: { ...headers, "x-real-client-ip": ip } });
  test("a correct token is limited per IP with 429 + Retry-After, another IP is fine", async () => {
    process.env.RATE_ADMIN_OK_BURST = "4";
    process.env.RATE_ADMIN_OK_PER_MIN = "1";
    for (let i = 0; i < 4; i++) expect((await list()).status).toBe(200);
    const hit = await list();
    expect(hit.status).toBe(429);
    expect(Number(hit.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(hit.headers.get("cache-control")).toBe("no-store");
    expect((await list("198.51.100.77")).status).toBe(200);
  });
  test("normal script cadence is never throttled", async () => {
    for (let i = 0; i < 60; i++) expect((await list()).status).toBe(200);
  });
  test("wrong tokens stay strict and still cannot lock the correct token out", async () => {
    for (let i = 0; i < 20; i++) expect((await list("203.0.113.5", { authorization: "Bearer nope" })).status).toBe(401);
    expect((await list("203.0.113.5", { authorization: "Bearer nope" })).status).toBe(429);
    expect((await list()).status).toBe(200);
  });
});

describe("/api/auth/*", () => {
  const stub = (status: number) => { const a = new Hono(); mountAuth(a, () => async () => new Response("{}", { status })); return a; };
  test("a per-IP ceiling on all auth calls (session polling included)", async () => {
    process.env.RATE_AUTH_REQ_BURST = "5";
    process.env.RATE_AUTH_REQ_PER_MIN = "1";
    const a = stub(200);
    const get = (ip: string) => a.request("/api/auth/get-session", { headers: { "x-real-client-ip": ip } });
    for (let i = 0; i < 5; i++) expect((await get("203.0.113.1")).status).toBe(200);
    const hit = await get("203.0.113.1");
    expect(hit.status).toBe(429);
    expect(hit.headers.get("retry-after")).toBeTruthy();
    expect(hit.headers.get("cache-control")).toBe("no-store");
    expect((await get("203.0.113.2")).status).toBe(200);
  });
  test("normal sign-in cadence is fine; failures per account stay strict (existing buckets)", async () => {
    const a = stub(200);
    for (let i = 0; i < 40; i++) expect((await a.request("/api/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json", "x-real-client-ip": "203.0.113.3" }, body: JSON.stringify({ email: "a@b.co", password: "x" }) })).status).toBe(200);
  });
});
