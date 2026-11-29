import { originAllowed } from "./origin";
import { labFrameAncestors, originOkOnPreviewHost, previewOriginConfig, type PreviewOriginConfig } from "./preview-origin";

/**
 * Preview isolation stopgap (spec #56, ticket #60; the durable fix is a separate preview origin, ticket #66).
 *
 * A student's app is served from the lab's own origin. Without protection its JavaScript would run with the lab's
 * authority. So every /preview/ response carries a CSP `sandbox` WITHOUT allow-same-origin: the page gets an opaque
 * origin ("null"), which cannot send the lab's cookies (SameSite=Lax is not sent cross-site), cannot read the lab's
 * storage, and cannot read lab API responses (no CORS allowance). The token in the URL is the only credential the
 * preview route accepts; the lab session is never needed for, or forwarded to, a preview.
 */

const PREVIEW_SANDBOX = "sandbox allow-scripts allow-forms allow-popups allow-modals";
export const PREVIEW_CSP = `${PREVIEW_SANDBOX}; frame-ancestors 'self'`;

/** Headers that carry the lab's authority and must never be forwarded to the student's app. */
const LAB_REQUEST_HEADERS = ["cookie", "authorization", "proxy-authorization", "x-session-key"];

/** Response headers from the student's app that are dropped (cookies, site-data wipes, and anything that fights our policy). */
const DROPPED_RESPONSE_HEADERS = [
  "set-cookie", "set-cookie2", "clear-site-data", "service-worker-allowed",
  "content-security-policy", "content-security-policy-report-only", "x-frame-options", "permissions-policy",
  "access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-headers",
  "access-control-allow-methods", "access-control-expose-headers", "access-control-max-age", "cross-origin-resource-policy",
];

/** `upstreamHost` is the app's own host:port: the app must see itself, not the lab, so any absolute URL it builds is its own. */
export function sanitizeRequestHeaders(src: Headers, upstreamHost?: string): Headers {
  const h = new Headers(src);
  for (const k of LAB_REQUEST_HEADERS) h.delete(k);
  if (upstreamHost) h.set("host", upstreamHost);
  h.set("accept-encoding", "identity"); // so the reload hook can be added to html without re-encoding
  return h;
}

/** Remove everything dangerous the app set, then apply the lab's policy. Works on a fresh Headers copy. */
export function previewResponseHeaders(src: Headers, cfg: PreviewOriginConfig | null = previewOriginConfig()): Headers {
  const h = new Headers(src);
  const cookies = h.getSetCookie();
  for (const k of DROPPED_RESPONSE_HEADERS) h.delete(k);
  // A preview with its own origin may keep its own cookies, but only host-only ones: a Domain= attribute could widen them to
  // the lab's (parent) domain, so it is removed and the cookie stays on the preview host.
  if (cfg?.mode === "per-workspace") for (const c of cookies) h.append("set-cookie", stripCookieDomain(c));
  applyPreviewPolicy(h, cfg);
  return h;
}

export function stripCookieDomain(cookie: string): string {
  return cookie.split(";").filter((part, i) => i === 0 || !/^\s*domain\s*=/i.test(part)).join(";");
}

/** The lab's own policy headers, applied to app responses and to the proxy's own errors alike. */
export function applyPreviewPolicy(h: Headers, cfg: PreviewOriginConfig | null = previewOriginConfig()): void {
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "no-referrer");
  if (cfg) {
    // The browser's own origin isolation does the main work here. frame-ancestors names the lab (X-Frame-Options cannot allow
    // a different origin, so it is not sent). Per-workspace origins drop the CSP sandbox so the app gets real storage; the
    // shared origin keeps it (all students share that origin, so it must stay opaque) and keeps the permissive CORS.
    h.delete("x-frame-options");
    h.set("cdn-cache-control", "no-store"); // Cloudflare caches static extensions by default: never keep a student's dev files at the edge
    if (cfg.mode === "per-workspace") { h.set("content-security-policy", `frame-ancestors ${labFrameAncestors()}`); h.delete("access-control-allow-origin"); return; }
    h.set("content-security-policy", `${PREVIEW_SANDBOX}; frame-ancestors ${labFrameAncestors()}`);
    h.set("access-control-allow-origin", "*");
    h.set("vary", "Origin");
    return;
  }
  h.set("content-security-policy", PREVIEW_CSP);
  h.set("x-frame-options", "SAMEORIGIN");
  // The page has an opaque origin, so reading its own app's responses is a cross-origin read. No credentials are ever
  // involved (cookies are not sent from an opaque origin and the app never sees lab cookies), and the token is the capability.
  h.set("access-control-allow-origin", "*");
  h.set("vary", "Origin");
}

