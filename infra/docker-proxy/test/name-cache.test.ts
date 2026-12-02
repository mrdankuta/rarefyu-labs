import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DEFAULT_MAX_CONNECTIONS, startProxy } from "../src/server";
import { CFG, fakeUpstream, request, tmpDir } from "./helpers";

describe("docker-proxy container-name ownership cache and connection ceiling", () => {
  const t = tmpDir();
  let mineOwned = true;
  const up = fakeUpstream(t.dir, (_kind, ref) => {
    if (ref === "rfy-mine") return mineOwned ? { "rfy.workspace": "mine" } : { other: "1" };
    if (ref === "rfy-foreign") return { other: "1" };
    return null;
  });
  const sock = join(t.dir, "proxy-cache.sock");
  const proxy = startProxy({
    listen: sock,
    upstream: up.path,
    ...CFG,
    quiet: true,
    nameCacheTtlMs: 120,
  });

  afterAll(() => {
    proxy.stop();
    up.stop();
    t.rm();
  });

  test("DEFAULT_MAX_CONNECTIONS is at least 1024", () => {
    expect(DEFAULT_MAX_CONNECTIONS).toBeGreaterThanOrEqual(1024);
  });

  test("caches positive container-name ownership lookups and never caches foreign or missing", async () => {
    mineOwned = true;
    const before = up.lookups.length;
    expect((await request(sock, "POST", "/containers/rfy-mine/exec", { Cmd: ["id"] })).status).toBe(200);
    expect((await request(sock, "GET", "/containers/rfy-mine/json")).status).toBe(200);
    expect((await request(sock, "POST", "/containers/rfy-mine/exec", { Cmd: ["ls"] })).status).toBe(200);
    expect(up.lookups.slice(before).filter((p) => p === "/containers/rfy-mine/json")).toHaveLength(1);

    const beforeForeign = up.lookups.length;
    expect((await request(sock, "GET", "/containers/rfy-foreign/json")).status).toBe(403);
    expect((await request(sock, "GET", "/containers/rfy-foreign/json")).status).toBe(403);
    expect(up.lookups.slice(beforeForeign).filter((p) => p === "/containers/rfy-foreign/json")).toHaveLength(2);
  });

  test("invalidates cached container name on DELETE and on TTL expiry", async () => {
    mineOwned = true;
    await Bun.sleep(150); // ensure prior TTL expired
    expect((await request(sock, "GET", "/containers/rfy-mine/json")).status).toBe(200);

    // DELETE invalidates the cache immediately
    expect((await request(sock, "DELETE", "/containers/rfy-mine?force=1")).status).toBe(200);
    mineOwned = false;
    expect((await request(sock, "GET", "/containers/rfy-mine/json")).status).toBe(403);

    // Re-own, cache, then let TTL expire and un-own
    mineOwned = true;
    expect((await request(sock, "GET", "/containers/rfy-mine/json")).status).toBe(200);
    mineOwned = false;
    // Still cached before TTL expires
    expect((await request(sock, "GET", "/containers/rfy-mine/json")).status).toBe(200);
    await Bun.sleep(150);
    // Re-verified after TTL expires -> denied
    expect((await request(sock, "GET", "/containers/rfy-mine/json")).status).toBe(403);
  });

  test("default maxConnections accepts >256 concurrent connections", async () => {
    const sockets: { end(): void }[] = [];
    let closedCount = 0;
    for (let i = 0; i < 300; i++) {
      const s = await Bun.connect({
        unix: sock,
        socket: {
          data() {},
          close() { closedCount++; },
          end() { closedCount++; },
          error() { closedCount++; },
        },
      });
      sockets.push(s);
    }
    await Bun.sleep(30);
    expect(closedCount).toBe(0);
    for (const s of sockets) s.end();
  });
});
