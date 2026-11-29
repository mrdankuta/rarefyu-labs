import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { adminEmails, isAdminIdentity } from "../src/admin-guard";
import { originAllowed } from "../src/origin";
import { clearTeach, getAudit } from "../src/teach";
import { ADMIN_AUTH } from "./setup";
import { setCreationPaused } from "../src/playgrounds";

// Callers are stubbed with headers (honoured only under NODE_ENV=test): id, email, verified flag, role.
const who = (o: { id?: string; email?: string; verified?: boolean; role?: string; owner?: boolean } = {}) => ({
  "x-test-user": o.id ?? "u1",
  ...(o.email ? { "x-test-email": o.email } : {}),
  ...(o.verified ? { "x-test-verified": "1" } : {}),
  ...(o.role ? { "x-test-role": o.role } : {}),
  ...(o.owner ? { "x-test-owner": "1" } : {}),
});
const me = (headers: Record<string, string> = {}) => app.request("/api/dash/me", { headers });

beforeEach(() => {
  clearTeach();
  delete process.env.ADMIN_EMAILS;
});
afterEach(() => {
  delete process.env.ADMIN_EMAILS;
  setCreationPaused(false);
});

describe("admin guard (dashboard API)", () => {
  test("401 with no session", async () => {
    const r = await me();
    expect(r.status).toBe(401);
    expect((await r.json()).code).toBe("sign_in_required");
  });

  test("403 for a plain signed-in member, with nothing admin in the body", async () => {
    const r = await me(who({ email: "student@x.co", verified: true }));
    expect(r.status).toBe(403);
    const body = await r.json();
    expect(body.code).toBe("admin_required");
    expect(JSON.stringify(body)).not.toContain("student@x.co");
  });

  test("passes for role admin (verified or not: the role is operator-assigned)", async () => {
    const r = await me(who({ id: "adm", email: "boss@x.co", role: "admin" }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ id: "adm", email: "boss@x.co", role: "admin", via: "role" });
  });

  test("passes for a VERIFIED email on the ADMIN_EMAILS allowlist, before any role is assigned (bootstrap)", async () => {
    process.env.ADMIN_EMAILS = "other@x.co, Boss@X.co ,";
    const r = await me(who({ email: "boss@x.co", verified: true }));
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ email: "boss@x.co", role: "user", via: "allowlist" });
  });

  test("an allowlisted email that is NOT verified is refused (registering someone else's address grants nothing)", async () => {
    process.env.ADMIN_EMAILS = "boss@x.co";
    expect((await me(who({ email: "boss@x.co", verified: false }))).status).toBe(403);
  });

  test("allowlist match is case-insensitive but exact: no domains, wildcards, plus-addresses, substrings", () => {
    process.env.ADMIN_EMAILS = "boss@x.co,*@x.co,@x.co,x.co";
    const u = (email: string) => ({ id: "1", email, emailVerified: true, role: "user", isOwner: false });
    expect(isAdminIdentity(u("BOSS@x.CO"))).toBe(true);
    for (const e of ["boss+1@x.co", "xboss@x.co", "boss@x.co.evil.com", "boss@x.com", "anyone@x.co", "", "boss@x.co "]) expect(isAdminIdentity(u(e))).toBe(false);
    expect(adminEmails()).toEqual(["boss@x.co"]);
  });

  test("an unset or empty allowlist admits nobody", async () => {
    expect((await me(who({ email: "boss@x.co", verified: true }))).status).toBe(403);
    process.env.ADMIN_EMAILS = " , ,";
    expect((await me(who({ email: "", verified: true }))).status).toBe(403);
  });

  test("the legacy ADMIN_TOKEN is refused by the dashboard, alone or next to a session", async () => {
    const alone = await me(ADMIN_AUTH);
    expect(alone.status).toBe(401);
    const withMember = await me({ ...ADMIN_AUTH, ...who({ email: "student@x.co", verified: true }) });
    expect(withMember.status).toBe(403);
  });

  test("responses are never cacheable", async () => {
    for (const r of [await me(), await me(who()), await me(who({ role: "admin" }))]) expect(r.headers.get("cache-control")).toContain("no-store");
    const script = await app.request("/api/admin/seats", { headers: ADMIN_AUTH });
    expect(script.headers.get("cache-control")).toContain("no-store");
  });
});

describe("legacy token on script routes", () => {
  test("still works, and is recorded as the distinct actor 'token'", async () => {
    const r = await app.request("/api/admin/creation", { method: "POST", headers: { ...ADMIN_AUTH, "content-type": "application/json" }, body: '{"paused":true}' });
    expect(r.status).toBe(200);
    const entry = getAudit().find((a) => a.action === "pause-creation");
    expect(entry?.actor).toBe("token");
  });

  test("a signed-in admin session does NOT open script routes (they stay token-only until #77)", async () => {
    const r = await app.request("/api/admin/seats", { headers: who({ role: "admin" }) });
    expect(r.status).toBe(401);
  });
});

