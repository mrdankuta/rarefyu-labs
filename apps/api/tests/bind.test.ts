import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bindHost, startServer } from "../src/server";

describe("API bind address (spec #61)", () => {
  test("defaults to loopback", () => {
    expect(bindHost({})).toBe("127.0.0.1");
    expect(bindHost({ API_HOST: "  " })).toBe("127.0.0.1");
  });
  test("API_HOST overrides", () => {
    expect(bindHost({ API_HOST: "0.0.0.0" })).toBe("0.0.0.0");
  });
  test("server actually listens on loopback by default", () => {
    const s = startServer(0);
    try {
      expect(s.hostname).toBe("127.0.0.1");
    } finally {
      s.stop(true);
    }
  });
  test("compose pins the api to loopback and caddy proxies to loopback", () => {
    const c = readFileSync(new URL("../../../infra/compose.yaml", import.meta.url), "utf8");
    expect(c).toMatch(/API_HOST:\s*127\.0\.0\.1/);
    const f = readFileSync(new URL("../../../infra/Caddyfile", import.meta.url), "utf8");
    expect(f).toContain("reverse_proxy /api/* 127.0.0.1:3000");
  });
});
