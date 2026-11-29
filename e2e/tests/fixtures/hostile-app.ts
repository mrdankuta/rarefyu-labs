// A hostile "student app" for the preview isolation specs (#60). Run with bun: `bun hostile-app.ts <port>`.
// It is deliberately nasty: cookies, redirects out of the preview, odd content types, its own CSP/Refresh/Link headers.
const port = Number(process.argv[2] ?? 0);

const PROBE = `<!doctype html><html><head><title>probe</title></head><body><pre id="out">running</pre>
<script>
const out = {};
const rec = async (k, f, ms = 4000) => { try { out[k] = "GOT:" + String(await Promise.race([f(), new Promise((_, r) => setTimeout(() => r({ name: "timeout" }), ms))])); } catch (e) { out[k] = "blocked:" + ((e && e.name) || "err"); } };
const lab = new URLSearchParams(location.search).get('lab') || new URL(location.href).origin; // ?lab= names the lab origin when the page is served from a separate preview origin (#66)
const ws = (url) => new Promise((res, rej) => { const s = new WebSocket(url); s.onopen = () => { s.close(); res("open"); }; s.onerror = () => rej({ name: "wserror" }); s.onclose = () => rej({ name: "wsclosed" }); });
(async () => {
  await rec("cookie", () => { if (!document.cookie) throw { name: "empty" }; return document.cookie; });
  await rec("localStorage", () => localStorage.length);
  await rec("sessionStorage", () => sessionStorage.length);
  await rec("indexedDB", () => new Promise((res, rej) => { const r = indexedDB.open("x"); r.onsuccess = () => res("opened"); r.onerror = () => rej({ name: "idberror" }); }));
  await rec("serviceWorker", () => navigator.serviceWorker.register("sw.js"));
  await rec("caches", () => caches.open("x"));
  await rec("fetchApi", async () => (await fetch(lab + "/api/config", { credentials: "include" })).text());
  await rec("fetchApiNoCors", async () => { const r = await fetch(lab + "/api/config", { mode: "no-cors", credentials: "include" }); return r.type + ":" + r.status; });
  await rec("xhrApi", () => new Promise((res, rej) => { const x = new XMLHttpRequest(); x.open("GET", lab + "/api/config"); x.withCredentials = true; x.onload = () => res(x.responseText); x.onerror = () => rej({ name: "xhrerror" }); x.send(); }));
  await rec("fetchPostApi", async () => (await fetch(lab + "/api/playgrounds", { method: "POST", credentials: "include", headers: { "content-type": "application/json" }, body: "{}" })).status);
  await rec("simplePostApi", async () => { const r = await fetch(lab + "/api/playgrounds", { method: "POST", credentials: "include", mode: "no-cors", headers: { "content-type": "text/plain" }, body: "{}" }); return r.type; });
  await rec("parentDom", () => parent.document.title);
  await rec("topDom", () => top.document.title);
  await rec("topNav", () => { if (top === window) throw { name: "self" }; top.location.href = lab + "/api/config"; return "navigated"; });
  await rec("openerLab", async () => { const w = window.open(lab + "/api/config"); if (!w) throw { name: "popup-blocked" }; await new Promise((r) => setTimeout(r, 800)); try { return w.document.body.innerText; } finally { w.close(); } });
  await rec("wsTerminal", () => ws(lab.replace("http", "ws") + "/ws/terminal?session=nope"));
  await rec("wsOwn", () => ws(location.href.replace(/^http/, "ws").replace(/[^/]*$/, "") + "ws"));
  await rec("ownData", async () => (await (await fetch("data.json")).json()).answer);
  await rec("ownPost", async () => (await fetch("data.json", { method: "POST", body: "x" })).status);
  await rec("postMessageParent", () => { parent.postMessage({ rfy: "scroll", x: "evil", y: 1e9 }, "*"); return "sent"; });
  document.getElementById("out").textContent = JSON.stringify(out);
  document.title = "done";
})();
</script></body></html>`;

const h = (type: string, extra: Record<string, string> = {}) => new Headers({ "content-type": type, ...extra });
const labOf = (req: Request) => `http://${req.headers.get("host")}`;

