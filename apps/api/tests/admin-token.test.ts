import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { adminTokenProblem, tokensEqual } from "../src/admin";
import { TEST_ADMIN_TOKEN } from "./setup";
import { clearPlaygrounds, isCreationPaused, setCreationPaused } from "../src/playgrounds";

const STRONG = "t".repeat(8) + "-strong-test-admin-token-" + "9".repeat(8);
const PLACEHOLDER = "replace-with-long-random"; // the value shipped in .env.example

beforeEach(() => clearPlaygrounds());
afterEach(() => {
  process.env.ADMIN_TOKEN = TEST_ADMIN_TOKEN;
  setCreationPaused(false);
});

const pause = (token?: string) =>
  app.request("/api/admin/creation", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: '{"paused":true}',
  });

describe("admin token strength", () => {
  test.each([
    ["unset", undefined],
    ["empty", ""],
    ["short", "short-token-123"],
    ["23 chars", "x".repeat(23)],
    ["the .env.example placeholder", PLACEHOLDER],
    ["a placeholder-prefixed value", `${PLACEHOLDER}-v2-and-more`],
  ])("admin routes are disabled when the token is %s", async (_n, value) => {
    if (value === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = value;
    expect(adminTokenProblem()).not.toBeNull();
    // even presenting exactly that value (or nothing) is refused with a stable "disabled" error
    for (const t of [value, undefined]) {
      for (const [path, method] of [
        ["/api/admin/creation", "POST"],
        ["/api/admin/reconcile", "POST"],
        ["/api/admin/seats", "GET"],
        ["/api/playgrounds", "DELETE"],
      ] as const) {
        const res = await app.request(path, { method, headers: t ? { authorization: `Bearer ${t}`, "content-type": "application/json" } : { "content-type": "application/json" }, body: method === "POST" ? '{"paused":true}' : undefined });
        expect(res.status).toBe(503);
        expect((await res.json()).code).toBe("admin_disabled");
      }
    }
    expect(isCreationPaused()).toBe(false);
  });

  test("a strong token enables the routes; a wrong or missing bearer is 401", async () => {
    process.env.ADMIN_TOKEN = STRONG;
    expect(adminTokenProblem()).toBeNull();
    expect((await pause()).status).toBe(401);
    expect((await pause(STRONG.slice(0, -1) + "X")).status).toBe(401);
    expect((await pause(STRONG + "x")).status).toBe(401);
    expect((await pause(STRONG)).status).toBe(200);
  });

  test("tokens compare by digest in constant time (equal length, no early exit)", () => {
    expect(tokensEqual("abc", "abc")).toBe(true);
    expect(tokensEqual("abc", "abd")).toBe(false);
    expect(tokensEqual("abc", "abcd")).toBe(false);
    expect(tokensEqual("", "abc")).toBe(false);
  });
});
