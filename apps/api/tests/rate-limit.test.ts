import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";
import { RateLimiter, rateConfig, resetRateLimits } from "../src/rate-limit";
import { ADMIN_AUTH } from "./setup";

const ENV = [
  "RATE_CREATE_IP_BURST", "RATE_CREATE_IP_PER_MIN", "RATE_CREATE_SESSION_BURST", "RATE_CREATE_SESSION_PER_MIN",
  "RATE_CLAIM_IP_BURST", "RATE_CLAIM_CODE_BURST", "RATE_CLAIM_MISS_BURST", "RATE_ADMIN_FAIL_BURST", "RATE_GRADE_WS_BURST",
  "GRADING_ENABLED", "MAX_WORKSPACES_PER_IP", "MAX_WORKSPACES_GLOBAL", "MAX_WORKSPACES_PER_OWNER",
];
beforeEach(() => { clearPlaygrounds(); resetRateLimits(); });
afterEach(() => { for (const k of ENV) delete process.env[k]; });

const json = { "content-type": "application/json" };
const post = (body: object, headers: Record<string, string> = {}) =>
  app.request("/api/playgrounds", { method: "POST", headers: { ...json, ...headers }, body: JSON.stringify(body) });

describe("token bucket", () => {
  test("bursts, then refills at the configured rate, and says how long to wait", () => {
    const rl = new RateLimiter(100);
    const cfg = { burst: 3, perMin: 60 }; // 1 token / second
    const t = 1_000_000;
    expect([1, 2, 3].map(() => rl.take("k", cfg, t).ok)).toEqual([true, true, true]);
    const blocked = rl.take("k", cfg, t);
    expect(blocked).toMatchObject({ ok: false, retryAfterSec: 1 });
    expect(rl.take("k", cfg, t + 1000).ok).toBe(true);
    expect(rl.take("k", cfg, t + 1000).ok).toBe(false);
    expect(rl.take("other", cfg, t).ok).toBe(true); // keys are independent
  });
  test("peek does not consume", () => {
    const rl = new RateLimiter(10);
    const cfg = { burst: 1, perMin: 1 };
    expect(rl.peek("k", cfg, 0).ok).toBe(true);
    expect(rl.peek("k", cfg, 0).ok).toBe(true);
    rl.take("k", cfg, 0);
    expect(rl.peek("k", cfg, 0).ok).toBe(false);
  });
  test("memory is bounded: the least recently used buckets are evicted", () => {
    const rl = new RateLimiter(50);
    for (let i = 0; i < 500; i++) rl.take(`ip-${i}`, { burst: 1, perMin: 1 }, i);
    expect(rl.size).toBeLessThanOrEqual(50);
  });
  test("env overrides are read at call time and bad values fall back", () => {
    expect(rateConfig("CREATE_IP", 150, 90)).toEqual({ burst: 150, perMin: 90 });
    process.env.RATE_CREATE_IP_BURST = "7";
    process.env.RATE_CREATE_IP_PER_MIN = "nope";
    expect(rateConfig("CREATE_IP", 150, 90)).toEqual({ burst: 7, perMin: 90 });
  });
});

describe("creation limits", () => {
  test("per-IP creation bucket answers 429 rate_limited with Retry-After", async () => {
    process.env.RATE_CREATE_IP_BURST = "2";
    process.env.MAX_WORKSPACES_PER_IP = "100";
    process.env.MAX_WORKSPACES_PER_OWNER = "100";
    const ip = { "x-real-client-ip": "198.51.100.40" };
    const a = await post({}, { ...ip, "x-session-key": "r1" });
    const b = await post({}, { ...ip, "x-session-key": "r2" });
    const c = await post({}, { ...ip, "x-session-key": "r3" });
    expect([a.status, b.status, c.status]).toEqual([201, 201, 429]);
    const body = await c.json();
    expect(body).toMatchObject({ code: "rate_limited" });
    expect(body.retryAfterSec).toBeGreaterThanOrEqual(1);
    expect(Number(c.headers.get("retry-after"))).toBe(body.retryAfterSec);
    const other = await post({}, { "x-real-client-ip": "198.51.100.41", "x-session-key": "r4" });
    expect(other.status).toBe(201);
    for (const r of [a, b, other]) await driver.destroy((await r.json()).id);
  });

  test("the admin token is exempt from the creation limiter", async () => {
    process.env.RATE_CREATE_IP_BURST = "1";
    process.env.MAX_WORKSPACES_PER_IP = "100";
    process.env.MAX_WORKSPACES_PER_OWNER = "100";
    const ip = { "x-real-client-ip": "198.51.100.42", ...ADMIN_AUTH };
    const rs = [await post({}, { ...ip, "x-session-key": "a1" }), await post({}, { ...ip, "x-session-key": "a2" }), await post({}, { ...ip, "x-session-key": "a3" })];
    expect(rs.map((r) => r.status)).toEqual([201, 201, 201]);
    for (const r of rs) await driver.destroy((await r.json()).id);
  });

  test("the guided-session route shares the creation bucket", async () => {
    process.env.RATE_CREATE_IP_BURST = "1";
    const h = { ...json, "x-test-user": "u1", "x-real-client-ip": "198.51.100.43" };
    const first = await app.request("/api/guided-sessions", { method: "POST", headers: h, body: JSON.stringify({ track: "demo-agent" }) });
    const second = await app.request("/api/guided-sessions", { method: "POST", headers: h, body: JSON.stringify({ track: "demo-agent" }) });
    expect(first.status).not.toBe(429);
    expect(second.status).toBe(429);
    expect((await second.json()).code).toBe("rate_limited");
    if (first.status === 201) await driver.destroy((await first.json()).id);
  });
});

