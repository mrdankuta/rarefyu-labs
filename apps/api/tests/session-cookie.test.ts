import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { clearPlaygrounds } from "../src/playgrounds";
import { sidFromCookie, sidCookieName } from "../src/session-cookie";

// Cookie tossing (#66 review): a preview page on a sibling host of the lab can run document.cookie = "rfy_sid=…; Domain=<parent>".
// No header rewriting can stop that, so with a separate preview origin the lab's session cookie is __Host-rfy_sid over https
// (a __Host- cookie cannot carry Domain=, so no other host can set or shadow it) and a plain rfy_sid is not an identity there.
beforeAll(() => { process.env.ENFORCE_OWNERSHIP = "1"; });
afterAll(() => { process.env.ENFORCE_OWNERSHIP = "0"; });
const saved = process.env.PREVIEW_ORIGIN_TEMPLATE;
afterEach(() => { clearPlaygrounds(); if (saved === undefined) delete process.env.PREVIEW_ORIGIN_TEMPLATE; else process.env.PREVIEW_ORIGIN_TEMPLATE = saved; });
const ORIGIN_MODE = "https://p-{label}.preview.example.com";
const create = (headers: Record<string, string> = {}) =>
  app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-real-client-ip": "192.0.2.77", ...headers }, body: "{}" });

describe("session cookie name", () => {
  test("default mode (no separate preview origin) is unchanged: rfy_sid, with or without https", async () => {
    delete process.env.PREVIEW_ORIGIN_TEMPLATE;
    expect(sidCookieName("https")).toBe("rfy_sid");
    const res = await create({ "x-forwarded-proto": "https" });
    expect(res.headers.get("set-cookie")).toMatch(/^rfy_sid=[\w-]+; Max-Age=86400; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  });

  test("SID_COOKIE_MAX_AGE_SEC sets the cookie lifetime (multi-day programs); bad values fall back to 24 h", async () => {
    const was = process.env.SID_COOKIE_MAX_AGE_SEC;
    try {
      process.env.SID_COOKIE_MAX_AGE_SEC = String(15 * 86_400);
      expect((await create({ "x-forwarded-proto": "https" })).headers.get("set-cookie")).toMatch(/Max-Age=1296000;/);
      for (const bad of ["0", "-5", "abc", "1.5", ""]) {
        process.env.SID_COOKIE_MAX_AGE_SEC = bad;
        expect((await create({ "x-forwarded-proto": "https" })).headers.get("set-cookie")).toMatch(/Max-Age=86400;/);
      }
      process.env.SID_COOKIE_MAX_AGE_SEC = String(10 * 365 * 86_400); // capped at 60 days
      expect((await create({ "x-forwarded-proto": "https" })).headers.get("set-cookie")).toMatch(/Max-Age=5184000;/);
    } finally {
      if (was === undefined) delete process.env.SID_COOKIE_MAX_AGE_SEC; else process.env.SID_COOKIE_MAX_AGE_SEC = was;
    }
  });

  test("with a separate preview origin over https it is __Host-rfy_sid: Secure, Path=/, no Domain", async () => {
    process.env.PREVIEW_ORIGIN_TEMPLATE = ORIGIN_MODE;
    const res = await create({ "x-forwarded-proto": "https" });
    const c = res.headers.get("set-cookie") ?? "";
    expect(c).toMatch(/^__Host-rfy_sid=[\w-]+; /);
    expect(c).toMatch(/; Secure/);
    expect(c).toMatch(/; Path=\//);
    expect(c).not.toMatch(/domain=/i);
    expect(c).toMatch(/HttpOnly/);
  });

  test("with a separate preview origin over plain http (local dev) the name stays rfy_sid", async () => {
    process.env.PREVIEW_ORIGIN_TEMPLATE = ORIGIN_MODE;
    expect((await create()).headers.get("set-cookie")).toMatch(/^rfy_sid=/);
  });
});

describe("reading the session cookie", () => {
  test("a tossed plain rfy_sid is not an identity over https in origin mode; only the __Host- one counts", () => {
    process.env.PREVIEW_ORIGIN_TEMPLATE = ORIGIN_MODE;
    expect(sidFromCookie("rfy_sid=attacker", "https")).toBe("");
    expect(sidFromCookie("rfy_sid=attacker; __Host-rfy_sid=victim", "https")).toBe("victim");
    expect(sidFromCookie("__Host-rfy_sid=victim; rfy_sid=attacker", "https")).toBe("victim");
    expect(sidFromCookie("x=1;__Host-rfy_sid=v2", "https")).toBe("v2");
    expect(sidFromCookie("a__Host-rfy_sid=zzz", "https")).toBe("");
  });
  test("default mode keeps reading rfy_sid exactly as before (and ignores a __Host- one)", () => {
    delete process.env.PREVIEW_ORIGIN_TEMPLATE;
    expect(sidFromCookie("rfy_sid=abc; x=1", "https")).toBe("abc");
    expect(sidFromCookie("__Host-rfy_sid=abc", "https")).toBe("");
  });
  test("end to end: in origin mode a request that only carries a tossed rfy_sid owns nothing", async () => {
    process.env.PREVIEW_ORIGIN_TEMPLATE = ORIGIN_MODE;
    const made = await create({ "x-forwarded-proto": "https" });
    const sid = /__Host-rfy_sid=([\w-]+)/.exec(made.headers.get("set-cookie") ?? "")![1]!;
    const id = (await made.json()).id as string;
    const files = (cookie: string) => app.request(`/api/playgrounds/${id}/files`, { headers: { cookie, "x-forwarded-proto": "https", "x-real-client-ip": "192.0.2.77" } });
    expect((await files(`__Host-rfy_sid=${sid}`)).status).toBe(200);
    expect((await files(`rfy_sid=${sid}`)).status).toBe(403); // the right value under the wrong (tossable) name is nothing
    expect((await files(`rfy_sid=other; __Host-rfy_sid=${sid}`)).status).toBe(200); // a tossed one beside it cannot shadow it
  });
});
