import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";
import { signPreview } from "../src/preview";
import { startServer } from "../src/server";

// Preview isolation stopgap (#60): a student's preview must not be able to act as the lab or the viewer.
const OWNER = { "x-session-key": "pi-owner", "x-real-client-ip": "192.0.2.90" };
beforeEach(() => clearPlaygrounds());

async function newPg() {
  const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", ...OWNER }, body: "{}" });
  return (await r.json()).id as string;
}

// A hostile student app: sets cookies and other dangerous headers, echoes whatever it was sent.
const appServer = Bun.serve({
  port: 0,
  fetch(req, srv) {
    const u = new URL(req.url);
    if (u.pathname === "/ws" && srv.upgrade(req)) return undefined as unknown as Response;
    if (u.pathname === "/headers") return Response.json(Object.fromEntries(req.headers));
    if (u.pathname === "/echo" && req.method === "POST") return req.text().then((t) => new Response(`got:${t}`));
    if (u.pathname === "/evil") {
      const h = new Headers({ "content-type": "text/html", "content-security-policy": "default-src *", "x-frame-options": "ALLOWALL", "clear-site-data": '"cookies", "storage"', "access-control-allow-origin": "https://evil.example", "service-worker-allowed": "/" });
      h.append("set-cookie", "session=pwned; Path=/");
      h.append("set-cookie", "other=1; Path=/preview");
      h.set("set-cookie2", "legacy=1");
      return new Response("<!doctype html><html><head><title>x</title></head><body>evil</body></html>", { headers: h });
    }
    if (u.pathname === "/host") return new Response(req.headers.get("host"));
    if (u.pathname.startsWith("/redir-")) {
      const to: Record<string, string> = { api: "/api/config", lab: "/lab/x", abs: "http://localhost:3000/api/config", proto: "//localhost:3000/api/config", dots: "../../../api/config", two: "two", root: "/two?a=1#h", self: `http://${req.headers.get("host")}/two`, loop: `http://127.0.0.1:${PORT}/two`, ext: "https://example.org/x", js: "javascript:alert(1)", data: "data:text/html,x", file: "file:///etc/passwd" };
      return new Response(null, { status: 302, headers: { location: to[u.pathname.slice(7)]! } });
    }
    if (u.pathname === "/refresh") return new Response("x", { headers: { "content-type": "text/html", refresh: "0; url=" + (u.searchParams.get("to") ?? "") } });
    if (u.pathname === "/latin1") return new Response(new Uint8Array([...Buffer.from("<html><head></head><body>caf"), 0xe9, ...Buffer.from("</body></html>")]), { headers: { "content-type": "text/html; charset=iso-8859-1" } });
    if (u.pathname === "/err404") return new Response("<html><head></head><body>oops</body></html>", { status: 404, headers: { "content-type": "text/html" } });
    if (u.pathname === "/endless") return new Response(new ReadableStream({ pull(c) { c.enqueue(new TextEncoder().encode("<!--" + "x".repeat(65536) + "-->")); } }), { headers: { "content-type": "text/html" } });
    if (u.pathname === "/plain") return new Response("just text", { headers: { "content-type": "text/plain" } });
    if (u.pathname === "/nohead") return new Response("<p>no head</p>", { headers: { "content-type": "text/html" } });
    return new Response("ok", { headers: { "content-type": "text/plain" } });
  },
  websocket: { message(ws, m) { ws.send(`echo:${m}`); } },
});
const PORT = appServer.port as number;
const api = startServer(0);
afterAll(() => { appServer.stop(true); api.stop(true); });

async function url() {
  const id = await newPg();
  return { id, base: `/preview/${signPreview(id, PORT)}/` };
}
const get = (base: string, path: string, headers: Record<string, string> = {}, method = "GET", body?: string) =>
  app.request(`${base}${path}`, { method, headers, body });