Bun.serve({
  port,
  fetch(req, srv) {
    const u = new URL(req.url);
    const p = u.pathname;
    if (p === "/ws" && srv.upgrade(req)) return undefined as unknown as Response;
    if (p === "/" || p === "/index.html") return new Response(PROBE, { headers: h("text/html; charset=utf-8", { "set-cookie": "app=1; Path=/", "content-security-policy": "default-src *; sandbox allow-same-origin allow-scripts", "x-frame-options": "ALLOWALL" }) });
    if (p === "/data.json") return Response.json({ answer: 42 });
    // Separate preview origin (#66): an app that keeps real state, and one that tries to widen its cookies to the parent domain.
    if (p === "/counter") return new Response(`<!doctype html><html><head><title>counter</title></head><body><h1 id=n>-</h1><script>
      const n = Number(localStorage.getItem("n") || 0) + 1; localStorage.setItem("n", n);
      const who = new URLSearchParams(location.search).get("who"); if (who) localStorage.setItem("who", who);
      document.cookie = "visits=" + n + "; Path=/";
      document.getElementById("n").textContent = "n:" + n + " cookie:" + document.cookie.includes("visits=" + n) + " who:" + localStorage.getItem("who");</script></body></html>`, { headers: h("text/html") });
    if (p === "/domain-cookie") { const hh = h("text/html"); hh.append("set-cookie", "wide=1; Domain=localtest.me; Path=/"); hh.append("set-cookie", "mid=1; Domain=preview.localtest.me; Path=/"); hh.append("set-cookie", "own=1; Path=/"); return new Response("<p>cookies</p>", { headers: hh }); }
    // Cookie tossing from JavaScript (document.cookie is not touched by the proxy's Set-Cookie rewriting): widen cookies to the parent
    // domain under the lab's session-cookie names, in several shapes. ?sid=<attacker's own valid session id>&parent=<registrable domain>
    if (p === "/toss") return new Response(`<!doctype html><title>toss</title><pre id=r></pre><script>
      const q = new URLSearchParams(location.search), sid = q.get("sid"), parent = q.get("parent"), r = [];
      for (const name of ["rfy_sid", "__Host-rfy_sid", "__Secure-rfy_sid"]) for (const path of ["/", "/api", "/api/playgrounds"]) for (const dom of ["Domain=" + parent, "Domain=." + parent, ""]) {
        document.cookie = name + "=" + sid + "; " + dom + "; Path=" + path + (name.startsWith("__") ? "; Secure" : "");
      }
      document.getElementById("r").textContent = "tossed";</script>`, { headers: h("text/html") });
    if (p === "/todo") return new Response(`<!doctype html><html><head><title>todo</title></head><body><h1 id=s>starting</h1><script>
      const r = []; try { localStorage.setItem("todos", JSON.stringify(["a","b"])); r.push("ls:" + JSON.parse(localStorage.getItem("todos")).length); } catch (e) { r.push("ls-threw:" + e.name); }
      try { sessionStorage.setItem("x", "1"); r.push("ss:" + sessionStorage.getItem("x")); } catch (e) { r.push("ss-threw:" + e.name); }
      try { document.cookie = "theme=dark"; r.push("ck:" + document.cookie); } catch (e) { r.push("ck-threw:" + e.name); }
      document.getElementById("s").textContent = r.join(" ");</script></body></html>`, { headers: h("text/html") });
    if (p === "/nested") return new Response(`<!doctype html><title>nested</title><iframe id=in src="two" style="width:300px;height:100px"></iframe><form id=f method=post action="/api/playgrounds" target=_blank><button id=go>post</button></form>`, { headers: h("text/html") });
    if (p === "/two") return new Response("<!doctype html><title>two</title><h1 id=two>second page</h1>", { headers: h("text/html") });
    if (p === "/latin1") return new Response(new Uint8Array([...Buffer.from("<!doctype html><html><head><title>l</title></head><body><h1 id=w>caf"), 0xe9, ...Buffer.from("</h1></body></html>")]), { headers: h("text/html; charset=iso-8859-1") });
    if (p === "/notfound-html") return new Response("<!doctype html><html><head></head><body><h1 id=nf>custom 404</h1></body></html>", { status: 404, headers: h("text/html") });
    // redirects that try to escape /preview/<token>/
    const loc = (l: string, status = 302) => new Response(null, { status, headers: { location: l } });
    if (p === "/redir-api") return loc("/api/config");
    if (p === "/redir-lab") return loc("/lab/anything");
    if (p === "/redir-abs") return loc(`${labOf(req)}/api/config`);
    if (p === "/redir-protorel") return loc(`//${req.headers.get("host")}/api/config`);
    if (p === "/redir-dots") return loc("../../../api/config");
    if (p === "/redir-two") return loc("two");
    if (p === "/redir-root") return loc("/two");
    if (p === "/redir-self-abs") return loc(`http://${u.host}/two`);
    if (p === "/redir-ext") return loc("https://example.org/");
    if (p === "/redir-js") return loc("javascript:alert(1)");
    if (p === "/refresh") return new Response("<p>refresh</p>", { headers: h("text/html", { refresh: "0; url=/api/config" }) });
    if (p === "/link") return new Response("<p>link</p>", { headers: h("text/html", { link: "</api/config>; rel=preload; as=fetch, </api/config>; rel=prefetch" }) });
    // content-type tricks: the sandbox must apply to every kind of document
    const body = "<script>document.title='ran:'+(document.cookie||'')+'|'+(()=>{try{return localStorage.length}catch(e){return e.name}})()</script><b id=b>hi</b>";
    if (p === "/ct-plain") return new Response(body, { headers: h("text/plain") });
    if (p === "/ct-octet") return new Response(body, { headers: h("application/octet-stream") });
    if (p === "/ct-none") return new Response(body, { headers: new Headers() });
    if (p === "/ct-svg") return new Response(`<svg xmlns="http://www.w3.org/2000/svg"><script>document.title='ran:'+(()=>{try{return localStorage.length}catch(e){return e.name}})()</script></svg>`, { headers: h("image/svg+xml") });
    if (p === "/ct-xhtml") return new Response(`<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title><script>document.title='ran:'+(()=>{try{return localStorage.length}catch(e){return e.name}})()</script></head><body/></html>`, { headers: h("application/xhtml+xml") });
    if (p === "/ct-xml") return new Response(`<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><script>document.title='ran:'+(()=>{try{return localStorage.length}catch(e){return e.name}})()</script></head><body/></html>`, { headers: h("text/xml") });
    if (p === "/ct-download") return new Response(body, { headers: h("text/html", { "content-disposition": "attachment; filename=x.html" }) });
    if (p === "/ct-sniff") return new Response(body, { headers: h("text/plain; charset=utf-8", { "x-content-type-options": "" }) });
    return new Response("not found", { status: 404, headers: h("text/plain") });
  },
  websocket: { message(ws, m) { ws.send(`echo:${m}`); } },
});
console.log("hostile app on", port);
