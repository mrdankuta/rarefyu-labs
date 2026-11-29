import { originAllowed } from "./origin";

/**
 * Preview isolation stopgap (spec #56, ticket #60; the durable fix is a separate preview origin, ticket #66).
 *
 * A student's app is served from the lab's own origin. Without protection its JavaScript would run with the lab's
 * authority. So every /preview/ response carries a CSP `sandbox` WITHOUT allow-same-origin: the page gets an opaque
 * origin ("null"), which cannot send the lab's cookies (SameSite=Lax is not sent cross-site), cannot read the lab's
 * storage, and cannot read lab API responses (no CORS allowance). The token in the URL is the only credential the
 * preview route accepts; the lab session is never needed for, or forwarded to, a preview.
 */

export const PREVIEW_CSP = "sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'self'";

/** Headers that carry the lab's authority and must never be forwarded to the student's app. */
const LAB_REQUEST_HEADERS = ["cookie", "authorization", "proxy-authorization", "x-session-key"];

/** Response headers from the student's app that are dropped (cookies, site-data wipes, and anything that fights our policy). */
const DROPPED_RESPONSE_HEADERS = [
  "set-cookie", "set-cookie2", "clear-site-data", "service-worker-allowed",
  "content-security-policy", "content-security-policy-report-only", "x-frame-options", "permissions-policy",
  "access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-headers",
  "access-control-allow-methods", "access-control-expose-headers", "access-control-max-age", "cross-origin-resource-policy",
];

export function sanitizeRequestHeaders(src: Headers): Headers {
  const h = new Headers(src);
  for (const k of LAB_REQUEST_HEADERS) h.delete(k);
  h.set("accept-encoding", "identity"); // so the reload hook can be added to html without re-encoding
  return h;
}

/** Remove everything dangerous the app set, then apply the lab's policy. Works on a fresh Headers copy. */
export function previewResponseHeaders(src: Headers): Headers {
  const h = new Headers(src);
  for (const k of DROPPED_RESPONSE_HEADERS) h.delete(k);
  applyPreviewPolicy(h);
  return h;
}

/** The lab's own policy headers, applied to app responses and to the proxy's own errors alike. */
export function applyPreviewPolicy(h: Headers): void {
  h.set("content-security-policy", PREVIEW_CSP);
  h.set("x-frame-options", "SAMEORIGIN");
  h.set("x-content-type-options", "nosniff");
  h.set("referrer-policy", "no-referrer");
  // The page has an opaque origin, so reading its own app's responses is a cross-origin read. No credentials are ever
  // involved (cookies are not sent from an opaque origin and the app never sees lab cookies), and the token is the capability.
  h.set("access-control-allow-origin", "*");
  h.set("vary", "Origin");
}

export function preflightResponse(reqHeaders: Headers): Response {
  const h = new Headers();
  applyPreviewPolicy(h);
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
export function previewRequestAllowed(h: PreviewRequestHeaders): boolean {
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
 * Lets the lab reload the page inside the (opaque-origin) iframe in place, which keeps the scroll position. The parent
 * cannot call location.reload() on a sandboxed frame, so the page listens for one message from its parent and the lab hands the scroll position back after the reload.
 */
const RELOAD_HOOK = `<script>(function(){addEventListener("message",function(e){if(e.source!==parent)return;if(e.data==="rfy:reload"){parent.postMessage({rfy:"scroll",x:scrollX,y:scrollY},"*");location.reload()}else if(e.data&&e.data.rfy==="scrollto")scrollTo(e.data.x,e.data.y)});addEventListener("load",function(){parent.postMessage({rfy:"loaded"},"*")})})()</script>`;
export const MAX_INJECT_BYTES = 5 * 1024 * 1024;

export function injectReloadHook(html: string): string {
  for (const re of [/<head(\s[^>]*)?>/i, /<html(\s[^>]*)?>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html);
    if (m) return html.slice(0, m.index + m[0].length) + RELOAD_HOOK + html.slice(m.index + m[0].length);
  }
  return RELOAD_HOOK + html;
}

export async function proxiedResponse(upstream: Response, method: string): Promise<Response> {
  const headers = previewResponseHeaders(upstream.headers);
  const type = upstream.headers.get("content-type") ?? "";
  const len = Number(upstream.headers.get("content-length") ?? 0);
  if (method !== "HEAD" && upstream.status === 200 && /^text\/html\b/i.test(type) && len <= MAX_INJECT_BYTES && !upstream.headers.get("content-encoding")) {
    const body = injectReloadHook(await upstream.text());
    headers.delete("content-length");
    return new Response(body, { status: 200, headers });
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}