describe("preview responses", () => {
  test("Set-Cookie / Set-Cookie2 / Clear-Site-Data from the app never reach the browser", async () => {
    const { id, base } = await url();
    const r = await get(base, "evil");
    expect(r.status).toBe(200);
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(r.headers.get("set-cookie2")).toBeNull();
    expect(r.headers.get("clear-site-data")).toBeNull();
    expect(r.headers.get("service-worker-allowed")).toBeNull();
    await driver.destroy(id);
  });

  test("CSP sandbox without allow-same-origin, frame, nosniff and referrer rules on every response (app html, text, errors)", async () => {
    const { id, base } = await url();
    const bad = await app.request(`/preview/not-a-token/`);
    expect(bad.status).toBe(403);
    for (const r of [await get(base, "evil"), await get(base, "plain"), bad]) {
      const csp = r.headers.get("content-security-policy") ?? "";
      expect(csp).toMatch(/(^|;\s*)sandbox\s/);
      const sandbox = /sandbox([^;]*)/.exec(csp)![1]!;
      expect(sandbox).toContain("allow-scripts");
      expect(sandbox).not.toContain("allow-same-origin");
      expect(sandbox).not.toContain("allow-top-navigation");
      expect(csp).toContain("frame-ancestors 'self'");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
      expect(r.headers.get("referrer-policy")).toBe("no-referrer");
      expect(r.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    }
    // the app cannot weaken them with its own headers
    const evil = await get(base, "evil");
    expect(evil.headers.get("content-security-policy")).not.toContain("default-src *");
    expect(evil.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    // an opaque-origin page reads its own app's responses: cors from "null" must work, nothing wider than the app itself
    expect(evil.headers.get("access-control-allow-origin")).toBe("*");
    expect(evil.headers.get("access-control-allow-credentials")).toBeNull();
    await driver.destroy(id);
  });

  test("html gets the reload hook; other content and no-head html are handled", async () => {
    const { id, base } = await url();
    const html = await (await get(base, "evil")).text();
    expect(html).toContain("rfy:reload");
    expect(html.indexOf("rfy:reload")).toBeGreaterThan(html.indexOf("<head>"));
    expect(html.indexOf("rfy:reload")).toBeLessThan(html.indexOf("<title>"));
    expect(await (await get(base, "plain")).text()).toBe("just text");
    expect(await (await get(base, "nohead")).text()).toContain("rfy:reload");
    await driver.destroy(id);
  });

  test("preflight from the sandboxed (Origin: null) page is answered", async () => {
    const { id, base } = await url();
    const r = await get(base, "echo", { origin: "null", "access-control-request-method": "POST", "access-control-request-headers": "content-type", "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }, "OPTIONS");
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("content-type");
    await driver.destroy(id);
  });
});

describe("redirects and the reload hook", () => {
  test("a redirect from the app can never leave /preview/<token>/ for the lab", async () => {
    const { id, base } = await url();
    const loc = async (n: string, host = "localhost:3000") => { const r = await get(base, `redir-${n}`, { host }); return { s: r.status, l: r.headers.get("location") }; };
    // app-relative targets stay in the preview prefix; the app's own absolute URLs map back too
    expect((await loc("two")).l).toBe(`${base}two`);
    expect((await loc("root")).l).toBe(`${base}two?a=1#h`);
    expect((await loc("loop")).l).toBe(`${base}two`);
    expect((await loc("self")).l).toBe(`${base}two`);
    // the lab's own URLs (path-absolute, absolute, protocol-relative, dot-dot) are not followed out of the preview: they stay under it
    for (const n of ["api", "lab", "dots"]) expect((await loc(n)).l, n).toStartWith(base);
    for (const n of ["abs", "proto"]) { const r = await loc(n); expect(r.s, n).toBe(502); expect(r.l, n).toBeNull(); }
    // other sites are fine to visit, other schemes are not
    expect((await loc("ext")).l).toBe("https://example.org/x");
    for (const n of ["js", "data", "file"]) { const r = await loc(n); expect(r.s, n).toBe(502); expect(r.l, n).toBeNull(); }
    await driver.destroy(id);
  });

  test("the Refresh header is mapped like a redirect", async () => {
    const { id, base } = await url();
    const r = (to: string) => get(base, `refresh?to=${encodeURIComponent(to)}`, { host: "localhost:3000" });
    expect((await r("/two")).headers.get("refresh")).toBe(`0; url=${base}two`);
    expect((await r("/api/config")).headers.get("refresh")).toBe(`0; url=${base}api/config`);
    expect((await r("http://localhost:3000/api/config")).headers.get("refresh")).toBeNull();
    await driver.destroy(id);
  });

  test("the app sees its own Host, not the lab's", async () => {
    const { id, base } = await url();
    expect(await (await get(base, "host", { host: "lab.example.test" })).text()).toBe(`127.0.0.1:${PORT}`);
    await driver.destroy(id);
  });

  test("injection keeps the page's bytes (non-utf8 charset), covers error pages and never buffers an endless body", async () => {
    const { id, base } = await url();
    const bytes = new Uint8Array(await (await get(base, "latin1")).arrayBuffer());
    expect(bytes).toContain(0xe9);
    expect(new TextDecoder("latin1").decode(bytes)).toContain("rfy:reload");
    const nf = await get(base, "err404");
    expect(nf.status).toBe(404);
    expect(await nf.text()).toContain("rfy:reload");
    const r = await get(base, "endless");
    const rd = r.body!.getReader();
    let got = 0;
    while (got < 300_000) { const { value, done } = await rd.read(); if (done) break; got += value!.length; }
    await rd.cancel();
    expect(got).toBeGreaterThan(200_000);
    await driver.destroy(id);
  });
});

describe("requests to the app", () => {
  test("lab cookies, Authorization and x-session-key never reach the app", async () => {
    const { id, base } = await url();
    const r = await get(base, "headers", { cookie: "rfy_session=secret", authorization: "Bearer lab-secret", "x-session-key": "seat-key", "proxy-authorization": "Basic eA==", "x-custom": "kept" });
    const seen = (await r.json()) as Record<string, string>;
    expect(seen.cookie).toBeUndefined();
    expect(seen.authorization).toBeUndefined();
    expect(seen["x-session-key"]).toBeUndefined();
    expect(seen["proxy-authorization"]).toBeUndefined();
    expect(seen["x-custom"]).toBe("kept");
    await driver.destroy(id);
  });
});

describe("cross-site rules", () => {
  test("same-origin, direct (none) and header-less requests pass", async () => {
    const { id, base } = await url();
    for (const h of [{ "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" }, { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, {}])
      expect((await get(base, "plain", h)).status).toBe(200);
    await driver.destroy(id);
  });

  test("a foreign website's fetch or form post is refused (cross-site with a real Origin)", async () => {
    const { id, base } = await url();
    const x = { "sec-fetch-site": "cross-site", origin: "https://evil.example" };
    expect((await get(base, "plain", { ...x, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" })).status).toBe(403);
    expect((await get(base, "echo", { ...x, "sec-fetch-mode": "cors" }, "POST", "x")).status).toBe(403);
    expect((await get(base, "plain", { ...x, "sec-fetch-mode": "cors" }, "OPTIONS")).status).toBe(403);
    // a "same-site" sibling origin is not the lab either
    expect((await get(base, "plain", { "sec-fetch-site": "same-site", origin: "https://other.example.test", host: "lab.example.test" })).status).toBe(403);
    await driver.destroy(id);
  });

  test("another site cannot frame or embed a preview", async () => {
    const { id, base } = await url();
    for (const dest of ["iframe", "frame", "embed", "object"])
      expect((await get(base, "plain", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": dest, "x-probe": dest })).status).toBe(dest === "iframe" || dest === "frame" ? 200 : 403);
    await driver.destroy(id);
  });

  test("the sandboxed page itself (Origin: null, cross-site) still reaches its own app: fetch, POST, assets, navigation", async () => {
    const { id, base } = await url();
    const sb = { "sec-fetch-site": "cross-site", origin: "null" };
    expect(await (await get(base, "plain", { ...sb, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" })).text()).toBe("just text");
    expect(await (await get(base, "echo", { ...sb, "sec-fetch-mode": "cors", "content-type": "text/plain" }, "POST", "ping")).text()).toBe("got:ping");
    expect((await get(base, "plain", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" })).status).toBe(200); // subresource: no Origin on GET
    expect((await get(base, "plain", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" })).status).toBe(200); // link opened in a new tab: sandboxed by CSP
    await driver.destroy(id);
  });

  test("the generic Origin rule is unchanged for the lab API: Origin null is still refused", async () => {
    const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", origin: "null" }, body: "{}" });
    expect(r.status).toBe(403);
  });
});

describe("preview websocket (HMR) from a sandboxed page", () => {
  test("opens with Origin null; foreign and cross-site-with-real-Origin sockets are refused; token still required", async () => {
    const created = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "pi-ws" }, body: "{}" });
    const { id } = await created.json();
    const open = (path: string, origin?: string) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://localhost:${api.port}${path}`, origin ? ({ headers: { origin } } as any) : undefined);
        ws.onmessage = (e) => { ws.close(); resolve(String(e.data)); };
        ws.onopen = () => ws.send("hi");
        ws.onerror = () => resolve("refused");
      });
    const p = `/preview/${signPreview(id, PORT)}/ws`;
    expect(await open(p, "null")).toBe("echo:hi");
    expect(await open(p, `http://localhost:${api.port}`)).toBe("echo:hi");
    expect(await open(p, "https://evil.example")).toBe("refused");
    expect(await open(`/preview/${signPreview(id, PORT)}x/ws`, "null")).toBe("refused");
    // Origin null is still refused on every other socket
    const term = await fetch(`http://localhost:${api.port}/ws/terminal?session=${id}&term=t`, { headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", origin: "null" } });
    expect(term.status).toBe(403);
    await driver.destroy(id);
  });
});

describe("storage stand-in", () => {
  test("the hook carries an in-memory localStorage/sessionStorage/cookie fallback", async () => {
    const { id, base } = await url();
    const html = await (await get(base, "evil")).text();
    expect(html).toContain('defineProperty(window,"localStorage"');
    expect(html).toContain('defineProperty(document,"cookie"');
    await driver.destroy(id);
  });
});