export function preflightResponse(reqHeaders: Headers, cfg: PreviewOriginConfig | null = previewOriginConfig()): Response {
  const h = new Headers();
  applyPreviewPolicy(h, cfg);
  h.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
  h.set("access-control-allow-headers", reqHeaders.get("access-control-request-headers") ?? "*");
  h.set("access-control-max-age", "600");
  return new Response(null, { status: 204, headers: h });
}

export type PreviewRequestHeaders = { origin?: string | null; host?: string | null; secFetchSite?: string | null; secFetchDest?: string | null };

const EMBED_DESTS = new Set(["embed", "object", "fencedframe"]);

/**
 * May this request reach the preview route? The sandboxed page's own requests (fetch, assets, navigation, websockets)
 * are all "cross-site" with Origin "null" or none, so those must pass; a foreign website's requests carry its real
 * Origin and do not. Another site framing the preview is stopped by frame-ancestors (iframe) and here (embed/object).
 */
export function previewRequestAllowed(h: PreviewRequestHeaders, cfg: PreviewOriginConfig | null = previewOriginConfig()): boolean {
  if (cfg) return originOkOnPreviewHost(h.origin, h.host ?? "", cfg); // preview host: the page's own origin or none; the signed token is the credential
  const site = h.secFetchSite?.toLowerCase() ?? "";
  const origin = h.origin ?? "";
  if (origin !== "" && origin !== "null") return originAllowed({ origin, host: h.host, secFetchSite: h.secFetchSite });
  if (site === "cross-site" && EMBED_DESTS.has(h.secFetchDest?.toLowerCase() ?? "")) return false;
  return true;
}

export function previewRequestHeadersOf(req: Request): PreviewRequestHeaders {
  return {
    origin: req.headers.get("origin"),
    host: req.headers.get("host") ?? new URL(req.url).host,
    secFetchSite: req.headers.get("sec-fetch-site"),
    secFetchDest: req.headers.get("sec-fetch-dest"),
  };
}

export const PREVIEW_REFUSED = { error: "cross-site request refused", code: "bad_origin" } as const;

/**
 * The hook also gives apps that expect storage (localStorage, sessionStorage, cookies) an in-memory stand-in when the opaque
 * origin makes the real ones throw, so a todo app runs instead of crashing; nothing is persisted.
 * Lets the lab reload the page inside the (opaque-origin) iframe in place, which keeps the scroll position. The parent
 * cannot call location.reload() on a sandboxed frame, so the page listens for one message from its parent and the lab hands the scroll position back after the reload.
 */
const RELOAD_HEAD_STANDIN = `try{localStorage.length}catch(e){var mk=function(){var d={};return{getItem:function(k){return k in d?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}};try{Object.defineProperty(window,"localStorage",{value:mk(),configurable:true});Object.defineProperty(window,"sessionStorage",{value:mk(),configurable:true})}catch(_){}try{var ck={};Object.defineProperty(document,"cookie",{configurable:true,get:function(){return Object.keys(ck).map(function(k){return k+"="+ck[k]}).join("; ")},set:function(v){var p=String(v).split(";")[0],i=p.indexOf("=");if(i>0)ck[p.slice(0,i).trim()]=p.slice(i+1)}})}catch(_){}}`;
const RELOAD_TAIL = `addEventListener("message",function(e){if(e.source!==parent)return;if(e.data==="rfy:reload"){parent.postMessage({rfy:"scroll",x:scrollX,y:scrollY},"*");location.reload()}else if(e.data&&e.data.rfy==="scrollto")scrollTo(e.data.x,e.data.y)});addEventListener("load",function(){parent.postMessage({rfy:"loaded"},"*")})})()`;
const hookFor = (cfg: PreviewOriginConfig | null = previewOriginConfig()) => `<script>(function(){${cfg?.mode === "per-workspace" ? "" : RELOAD_HEAD_STANDIN}${RELOAD_TAIL}</script>`;
/** The hook goes right after <head>; only this much of the start of a page is ever held back to find the spot. */
export const HEAD_SCAN_BYTES = 64 * 1024;

/** Index just after the first <head>, <html> or doctype in the bytes (ASCII-compatible, so any non-UTF-16 charset works), else 0. */
function injectionPoint(buf: Uint8Array): number {
  const text = new TextDecoder("latin1").decode(buf);
  for (const re of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(text);
    if (m) return m.index + m[0].length;
  }
  return -1;
}

