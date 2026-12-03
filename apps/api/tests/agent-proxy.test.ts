import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { upstreamHeaders, upstreamPath, clampAgentDirectory, clampPromptFileUri, sanitizeAgentDirectory } from "../src/agent-proxy";
import { extractContextLimit } from "../src/agent-server";
import { driver } from "../src/drivers";
import { startServer } from "../src/server";

// Wiring of the agent routes into the real app (ownership middleware, cookies) and the
// websocket relay. The local driver runs the stub opencode via OPENCODE_BIN.
const STUB = new URL("./fixtures/fake-opencode.ts", import.meta.url).pathname;
let api: ReturnType<typeof startServer>;
let id = "";
let cookie = "";
// Playground records count against shared quotas, so tests release theirs.
async function release() {
  if (!id) return;
  await app.request(`/api/playgrounds/${id}`, { method: "DELETE", headers: { cookie } });
  await driver.destroy(id).catch(() => {});
  id = "";
}
// Other suites call clearPlaygrounds() in global hooks, so each test provisions its own workspace.
async function fresh() {
  await release();
  // Own client IP each time: per-IP quotas are shared with every other suite in the process.
  const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
  const res = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-real-client-ip": ip }, body: "{}" });
  expect(res.status).toBe(201);
  id = (await res.json()).id;
  cookie = `rfy_sid=${/rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")![1]}`;
}
const base = () => `http://127.0.0.1:${api.port}`;

beforeAll(async () => {
  if (driver.backend !== "local") return;
  process.env.ENFORCE_OWNERSHIP = "1";
  (driver as unknown as { opencode: string[] }).opencode = [STUB];
  api = startServer(0);
});
afterAll(async () => {
  process.env.ENFORCE_OWNERSHIP = "0";
  await release();
  api?.stop(true);
});

describe("agent proxy in the real app", () => {
  test("POST starts, GET reports, proxy forwards, ownership enforced", async () => {
    await fresh();
    expect((await app.request(`/api/playgrounds/${id}/agent`, { headers: { cookie } })).status).toBe(200);
    const s = await app.request(`/api/playgrounds/${id}/agent`, { method: "POST", headers: { cookie } });
    const startedText = await s.text();
    const started = JSON.parse(startedText);
    expect(started.state).toBe("healthy");
    expect(started.keyed).toBe(false); // an anonymous playground has no class seat
    expect(started.contextLimit).toBe(128000);
    expect(startedText).not.toMatch(/sk-stub-secret-never-leak|apiKey|internal\.secret|"options"/);
    const statusRes = await app.request(`/api/playgrounds/${id}/agent`, { headers: { cookie } });
    const statusText = await statusRes.text();
    expect(statusRes.status).toBe(200);
    expect(JSON.parse(statusText).contextLimit).toBe(128000);
    expect(statusText).not.toMatch(/sk-stub-secret-never-leak|apiKey|internal\.secret|"options"/);
    for (const blocked of ["credential", "model", "model/default", "provider", "config"]) {
      expect((await app.request(`/api/playgrounds/${id}/agent/api/${blocked}`, { headers: { cookie } })).status).toBe(404);
    }
    const vcsRes = await app.request(`/api/playgrounds/${id}/agent/api/vcs`, { headers: { cookie } });
    expect(vcsRes.status).toBe(200);
    expect(await vcsRes.json()).toEqual({ data: { branch: "main" } });
    const info = await app.request(`/api/playgrounds/${id}/agent/api/info`, { headers: { cookie } });
    expect(info.status).toBe(200);
    for (const h of [{}, { cookie: "rfy_sid=other" }]) {
      expect((await app.request(`/api/playgrounds/${id}/agent`, { headers: h })).status).toBe(403);
      expect((await app.request(`/api/playgrounds/${id}/agent`, { method: "POST", headers: h })).status).toBe(403);
      expect((await app.request(`/api/playgrounds/${id}/agent/api/info`, { headers: h })).status).toBe(403);
      expect((await app.request(`/api/playgrounds/${id}/agent/api/vcs`, { headers: h })).status).toBe(403);
    }
  });

  test("the existing agent broker routes are untouched", async () => {
    await fresh();
    const r = await app.request(`/api/playgrounds/${id}/agent/pending`, { headers: { cookie } });
    expect(r.status).toBe(200);
    expect(await r.json()).toHaveProperty("pending");
  });

  test("websocket upgrades relay through the proxy for the owner only", async () => {
    await fresh();
    await app.request(`/api/playgrounds/${id}/agent`, { method: "POST", headers: { cookie } });
    const url = `ws://127.0.0.1:${api.port}/api/playgrounds/${id}/agent/api/pty/p1/connect`;
    const open = (headers: Record<string, string>) =>
      new Promise<WebSocket>((res, rej) => {
        const ws = new WebSocket(url, { headers } as any);
        ws.onopen = () => res(ws);
        ws.onerror = () => rej(new Error("refused"));
      });
    const ws = await open({ cookie });
    const reply = await new Promise<string>((res) => { ws.onmessage = (e) => res(String(e.data)); ws.send("hi"); });
    expect(reply).toBe("echo:hi");
    ws.close();
    await expect(open({ cookie: "rfy_sid=other" })).rejects.toThrow();
    await expect(open({})).rejects.toThrow();
  });
});

