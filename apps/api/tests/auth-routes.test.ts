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
const signIn = (a: Hono, ip = "203.0.113.7", email?: string) =>
  a.request("/api/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json", "x-real-client-ip": ip }, body: JSON.stringify(email ? { email, password: "x" } : {}) });

beforeEach(() => {
  resetRateLimits();
  process.env.RATE_AUTH_FAIL_BURST = "3";
  process.env.RATE_AUTH_FAIL_PER_MIN = "1";
  process.env.RATE_AUTH_FAIL_ACCOUNT_BURST = "4";
  process.env.RATE_AUTH_FAIL_ACCOUNT_PER_MIN = "1";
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

  test("credentials in a query string are refused on every method, never reach the library, and are not echoed", async () => {
    let reached = 0;
    const a = new Hono();
    mountAuth(a, () => async () => { reached++; return new Response("{}", { status: 200, headers: { "set-cookie": "session=x" } }); });
    for (const [method, path] of [
      ["GET", "/api/auth/sign-in/email?email=a@b.c&password=hunter2-hunter2"],
      ["GET", "/api/auth/sign-in/email?email=a@b.c&Password=hunter2-hunter2"],
      ["GET", "/api/auth/sign-in/email?email=a@b.c&PASSWORD=hunter2-hunter2"],
      ["POST", "/api/auth/sign-in/email?password=hunter2-hunter2"],
      ["GET", "/api/auth/sign-up/email?password=hunter2-hunter2&name=x"],
      ["GET", "/api/auth/change-password?newPassword=hunter2-hunter2&currentPassword=old"],
      ["GET", "/api/auth/sign-in/email?pass=hunter2-hunter2"],
      ["GET", "/api/auth/sign-in/email?pwd=hunter2-hunter2"],
    ] as const) {
      const r = await a.request(path, { method, headers: { "x-real-client-ip": "203.0.113.9" } });
      expect(r.status, `${method} ${path}`).toBe(400);
      expect(r.headers.get("set-cookie")).toBeNull();
      expect(r.headers.get("cache-control")).toBe("no-store");
      expect(await r.text()).not.toContain("hunter2");
    }
    expect(reached).toBe(0);
    expect((await a.request("/api/auth/get-session", { headers: { "x-real-client-ip": "203.0.113.9" } })).status).toBe(200); // ordinary GETs still pass
    expect((await a.request("/api/auth/callback/google?code=123&state=abc", { headers: { "x-real-client-ip": "203.0.113.9" } })).status).toBe(200);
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

  test("guessing one account from many IPs is capped per account (case and spacing do not dodge it); other accounts are unaffected", async () => {
    const a = mk(401);
    const variants = ["Boss@Example.test", " boss@example.test", "BOSS@EXAMPLE.TEST", "boss@example.test"];
    for (let i = 0; i < 4; i++) expect((await signIn(a, `198.51.100.${i + 1}`, variants[i])).status).toBe(401);
    const hit = await signIn(a, "198.51.100.77", "boss@example.test");
    expect(hit.status).toBe(429);
    expect(Number(hit.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await signIn(a, "198.51.100.77", "other@example.test")).status).toBe(401);
  });

  test("a malformed or huge body does not break the limiter or crash the route", async () => {
    const a = mk(401);
    const r = await a.request("/api/auth/sign-in/email", { method: "POST", headers: { "x-real-client-ip": "203.0.113.50" }, body: "not json" });
    expect(r.status).toBe(401);
    const big = await a.request("/api/auth/sign-in/email", { method: "POST", headers: { "x-real-client-ip": "203.0.113.51" }, body: "x".repeat(10_000) });
    expect(big.status).toBe(401);
  });

  test("a library 500 (database missing or not migrated) becomes a clear 503, not a bare error", async () => {
    const a = mk(500);
    const r = await signIn(a);
    expect(r.status).toBe(503);
    expect((await r.json()).code).toBe("auth_unavailable");
    expect(r.headers.get("cache-control")).toContain("no-store");
  });

  test("auth responses are no-store", async () => {
    expect((await signIn(mk(200))).headers.get("cache-control")).toContain("no-store");
  });
});
