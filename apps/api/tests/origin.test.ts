import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";
import { signPreview } from "../src/preview";
import { startServer } from "../src/server";
import { ADMIN_AUTH } from "./setup";

// CSRF / cross-site websocket hijacking: state-changing requests and websocket upgrades that carry a browser
// Origin (or Sec-Fetch-Site: cross-site) that is not the lab's are refused with 403.
const api = startServer(0);
afterAll(() => api.stop(true));
beforeEach(() => {
  clearPlaygrounds();
  delete process.env.PUBLIC_ORIGINS;
});

const json = { "content-type": "application/json" };
const create = (headers: Record<string, string>) =>
  app.request("/api/playgrounds", { method: "POST", headers: { ...json, host: "labs.example.com", ...headers }, body: "{}" });

describe("Origin check on state-changing HTTP", () => {
  test.each(["POST", "PUT", "PATCH", "DELETE"])("%s with a foreign Origin is 403", async (method) => {
    const res = await app.request("/api/playgrounds/nope/files/content", { method, headers: { ...json, host: "labs.example.com", origin: "https://evil.example" }, body: "{}" });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("bad_origin");
  });

  test("a foreign Origin cannot create a workspace; the same Origin as Host can", async () => {
    expect((await create({ origin: "https://evil.example" })).status).toBe(403);
    expect((await create({ origin: "https://labs.example.com" })).status).toBe(201);
  });

  test("Sec-Fetch-Site: cross-site is refused, even without an Origin", async () => {
    expect((await create({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await create({ "sec-fetch-site": "same-origin" })).status).toBe(201);
  });

  test("Origin: null (sandboxed or opaque contexts) is refused", async () => {
    expect((await create({ origin: "null" })).status).toBe(403);
  });

  test("clients with no Origin (curl, server-side, Playwright request) keep working", async () => {
    expect((await create({})).status).toBe(201);
  });

  test("GET is not subject to the check", async () => {
    const res = await app.request("/api/tracks", { headers: { origin: "https://evil.example", host: "labs.example.com" } });
    expect(res.status).toBe(200);
  });

  test("localhost dev origins are allowed only when the lab itself is on localhost", async () => {
    expect((await create({ host: "localhost:3000", origin: "http://localhost:5173" })).status).toBe(201);
    expect((await create({ host: "127.0.0.1:3000", origin: "http://localhost:5173" })).status).toBe(201);
    expect((await create({ host: "labs.example.com", origin: "http://localhost:5173" })).status).toBe(403);
  });

  test("PUBLIC_ORIGINS adds explicitly trusted origins (comma list)", async () => {
    process.env.PUBLIC_ORIGINS = "https://a.example, https://labs2.example.com";
    expect((await create({ origin: "https://labs2.example.com" })).status).toBe(201);
    expect((await create({ origin: "https://a.example" })).status).toBe(201);
    expect((await create({ origin: "https://evil.example" })).status).toBe(403);
  });

  test("malformed or tricky Origins never match the Host (userinfo, path, scheme, trailing dot, port)", async () => {
    for (const origin of [
      "https://evil.example@labs.example.com",
      "https://labs.example.com@evil.example",
      "https://labs.example.com/path",
      "https://labs.example.com?x=1",
      "ftp://labs.example.com",
      "chrome-extension://labs.example.com",
      "https://labs.example.com.",
      "https://labs.example.com:8443",
      "https://labs.example.com:443@evil.example",
      "https://labs.example.com\\@evil.example",
      "labs.example.com",
      "*",
    ]) expect([origin, (await create({ origin })).status]).toEqual([origin, 403]);
  });

  test("PUBLIC_ORIGINS entries are strict: wildcards, paths and junk trust nothing", async () => {
    process.env.PUBLIC_ORIGINS = "*, https://wild.example/anything, https://*.example.com, not a url, https://ok.example/";
    for (const origin of ["https://wild.example", "https://x.example.com", "*", "https://wild.example/anything"]) {
      expect([origin, (await create({ origin })).status]).toEqual([origin, 403]);
    }
    expect((await create({ origin: "https://ok.example" })).status).toBe(201);
    expect((await create({ origin: "HTTPS://OK.EXAMPLE" })).status).toBe(201);
  });

  test("the admin token on admin routes is exempt from the Origin rule", async () => {
    const res = await app.request("/api/admin/creation", { method: "POST", headers: { ...json, ...ADMIN_AUTH, host: "labs.example.com", origin: "https://evil.example" }, body: '{"paused":false}' });
    expect(res.status).toBe(200);
    // ...but a foreign Origin without the token never reaches the route
    const nope = await app.request("/api/admin/creation", { method: "POST", headers: { ...json, host: "labs.example.com", origin: "https://evil.example" }, body: '{"paused":false}' });
    expect(nope.status).toBe(403);
  });
});

describe("Origin check on websocket upgrades", () => {
  const upgrade = async (path: string, headers: Record<string, string>) =>
    (await fetch(`http://localhost:${api.port}${path}`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers } })).status;

  test.each(["/ws/terminal?session=x&term=t1", "/api/playgrounds/x/agent/api/pty/1"])("%s refuses a foreign Origin with 403", async (p) => {
    expect(await upgrade(p, { origin: "https://evil.example" })).toBe(403);
    expect(await upgrade(p, { "sec-fetch-site": "cross-site" })).toBe(403);
  });

  test("the same Origin passes the Origin check (and then meets the normal gate)", async () => {
    // not 403 "bad_origin": an unknown workspace is a plain 404 from the ownership gate
    expect(await upgrade("/ws/terminal?session=missing&term=t1", { origin: `http://localhost:${api.port}` })).toBe(404);
    expect(await upgrade("/ws/terminal?session=missing&term=t1", {})).toBe(404);
  });

  // An unsigned/unknown preview token is refused with 403 whatever the Origin, so it cannot show that the Origin rule
  // works. Use a REAL signed token in front of a live websocket (the HMR shape) and compare the outcomes.
  test("preview websocket (HMR): a real signed preview socket opens same-origin and is refused cross-site", async () => {
    const hmr = Bun.serve({ port: 0, fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no"); }, websocket: { message(ws, m) { ws.send(`echo:${m}`); } } });
    const created = await app.request("/api/playgrounds", { method: "POST", headers: { ...json, "x-session-key": "hmr-k" }, body: "{}" });
    const { id } = await created.json();
    const orig = driver.address.bind(driver);
    (driver as any).address = async () => ({ host: "127.0.0.1", port: hmr.port });
    const open = (origin?: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://localhost:${api.port}/preview/${signPreview(id, 5173)}/hmr`, origin ? ({ headers: { origin } } as any) : undefined);
        ws.onmessage = (e) => { ws.close(); resolve(String(e.data)); };
        ws.onopen = () => ws.send("hi");
        ws.onerror = () => resolve("refused");
      });
    try {
      expect(await open()).toBe("echo:hi"); // no Origin (tooling)
      expect(await open(`http://localhost:${api.port}`)).toBe("echo:hi"); // the lab's own page
      expect(await open("https://evil.example")).toBe("refused");
    } finally {
      (driver as any).address = orig;
      hmr.stop(true);
      await driver.destroy(id);
    }
  });
});