describe("origin exemption of the admin token", () => {
  const base = { origin: "https://evil.example", host: "labs.example", authorization: ADMIN_AUTH.authorization };
  test("script routes: a cross-origin request carrying the token is allowed (it is not a browser)", () => {
    expect(originAllowed({ ...base, path: "/api/admin/seats" })).toBe(true);
    expect(originAllowed({ ...base, path: "/api/playgrounds" })).toBe(true);
  });
  test("dashboard routes: the token buys no exemption, cross-origin is refused", () => {
    expect(originAllowed({ ...base, path: "/api/dash/me" })).toBe(false);
    expect(originAllowed({ ...base, path: "/api/dash/anything/else" })).toBe(false);
  });
  test("end to end: cross-site POST to a dashboard route with token + session cookie is refused 403 bad_origin", async () => {
    const r = await app.request("/api/dash/me", { method: "POST", headers: { ...ADMIN_AUTH, ...who({ role: "admin" }), origin: "https://evil.example", host: "labs.example" } });
    expect(r.status).toBe(403);
    expect((await r.json()).code).toBe("bad_origin");
  });
});

describe("teach routes need owner or admin", () => {
  const J = { "content-type": "application/json" };
  test("anonymous 401; plain member 403 on every teach route", async () => {
    for (const [path, method] of [["/api/teach/presence", "GET"], ["/api/teach/stats", "GET"], ["/api/teach/audit", "GET"], ["/api/teach/reset", "POST"], ["/api/teach/extend", "POST"], ["/api/teach/announce", "POST"]] as const) {
      const anon = await app.request(path, { method, headers: J, body: method === "POST" ? "{}" : undefined });
      expect([path, anon.status]).toEqual([path, 401]);
      const member = await app.request(path, { method, headers: { ...J, ...who({ email: "s@x.co", verified: true }) }, body: method === "POST" ? "{}" : undefined });
      expect([path, member.status]).toEqual([path, 403]);
    }
  });
  test("an org owner (instructor) keeps access", async () => {
    expect((await app.request("/api/teach/presence", { headers: who({ owner: true }) })).status).toBe(200);
  });
  test("an admin (role, or verified allowlisted email) has access without owning anything", async () => {
    expect((await app.request("/api/teach/presence", { headers: who({ role: "admin" }) })).status).toBe(200);
    process.env.ADMIN_EMAILS = "boss@x.co";
    expect((await app.request("/api/teach/audit", { headers: who({ email: "boss@x.co", verified: true }) })).status).toBe(200);
    expect((await app.request("/api/teach/audit", { headers: who({ email: "boss@x.co" }) })).status).toBe(403);
  });
  test("the legacy token does not open teach routes", async () => {
    expect((await app.request("/api/teach/presence", { headers: ADMIN_AUTH })).status).toBe(401);
  });
});

import { authStartupWarning } from "../src/admin";
import { testHooksEnabled } from "../src/admin-guard";

describe("production safety switches", () => {
  test("test hooks are on only for E2E_TEST_HOOKS=1 on a local, non-production, non-https run", () => {
    expect(testHooksEnabled({})).toBe(false);
    expect(testHooksEnabled({ E2E_TEST_HOOKS: "1" })).toBe(true);
    expect(testHooksEnabled({ E2E_TEST_HOOKS: "1", BETTER_AUTH_URL: "http://localhost:5611" })).toBe(true);
    expect(testHooksEnabled({ E2E_TEST_HOOKS: "1", NODE_ENV: "production" })).toBe(false);
    expect(testHooksEnabled({ E2E_TEST_HOOKS: "1", BETTER_AUTH_URL: "https://ailabs.rarefytech.com" })).toBe(false);
    expect(testHooksEnabled({ E2E_TEST_HOOKS: "true" })).toBe(false);
  });
  test("the user-flags seam is not mounted in this (hook-less) test app", async () => {
    const r = await app.request("/api/_test/user-flags", { method: "POST", headers: { ...ADMIN_AUTH, "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(404);
  });
  test("startup warns, without printing it, about a missing, short or placeholder auth secret", () => {
    expect(authStartupWarning({})).toBeNull(); // no database: sign-in is simply off
    expect(authStartupWarning({ POSTGRES_URL: "x" })).toMatch(/not set/);
    expect(authStartupWarning({ POSTGRES_URL: "x", BETTER_AUTH_SECRET: "tooshort" })).toMatch(/shorter/);
    const ph = "replace-with-32-plus-random-chars-and-more";
    const w = authStartupWarning({ POSTGRES_URL: "x", BETTER_AUTH_SECRET: ph })!;
    expect(w).toMatch(/placeholder/);
    expect(w).not.toContain(ph);
    expect(authStartupWarning({ POSTGRES_URL: "x", BETTER_AUTH_SECRET: "a".repeat(48) })).toBeNull();
  });
});