export function injectReloadHook(html: string, cfg: PreviewOriginConfig | null = previewOriginConfig()): string {
  const RELOAD_HOOK = hookFor(cfg);
  const at = injectionPoint(new TextEncoder().encode(html));
  return at < 0 ? RELOAD_HOOK + html : html.slice(0, at) + RELOAD_HOOK + html.slice(at);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Streams the body through, holding back at most HEAD_SCAN_BYTES of its start to place the hook. The page's own bytes are never re-encoded. */
export function injectStream(body: ReadableStream<Uint8Array>, cfg: PreviewOriginConfig | null = previewOriginConfig()): ReadableStream<Uint8Array> {
  const RELOAD_HOOK = hookFor(cfg);
  const reader = body.getReader();
  const hook = new TextEncoder().encode(RELOAD_HOOK);
  const held: Uint8Array[] = [];
  let size = 0;
  let passing = false;
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const { value, done } = await reader.read();
      if (passing) { if (done) ctrl.close(); else ctrl.enqueue(value!); return; }
      if (value) { held.push(value); size += value.length; }
      const buf = concat(held);
      const at = injectionPoint(buf);
      if (at < 0 && !done && size < HEAD_SCAN_BYTES) return; // pull again for more of the start
      passing = true;
      const cut = Math.max(at, 0);
      ctrl.enqueue(concat([buf.slice(0, cut), hook, buf.slice(cut)]));
      if (done) ctrl.close();
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

export type PreviewProxyContext = { token: string; target: URL; labHost: string };

const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
const sameApp = (a: URL, b: URL) => a.origin === b.origin || (a.port === b.port && a.protocol === b.protocol && LOOPBACK_HOST.test(a.hostname) && LOOPBACK_HOST.test(b.hostname));

/**
 * Where may a redirect from the student's app point? Its own pages, mapped back under /preview/<token>/ (the app thinks
 * it lives at /), and other websites. Never the lab itself and never non-web schemes: a 302 to /api/... would end the
 * sandboxed document, and the browser would load the lab URL with the viewer's authority. null = refuse.
 */
export function mapAppLocation(raw: string, ctx: PreviewProxyContext): string | null {
  let u: URL;
  try { u = new URL(raw.trim(), ctx.target); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (sameApp(u, ctx.target)) return `/preview/${ctx.token}${u.pathname}${u.search}${u.hash}`;
  if (originAllowed({ origin: u.origin, host: ctx.labHost })) return null; // the lab (or a trusted origin of it)
  return u.href;
}

/** `Refresh: 5; url=...` navigates the document just like a redirect. */
function mapRefresh(raw: string, ctx: PreviewProxyContext): string | null {
  const m = /^\s*([\d.]+)\s*(?:[;,]\s*(?:url\s*=\s*)?['"]?(.*?)['"]?)?\s*$/i.exec(raw);
  if (!m) return null;
  if (!m[2]) return raw;
  const to = mapAppLocation(m[2], ctx);
  return to === null ? null : `${m[1]}; url=${to}`;
}

const REFUSED_REDIRECT = { error: "the app tried to redirect somewhere it is not allowed to (the lab itself or a non-web address)" } as const;

export async function proxiedResponse(upstream: Response, method: string, ctx?: PreviewProxyContext, cfg: PreviewOriginConfig | null = previewOriginConfig()): Promise<Response> {
  const headers = previewResponseHeaders(upstream.headers, cfg);
  if (ctx) {
    const loc = upstream.headers.get("location");
    if (loc !== null) {
      const to = mapAppLocation(loc, ctx);
      if (to === null) { const h = new Headers({ "content-type": "application/json" }); applyPreviewPolicy(h, cfg); return new Response(JSON.stringify(REFUSED_REDIRECT), { status: 502, headers: h }); }
      headers.set("location", to);
    }
    const refresh = upstream.headers.get("refresh");
    if (refresh !== null) {
      const to = mapRefresh(refresh, ctx);
      if (to === null) headers.delete("refresh"); else headers.set("refresh", to);
    }
  }
  const type = upstream.headers.get("content-type") ?? "";
  const s = upstream.status;
  const htmlBody = upstream.body && method !== "HEAD" && s >= 200 && s !== 204 && s !== 205 && s !== 304 && !(s >= 300 && s < 400);
  if (htmlBody && /^text\/html\b/i.test(type) && !/charset\s*=\s*["']?utf-?16/i.test(type) && !upstream.headers.get("content-encoding")) {
    headers.delete("content-length");
    return new Response(injectStream(upstream.body!, cfg), { status: s, headers });
  }
  return new Response(upstream.body, { status: s, headers });
}
