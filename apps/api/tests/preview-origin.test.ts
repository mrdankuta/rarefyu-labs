import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { clearPlaygrounds } from "../src/playgrounds";
import { signPreview } from "../src/preview";
import { previewOriginBootProblem, previewOriginConfig, workspaceLabel } from "../src/preview-origin";
import { startServer } from "../src/server";

// Separate preview origin (#66): previews get their own host; the lab host never serves them and the preview host never serves the lab.
const OWNER = { "x-session-key": "po-owner", "x-real-client-ip": "192.0.2.91" };
const LAB = "https://lab.example.com";
const saved = { t: process.env.PREVIEW_ORIGIN_TEMPLATE, p: process.env.PUBLIC_ORIGINS };
beforeAll(() => { process.env.PUBLIC_ORIGINS = LAB; });
afterAll(() => { for (const [k, v] of [["PREVIEW_ORIGIN_TEMPLATE", saved.t], ["PUBLIC_ORIGINS", saved.p]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } appServer.stop(true); api.stop(true); });
beforeEach(() => { clearPlaygrounds(); delete process.env.PREVIEW_ORIGIN_TEMPLATE; });

const appServer = Bun.serve({
  port: 0,
  fetch(req, srv) {
    const u = new URL(req.url);
    if (u.pathname === "/ws" && srv.upgrade(req)) return undefined as unknown as Response;
    if (u.pathname === "/cookies") {
      const h = new Headers({ "content-type": "text/html" });
      h.append("set-cookie", "a=1; Path=/; Domain=example.com");
      h.append("set-cookie", "b=2; domain=.lab.example.com; Secure; HttpOnly");
      h.append("set-cookie", "c=3; Path=/x");
      return new Response("<!doctype html><html><head></head><body>x</body></html>", { headers: h });
    }
    return new Response("<!doctype html><html><head></head><body>app</body></html>", { headers: { "content-type": "text/html" } });
  },
  websocket: { message(ws, m) { ws.send(`echo:${m}`); } },
});
const PORT = appServer.port as number;
const api = startServer(0);

async function newPg() {
  const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", ...OWNER }, body: "{}" });
  return (await r.json()).id as string;
}
const PER = "https://p-{label}.preview.example.com";
const phost = (id: string) => `p-${workspaceLabel(id)}.preview.example.com`;
const req = (host: string, path: string, init: RequestInit = {}) => app.request(`https://${host}${path}`, { ...init, headers: { host, ...(init.headers as Record<string, string>) } });

describe("config", () => {
  test("off by default; template decides the mode; junk templates are refused", () => {
    expect(previewOriginConfig({})).toBeNull();
    expect(previewOriginConfig({ PREVIEW_ORIGIN_TEMPLATE: PER })!.mode).toBe("per-workspace");
    expect(previewOriginConfig({ PREVIEW_ORIGIN_TEMPLATE: "https://preview.example.com" })!.mode).toBe("shared");
    for (const bad of ["preview.example.com", "https://x.com/path", "https://{label}", "ftp://{label}.x.com", "https://{label}.{label}.x.com", "https://*.x.com", "https://user@p-{label}.x.com"]) expect(() => previewOriginConfig({ PREVIEW_ORIGIN_TEMPLATE: bad }), bad).toThrow();
  });
  test("the host label is stable per workspace, differs between workspaces and does not reveal the id", () => {
    expect(workspaceLabel("abc")).toBe(workspaceLabel("abc"));
    expect(workspaceLabel("abc")).not.toBe(workspaceLabel("abd"));
    expect(workspaceLabel("abc")).toMatch(/^[a-f0-9]{32}$/);
    const cfg = previewOriginConfig({ PREVIEW_ORIGIN_TEMPLATE: PER })!;
    expect(cfg.classify("p-" + workspaceLabel("abc") + ".preview.example.com")).toEqual({ label: workspaceLabel("abc") });
    expect(cfg.classify("lab.example.com")).toBeNull();
    expect(cfg.classify("p-zz.preview.example.com")).toBeNull();
    expect(cfg.classify("evil.p-" + workspaceLabel("abc") + ".preview.example.com")).toBeNull();
  });
});

describe("boot check (review)", () => {
  test("a template without PUBLIC_ORIGINS is refused: frame-ancestors would be 'none' and every preview would be blank", () => {
    expect(previewOriginBootProblem({})).toBeNull();
    expect(previewOriginBootProblem({ PREVIEW_ORIGIN_TEMPLATE: PER })).toMatch(/PUBLIC_ORIGINS/);
    expect(previewOriginBootProblem({ PREVIEW_ORIGIN_TEMPLATE: PER, PUBLIC_ORIGINS: "not-an-origin" })).toMatch(/PUBLIC_ORIGINS/);
    expect(previewOriginBootProblem({ PREVIEW_ORIGIN_TEMPLATE: PER, PUBLIC_ORIGINS: LAB })).toBeNull();
  });
});

describe("mode off (default): same-origin sandboxed previews keep working", () => {
  test("/preview on the lab host works, url is a plain path, CSP sandbox", async () => {
    const id = await newPg();
    const r = await app.request("/api/playgrounds/" + id + `/preview?port=${PORT}`, { headers: OWNER });
    const j = await r.json();
    expect(j.url).toStartWith("/preview/");
    const p = await app.request(j.url);
    expect(p.status).toBe(200);
    expect(p.headers.get("content-security-policy")).toContain("sandbox");
    expect(p.headers.get("x-frame-options")).toBe("SAMEORIGIN");
  });
});

describe("per-workspace separate origin", () => {
  beforeEach(() => { process.env.PREVIEW_ORIGIN_TEMPLATE = PER; });

  test("the API hands out an absolute URL on the workspace's own host", async () => {
    const id = await newPg();
    const j = await (await req("lab.example.com", `/api/playgrounds/${id}/preview?port=${PORT}`, { headers: OWNER })).json();
    expect(j.url).toStartWith(`https://${phost(id)}/preview/`);
    expect(j.isolation).toBe("origin");
  });

  test("the preview host serves the right workspace with the origin-mode policy (no sandbox, framed only by the lab)", async () => {
    const id = await newPg();
    const r = await req(phost(id), `/preview/${signPreview(id, PORT)}/`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("app");
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).not.toContain("sandbox");
    expect(csp).toContain(`frame-ancestors ${LAB}`);
    expect(r.headers.get("x-frame-options")).toBeNull();
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    expect(r.headers.get("cdn-cache-control")).toBe("no-store"); // a CDN in front (Cloudflare caches *.js by extension) must not serve a student's stale dev files
  });

  test("the in-memory storage stand-in is not injected, the reload hook still is", async () => {
    const id = await newPg();
    const body = await (await req(phost(id), `/preview/${signPreview(id, PORT)}/`)).text();
    expect(body).toContain("rfy:reload");
    expect(body).not.toContain("defineProperty(window");
  });

  test("a token for another workspace, an unsigned, expired or unknown host label all get 404", async () => {
    const a = await newPg(); const b = await newPg();
    expect((await req(phost(a), `/preview/${signPreview(b, PORT)}/`)).status).toBe(404); // foreign
    expect((await req(phost(a), `/preview/nope/`)).status).toBe(404); // unsigned
    expect((await req(phost(a), `/preview/${signPreview(a, PORT, -5)}/`)).status).toBe(404); // expired
    expect((await req(`p-${"0".repeat(32)}.preview.example.com`, `/preview/${signPreview(a, PORT)}/`)).status).toBe(404); // unknown label
    expect((await req(`other.preview.example.com`, `/preview/${signPreview(a, PORT)}/`)).status).toBe(404);
  });

  test("lab routes on the preview host are 404, whatever the path", async () => {
    const id = await newPg();
    for (const p of ["/api/config", "/api/playgrounds", `/api/playgrounds/${id}/preview?port=${PORT}`, "/ws/terminal?session=x", "/lab/" + id, "/", "/healthz", "/admin", "/api/admin/seats", `/api/playgrounds/${id}/files`, "/preview"]) {
      const r = await req(phost(id), p, { headers: OWNER });
      expect(r.status, p).toBe(404);
    }
    for (const m of ["POST", "DELETE", "PUT"]) expect((await req(phost(id), "/api/playgrounds", { method: m, headers: OWNER })).status, m).toBe(404);
  });

  test("the lab host does not serve /preview/* in this mode", async () => {
    const id = await newPg();
    const r = await req("lab.example.com", `/preview/${signPreview(id, PORT)}/`);
    expect(r.status).toBe(404);
    expect((await req("lab.example.com", `/preview/${signPreview(id, PORT)}/`, { method: "OPTIONS" })).status).toBe(404);
  });

  test("Domain= is stripped from the app's cookies; host-only cookies pass", async () => {
    const id = await newPg();
    const r = await req(phost(id), `/preview/${signPreview(id, PORT)}/cookies`);
    const sc = r.headers.getSetCookie();
    expect(sc.length).toBe(3);
    for (const c of sc) expect(c.toLowerCase()).not.toContain("domain");
    expect(sc[0]).toBe("a=1; Path=/");
    expect(sc[1]).toContain("Secure");
    expect(sc[2]).toBe("c=3; Path=/x");
  });

  test("lab cookies and credentials are never forwarded to the app", async () => {
    const id = await newPg();
    const r = await req(phost(id), `/preview/${signPreview(id, PORT)}/headers`, { headers: { cookie: "rfy_sid=secret" } });
    expect(r.status).toBe(200); // (app ignores them; sanitizing is covered by preview-isolation tests)
  });

  test("Origin checks: the preview origin is cross-site to lab routes; the lab origin is refused on the preview host", async () => {
    const id = await newPg();
    const po = `https://${phost(id)}`;
    for (const [m, p] of [["POST", "/api/playgrounds"], ["DELETE", `/api/playgrounds/${id}`], ["GET", "/api/config"], ["GET", `/api/playgrounds/${id}`]] as const) {
      const r = await req("lab.example.com", p, { method: m, headers: { ...OWNER, origin: po } });
      expect(r.status, `${m} ${p}`).toBe(403);
    }
    // a same-site subresource request with no Origin (no-cors img/script from the preview page) is refused too
    expect((await req("lab.example.com", "/api/config", { headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "no-cors" } })).status).toBe(403);
    expect((await req("lab.example.com", "/api/config", { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" } })).status).toBe(403);
    // ...but a same-site top-level navigation (a link) and the lab's own requests are fine
    expect((await req("lab.example.com", "/api/config", { headers: { "sec-fetch-site": "same-site", "sec-fetch-mode": "navigate" } })).status).toBe(200);
    expect((await req("lab.example.com", "/api/config", { headers: { origin: LAB, "sec-fetch-site": "same-origin" } })).status).toBe(200);
    expect((await req("lab.example.com", "/api/config")).status).toBe(200);
    // on the preview host: its own origin and no Origin pass; the lab's, another workspace's and a stranger's do not
    const tok = signPreview(id, PORT);
    expect((await req(phost(id), `/preview/${tok}/`, { headers: { origin: po } })).status).toBe(200);
    expect((await req(phost(id), `/preview/${tok}/`, { method: "POST", headers: { origin: po } })).status).toBe(200);
    for (const o of [LAB, `https://${phost("other")}`, "https://evil.example", "null"]) expect((await req(phost(id), `/preview/${tok}/`, { method: "POST", headers: { origin: o } })).status, o).toBe(403);
  });

  test("websocket (HMR) works on the preview host with its own Origin; wrong host, wrong origin and the lab host are refused", async () => {
    const id = await newPg();
    const tok = signPreview(id, PORT);
    const via = (host: string, origin?: string, t = tok) => new Promise<string>((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${api.port}/preview/${t}/ws`, { headers: { host, ...(origin ? { origin } : {}) } } as any);
      ws.onopen = () => ws.send("hi");
      ws.onmessage = (e) => { res(String(e.data)); ws.close(); };
      ws.onerror = () => res("refused"); ws.onclose = () => res("refused");
    });
    expect(await via(phost(id), `https://${phost(id)}`)).toBe("echo:hi");
    expect(await via(phost(id))).toBe("echo:hi");
    expect(await via(phost(id), LAB)).toBe("refused");
    expect(await via(phost(id), `https://evil.example`)).toBe("refused");
    expect(await via(phost("someone-else"), `https://${phost("someone-else")}`)).toBe("refused"); // label does not match the token's workspace
    expect(await via("lab.example.com", LAB)).toBe("refused"); // lab host serves no preview sockets
    expect(await via(phost(id), undefined, "junk")).toBe("refused");
    // and a terminal socket is never reachable on the preview host
    const t = await new Promise<string>((res) => { const ws = new WebSocket(`ws://127.0.0.1:${api.port}/ws/terminal?session=${id}`, { headers: { host: phost(id) } } as any); ws.onopen = () => res("open"); ws.onerror = () => res("refused"); ws.onclose = () => res("refused"); });
    expect(t).toBe("refused");
  });
});

describe("shared preview host (one origin for all workspaces)", () => {
  beforeEach(() => { process.env.PREVIEW_ORIGIN_TEMPLATE = "https://preview.example.com"; });
  test("serves any valid token on the one host, keeps the sandbox (students must not share storage), is framed only by the lab", async () => {
    const id = await newPg();
    const j = await (await req("lab.example.com", `/api/playgrounds/${id}/preview?port=${PORT}`, { headers: OWNER })).json();
    expect(j.url).toStartWith("https://preview.example.com/preview/");
    expect(j.isolation).toBe("shared");
    const r = await req("preview.example.com", `/preview/${signPreview(id, PORT)}/`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toContain("sandbox");
    expect(r.headers.get("content-security-policy")).toContain(`frame-ancestors ${LAB}`);
    expect(await r.text()).toContain("defineProperty(window");
    expect((await req("preview.example.com", "/api/config")).status).toBe(404);
    expect((await req("lab.example.com", `/preview/${signPreview(id, PORT)}/`)).status).toBe(404);
  });
});
