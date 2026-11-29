import { beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { mountAuth } from "../src/auth-routes";
import { resetRateLimits } from "../src/rate-limit";

/** The sign-in route with a stubbed better-auth handler: wrong credentials answer 401 until the failure budget is spent. */
const handler = (status: number) => async () => new Response(JSON.stringify({ ok: status < 400 }), { status, headers: { "content-type": "application/json" } });
const mk = (status: number) => {
  const a = new Hono();
  mountAuth(a, () => handler(status));
  return a;
};
const signIn = (a: Hono, ip = "203.0.113.7") =>
  a.request("/api/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json", "x-real-client-ip": ip }, body: "{}" });

beforeEach(() => {
  resetRateLimits();
  process.env.RATE_AUTH_FAIL_BURST = "3";
  process.env.RATE_AUTH_FAIL_PER_MIN = "1";
});

describe("auth routes", () => {
  test("failed sign-ins are rate limited per client IP (429 + Retry-After), another IP is unaffected", async () => {
    const a = mk(401);
    for (let i = 0; i < 3; i++) expect((await signIn(a)).status).toBe(401);
    const hit = await signIn(a);
    expect(hit.status).toBe(429);
    expect(Number(hit.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await signIn(a, "198.51.100.9")).status).toBe(401);
  });

  test("successful sign-ins do not spend the failure budget", async () => {
    const a = mk(200);
    for (let i = 0; i < 10; i++) expect((await signIn(a)).status).toBe(200);
  });

  test("a locked-out IP cannot even try the right password until the bucket refills", async () => {
    const bad = mk(401);
    for (let i = 0; i < 3; i++) await signIn(bad);
    const good = mk(200);
    expect((await signIn(good)).status).toBe(429);
  });

  test("auth responses are no-store", async () => {
    expect((await signIn(mk(200))).headers.get("cache-control")).toContain("no-store");
  });
});