describe("path mapping", () => {
  test("only /api/ paths map, traversal and encoded separators do not", () => {
    expect(upstreamPath("w", "/api/playgrounds/w/agent/api/session/1/message")).toBe("/api/session/1/message");
    for (const p of ["/api/playgrounds/w/agent/", "/api/playgrounds/w/agent/openapi.json", "/api/playgrounds/w/agent/api/../x", "/api/playgrounds/w/agent/api/%2e%2e/x", "/api/playgrounds/w/agent/api/a%2fb", "/api/playgrounds/w/agent/api/a\\b", "/api/playgrounds/w/agent/api//x"])
      expect([p, upstreamPath("w", p)]).toEqual([p, null]);
  });
  test("key-bearing upstream surfaces are not reachable (credential store, config, providers, models, integrations)", () => {
    const pre = "/api/playgrounds/w/agent";
    for (const p of ["/api/credential", "/api/credential/cred_1", "/api/integration", "/api/integration/opencode-go/connect/key", "/api/config", "/api/experimental/config", "/api/provider", "/api/provider/x", "/api/model", "/api/model/default", "/api/CREDENTIAL", "/api/%63redential"])
      expect([p, upstreamPath("w", pre + p)]).toEqual([p, null]);
    // what the chat panel needs still maps (note: "/api/modelling" style prefixes are not swept up by accident)
    for (const p of ["/api/session", "/api/session/x/prompt", "/api/session/x/interrupt", "/api/session/active", "/api/event", "/api/info", "/api/vcs"])
      expect(upstreamPath("w", pre + p)).toBe(p);
  });
  test("client credentials are dropped and server credentials injected", () => {
    const h = upstreamHeaders(new Headers({ authorization: "Basic x", cookie: "a=b", host: "evil", "x-keep": "1" }), { origin: "", host: "", port: 0, authorization: "Basic server" });
    expect(h.get("authorization")).toBe("Basic server");
    expect(h.get("cookie")).toBeNull();
    expect(h.get("host")).toBeNull();
    expect(h.get("x-keep")).toBe("1");
  });
});

describe("extractContextLimit", () => {
  test("extracts safe positive integer from /api/model/default and /api/model shapes", () => {
    expect(extractContextLimit({ data: { id: "m1", apiKey: "secret", limit: { context: 200000 } } })).toBe(200000);
    expect(extractContextLimit({ limit: { context: 64000 } })).toBe(64000);
    expect(extractContextLimit({ data: { model: { contextWindow: 32000 } } })).toBe(32000);
    expect(
      extractContextLimit(
        {
          data: [
            { id: "m1", providerID: "p1", limit: { context: 16000 } },
            { id: "m2", providerID: "p2", limit: { context: 128000 } },
          ],
        },
        { providerID: "p2", modelID: "m2" },
      ),
    ).toBe(128000);
  });

  test("rejects non-integers, non-positive numbers, strings, and missing matches", () => {
    for (const bad of [0, -100, 128.5, Number.NaN, Number.POSITIVE_INFINITY, "128000", null, undefined]) {
      expect(extractContextLimit({ data: { limit: { context: bad } } })).toBeUndefined();
    }
    expect(extractContextLimit(null)).toBeUndefined();
    expect(extractContextLimit({ data: [{ id: "m1", limit: { context: 1000 } }] }, { modelID: "other" })).toBeUndefined();
  });
});