describe("class-code (seat claim) limits", () => {
  test("60 students behind ONE NAT IP can all type a code in the same minute (defaults)", async () => {
    const ip = { "x-real-client-ip": "198.51.100.50" };
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) statuses.push((await post({ seatCode: `ZZ${String(i).padStart(2, "0")}-ZZZZ` }, ip)).status);
    expect(statuses.filter((s) => s === 429)).toEqual([]);
  });

  test("the same code from the same IP is capped per (IP, code)", async () => {
    process.env.RATE_CLAIM_CODE_BURST = "3";
    const ip = { "x-real-client-ip": "198.51.100.51" };
    const rs = [];
    for (let i = 0; i < 5; i++) rs.push((await post({ seatCode: "AAAA-AAAA" }, ip)).status);
    expect(rs).toEqual([403, 403, 403, 429, 429]);
    // another code from the same IP is unaffected
    expect((await post({ seatCode: "BBBB-BBBB" }, ip)).status).toBe(403);
  });

  test("a high per-IP ceiling and a per-IP miss budget slow code guessing", async () => {
    process.env.RATE_CLAIM_MISS_BURST = "5";
    const ip = { "x-real-client-ip": "198.51.100.52" };
    const rs = [];
    for (let i = 0; i < 8; i++) rs.push(await post({ seatCode: `QQ${i}Q-QQQQ` }, ip));
    expect(rs.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 429, 429, 429]);
    const b = await rs[5]!.json();
    expect(b).toMatchObject({ code: "rate_limited" });
    expect(rs[5]!.headers.get("retry-after")).toBeTruthy();
    // a different network is not affected
    expect((await post({ seatCode: "QQ9Q-QQQQ" }, { "x-real-client-ip": "198.51.100.53" })).status).toBe(403);
  });
});

describe("admin auth failures", () => {
  const del = (headers: Record<string, string>) => app.request("/api/admin/seats", { headers });
  test("repeated wrong tokens from one IP get 429 + Retry-After; other IPs and the creation of nothing else is affected", async () => {
    process.env.RATE_ADMIN_FAIL_BURST = "3";
    const ip = { "x-real-client-ip": "198.51.100.60" };
    const bad = { ...ip, authorization: "Bearer wrong-wrong-wrong-wrong-wrong" };
    expect([1, 2, 3].map(() => 0)).toHaveLength(3);
    const rs = [];
    for (let i = 0; i < 5; i++) rs.push(await del(bad));
    expect(rs.map((r) => r.status)).toEqual([401, 401, 401, 429, 429]);
    expect((await rs[3]!.json()).code).toBe("rate_limited");
    expect(rs[3]!.headers.get("retry-after")).toBeTruthy();
    expect((await del({ "x-real-client-ip": "198.51.100.61", ...ADMIN_AUTH })).status).toBe(200);
  });
});

describe("grade route hook", () => {
  test("per-workspace grade bucket (route stays 503 while grading is disabled)", async () => {
    const mk = await post({}, { "x-session-key": "gr1", "x-real-client-ip": "198.51.100.70" });
    const id = (await mk.json()).id as string;
    const g = () => app.request(`/api/playgrounds/${id}/grade`, { method: "POST", headers: { ...json, "x-session-key": "gr1", "x-real-client-ip": "198.51.100.70" }, body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }) });
    expect((await g()).status).toBe(503); // disabled: nothing runs
    process.env.GRADING_ENABLED = "1";
    process.env.RATE_GRADE_WS_BURST = "2";
    const rs = [await g(), await g(), await g()];
    expect(rs[2]!.status).toBe(429);
    expect((await rs[2]!.json()).code).toBe("rate_limited");
    await driver.destroy(id);
  });
});

describe("review fixes", () => {
  test("a parallel burst of wrong codes cannot overshoot the per-IP miss budget", async () => {
    process.env.RATE_CLAIM_MISS_BURST = "10";
    const ip = { "x-real-client-ip": "198.51.100.80" };
    const rs = await Promise.all(Array.from({ length: 150 }, (_, i) => post({ seatCode: `PP${i}P-${i}PPP` }, ip)));
    const reached = rs.filter((r) => r.status === 403).length;
    expect(reached).toBeLessThanOrEqual(10);
    expect(rs.filter((r) => r.status === 429).length).toBe(150 - reached);
  });

  test("the operator's CORRECT token still works while a student on the same NAT IP is hammering wrong ones", async () => {
    process.env.RATE_ADMIN_FAIL_BURST = "2";
    const ip = { "x-real-client-ip": "198.51.100.81" };
    const bad = { ...ip, authorization: "Bearer wrong-wrong-wrong-wrong-wrong" };
    const rs = [];
    for (let i = 0; i < 4; i++) rs.push((await app.request("/api/admin/seats", { headers: bad })).status);
    expect(rs).toEqual([401, 401, 429, 429]);
    expect((await app.request("/api/admin/seats", { headers: { ...ip, ...ADMIN_AUTH } })).status).toBe(200);
    // ...and the operator's good requests do not refill the attacker's budget
    expect((await app.request("/api/admin/seats", { headers: bad })).status).toBe(429);
  });

  test("case, spacing and dashes in a code are the same bucket; varying them does not dodge the per-code cap", async () => {
    process.env.RATE_CLAIM_CODE_BURST = "2";
    const ip = { "x-real-client-ip": "198.51.100.82" };
    const rs = [];
    for (const c of ["abcd-efgh", "ABCD EFGH", "AbCdEfGh", "abcd-efgh"]) rs.push((await post({ seatCode: c }, ip)).status);
    expect(rs).toEqual([403, 403, 429, 429]);
  });
});
