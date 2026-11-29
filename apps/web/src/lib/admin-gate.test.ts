import { describe, expect, test } from "bun:test";
import { gateOutcome, safeNext, signInUrl } from "./admin-gate";

describe("safeNext: where to go after sign-in", () => {
  test("keeps same-site paths", () => {
    expect(safeNext("/admin")).toBe("/admin");
    expect(safeNext("/lab/abc?x=1#y")).toBe("/lab/abc?x=1#y");
  });
  test.each([
    ["absolute url", "https://evil.example/admin"],
    ["protocol-relative", "//evil.example"],
    ["backslash trick", "/\\evil.example"],
    ["javascript scheme", "javascript:alert(1)"],
    ["no leading slash", "admin"],
    ["empty", ""],
    ["encoded double slash", "/%2F%2Fevil.example"],
    ["control chars", "/admin\r\nx"],
  ])("rejects %s", (_n, v) => expect(safeNext(v)).toBe("/admin"));
  test("null and undefined fall back", () => {
    expect(safeNext(null)).toBe("/admin");
    expect(safeNext(undefined, "/")).toBe("/");
  });
});

describe("signInUrl", () => {
  test("returns the visitor to the page they asked for", () => {
    expect(signInUrl("/admin")).toBe("/sign-in?next=%2Fadmin");
  });
});

describe("gateOutcome: what the admin page does with the API's answer", () => {
  test("401 -> redirect to sign-in with a way back", () => {
    expect(gateOutcome(401, {}, "/admin")).toEqual({ kind: "redirect", to: "/sign-in?next=%2Fadmin" });
  });
  test("403 -> forbidden, carrying nothing from the body", () => {
    expect(gateOutcome(403, { email: "leak@x.co", code: "admin_required" }, "/admin")).toEqual({ kind: "forbidden" });
  });
  test("200 -> allow, only the identity fields the shell shows", () => {
    expect(gateOutcome(200, { id: "u1", email: "a@x.co", role: "admin", via: "role", secret: "nope" }, "/admin")).toEqual({
      kind: "allow", me: { id: "u1", email: "a@x.co", role: "admin", via: "role" },
    });
  });
  test("a 200 with a malformed body is not trusted", () => {
    expect(gateOutcome(200, { nope: 1 }, "/admin").kind).toBe("unavailable");
  });
  test("a 429 says so and when to retry (Retry-After, clamped), and never allows", () => {
    expect(gateOutcome(429, null, "/admin", "7")).toEqual({ kind: "rate_limited", retryAfterSec: 7 });
    expect(gateOutcome(429, { id: "u", email: "a", role: "admin", via: "role" }, "/admin", "999999")).toEqual({ kind: "rate_limited", retryAfterSec: 3600 });
    for (const bad of [undefined, null, "", "soon", "0", "-3"]) expect(gateOutcome(429, null, "/admin", bad as never)).toEqual({ kind: "rate_limited", retryAfterSec: 30 });
  });
  test("anything else (API down, 5xx, 429) is unavailable, never allow", () => {
    for (const s of [0, 404, 500, 502, 503]) expect(gateOutcome(s, { id: "u", email: "a", role: "admin", via: "role" }, "/admin").kind).toBe("unavailable");
  });
});

describe("safeNext: more redirect tricks", () => {
  const vectors = [
    "//evil.com",
    "/\\evil.com",
    "/%2f/evil.com",
    "/%2F%2Fevil.com",
    "/%5cevil.com",
    "/\t/evil.com",
    "/\n/evil.com",
    "/\r/evil.com",
    "/%09/evil.com",
    "/%0a/evil.com",
    "/%0d/evil.com",
    "/admin%0d%0aSet-Cookie:%20x=1",
    "\\\\evil.com",
    "https:evil",
    "javascript:alert(1)",
    "/%",
    "/admin\r\nSet-Cookie: x=1",
    " //evil.com",
    "evil.com",
    `/admin?${"x=".padEnd(2100, "a")}`,
    "/admin?password=secret",
    "/admin?Password=secret",
    "/admin?newPassword=secret",
    "/admin?pwd=secret",
  ];
  for (const v of vectors) test(JSON.stringify(v.slice(0, 40)), () => expect(safeNext(v)).toBe("/admin"));
  test("keeps plain same-site paths, including encoded dots that stay on this host", () => {
    expect(safeNext("/admin?x=1#y")).toBe("/admin?x=1#y");
    expect(safeNext("/%252f/evil.com")).toBe("/%252f/evil.com"); // one more decode level never happens in a Location header
  });
});