describe("context directory clamping and proxy forwarding", () => {
  const root = "/home/student/workspace";

  test("clampAgentDirectory accepts root and subdirs, rejects traversal and external paths", () => {
    expect(clampAgentDirectory(root, "")).toBe(root);
    expect(clampAgentDirectory(root, ".")).toBe(root);
    expect(clampAgentDirectory(root, "src")).toBe(`${root}/src`);
    expect(clampAgentDirectory(root, "apps/web/src")).toBe(`${root}/apps/web/src`);
    expect(clampAgentDirectory(root, root)).toBe(root);
    expect(clampAgentDirectory(root, `${root}/sub`)).toBe(`${root}/sub`);

    for (const bad of [
      "../secret",
      "src/../../etc",
      "%2e%2e/etc",
      "a%2fb",
      "a\\b",
      "src\x00evil",
      "/",
      "/etc/passwd",
      `${root}2`,
      `${root}-evil`,
      `${root}/../other`,
    ]) {
      expect([bad, clampAgentDirectory(root, bad)]).toEqual([bad, null]);
    }
  });

  test("sanitizeAgentDirectory clamps query and header, fails closed without root, rejects conflicts", () => {
    const u1 = new URL("http://x/api/vcs?directory=src");
    expect(sanitizeAgentDirectory(u1, new Headers(), root)).toEqual({
      ok: true,
      search: `?directory=${encodeURIComponent(`${root}/src`)}`,
      directory: `${root}/src`,
    });
    expect(sanitizeAgentDirectory(new URL("http://x/api/vcs?directory=src"), new Headers(), undefined).ok).toBe(false);
    expect(sanitizeAgentDirectory(new URL("http://x/api/vcs?directory=a&directory=b"), new Headers(), root).ok).toBe(false);
    expect(sanitizeAgentDirectory(new URL("http://x/api/vcs?directory=a"), new Headers({ "x-opencode-directory": "b" }), root).ok).toBe(false);
    expect(sanitizeAgentDirectory(new URL("http://x/api/vcs?directory=../etc"), new Headers(), root).ok).toBe(false);

    const h = upstreamHeaders(new Headers({ "x-opencode-directory": "/etc" }), { origin: "", host: "", port: 0, authorization: "Basic s" }, `${root}/src`);
    expect(h.get("x-opencode-directory")).toBe(`${root}/src`);
    const hClean = upstreamHeaders(new Headers({ "x-opencode-directory": "/etc" }), { origin: "", host: "", port: 0, authorization: "Basic s" });
    expect(hClean.get("x-opencode-directory")).toBeNull();
  });

  test("real app clamps ?directory= and x-opencode-directory, rejects traversal, and updates /api/vcs branch", async () => {
    await fresh();
    await app.request(`/api/playgrounds/${id}/agent`, { method: "POST", headers: { cookie } });
    const wsRoot = driver.workspaceDir!(id);
    await driver.makeDir(id, "subapp");

    // Initialize subapp as its own git repo on branch feature-sub
    const init = Bun.spawnSync(["git", "-C", `${wsRoot}/subapp`, "init", "-b", "feature-sub"], { stdout: "ignore", stderr: "ignore" });
    expect(init.exitCode).toBe(0);

    const echoRes = await app.request(`/api/playgrounds/${id}/agent/api/_stub/echo?directory=subapp`, { headers: { cookie } });
    expect(echoRes.status).toBe(200);
    const echo = await echoRes.json();
    expect(echo.directoryQuery).toBe(`${wsRoot}/subapp`);
    expect(echo.directoryHeader).toBe(`${wsRoot}/subapp`);

    const vcsSub = await app.request(`/api/playgrounds/${id}/agent/api/vcs?directory=subapp`, { headers: { cookie } });
    expect(vcsSub.status).toBe(200);
    expect(await vcsSub.json()).toEqual({ data: { branch: "feature-sub", worktree: `${wsRoot}/subapp` } });

    const createRes = await app.request(`/api/playgrounds/${id}/agent/api/session?directory=subapp`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(createRes.status).toBe(200);
    expect(await createRes.json()).toMatchObject({
      body: { location: { directory: `${wsRoot}/subapp` } },
      directoryQuery: `${wsRoot}/subapp`,
      directoryHeader: `${wsRoot}/subapp`,
    });

    const moveSub = await app.request(`/api/playgrounds/${id}/agent/api/session/ses_1/move?directory=subapp`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ directory: "subapp" }),
    });
    expect(moveSub.status).toBe(200);
    expect(await moveSub.json()).toMatchObject({
      body: { directory: `${wsRoot}/subapp` },
      directoryQuery: `${wsRoot}/subapp`,
      directoryHeader: `${wsRoot}/subapp`,
    });

    const moveRoot = await app.request(`/api/playgrounds/${id}/agent/api/session/ses_1/move?directory=`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ directory: "" }),
    });
    expect(moveRoot.status).toBe(200);
    expect(await moveRoot.json()).toMatchObject({
      body: { directory: wsRoot },
      directoryQuery: wsRoot,
      directoryHeader: wsRoot,
    });

    // Traversal & external paths rejected with 400
    for (const badUrl of [
      `/api/playgrounds/${id}/agent/api/vcs?directory=${encodeURIComponent("../etc")}`,
      `/api/playgrounds/${id}/agent/api/vcs?directory=${encodeURIComponent("/etc/passwd")}`,
      `/api/playgrounds/${id}/agent/api/vcs?directory=${encodeURIComponent(`${wsRoot}2`)}`,
    ]) {
      expect((await app.request(badUrl, { headers: { cookie } })).status).toBe(400);
    }
    expect((await app.request(`/api/playgrounds/${id}/agent/api/vcs`, { headers: { cookie, "x-opencode-directory": "../etc" } })).status).toBe(400);

    // WebSocket upgrade with traversal ?directory= is rejected
    const badWsUrl = `ws://127.0.0.1:${api.port}/api/playgrounds/${id}/agent/api/pty/p1/connect?directory=${encodeURIComponent("../etc")}`;
    await expect(
      new Promise<WebSocket>((res, rej) => {
        const ws = new WebSocket(badWsUrl, { headers: { cookie } } as any);
        ws.onopen = () => res(ws);
        ws.onerror = () => rej(new Error("refused"));
      }),
    ).rejects.toThrow();
  });

  test("clampPromptFileUri and POST /api/session/:id/prompt clamp attachment URIs inside workspaceRoot", async () => {
    const root = "/home/student/workspace";
    expect(clampPromptFileUri(root, ".lab/attachments/shot.png")).toBe(`file://${root}/.lab/attachments/shot.png`);
    expect(clampPromptFileUri(root, `file://${root}/subapp/img.png`)).toBe(`file://${root}/subapp/img.png`);
    expect(clampPromptFileUri(root, "../etc/passwd")).toBeNull();
    expect(clampPromptFileUri(root, "file:///etc/passwd")).toBeNull();
    expect(clampPromptFileUri(root, "https://example.com/a.png")).toBeNull();
    expect(clampPromptFileUri(root, root)).toBeNull();

    await fresh();
    await app.request(`/api/playgrounds/${id}/agent`, { method: "POST", headers: { cookie } });
    const wsRoot = driver.workspaceDir!(id);

    const okRes = await app.request(`/api/playgrounds/${id}/agent/api/session/ses_1/prompt`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        text: "inspect this",
        files: [
          { uri: ".lab/attachments/shot.png", name: "shot.png" },
          { uri: `file://${wsRoot}/subapp/diagram.png`, name: "diagram.png" },
        ],
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      data: { id: "msg_1" },
      body: {
        text: "inspect this",
        files: [
          { uri: `file://${encodeURI(`${wsRoot}/.lab/attachments/shot.png`)}`, name: "shot.png" },
          { uri: `file://${encodeURI(`${wsRoot}/subapp/diagram.png`)}`, name: "diagram.png" },
        ],
      },
    });

    const badRes = await app.request(`/api/playgrounds/${id}/agent/api/session/ses_1/prompt`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        text: "sneaky",
        files: [{ uri: "../../etc/passwd", name: "passwd" }],
      }),
    });
    expect(badRes.status).toBe(400);
  });
});
