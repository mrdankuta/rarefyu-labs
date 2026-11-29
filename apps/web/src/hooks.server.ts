import type { Handle } from "@sveltejs/kit";
import { dev } from "$app/environment";
import { adminCsp, isAdminPath } from "$lib/admin-csp";
import { formOriginAllowed } from "$lib/sign-in";

/** The admin page and sign-in carry per-user state: never cacheable by browsers, Cloudflare or any shared cache. */
const NO_STORE = /^\/(admin|sign-in)(\/|$)/;

export const handle: Handle = async ({ event, resolve }) => {
  // SvelteKit's csrf.checkOrigin is off (svelte.config.js): behind Caddy it sees http:// while the browser Origin is https://.
  // Same rule as the API (same host:port, or loopback in dev) for every form-style POST instead.
  if (event.request.method === "POST" && !event.url.pathname.startsWith("/api/") && !formOriginAllowed({
    origin: event.request.headers.get("origin"), host: event.request.headers.get("host"), secFetchSite: event.request.headers.get("sec-fetch-site"),
  })) return new Response("Cross-site request refused", { status: 403, headers: { "Cache-Control": "no-store" } });
  let res = await resolve(event);
  if (event.locals.setCookies?.length) {
    res = new Response(res.body, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) });
    for (const c of event.locals.setCookies) res.headers.append("set-cookie", c);
  }
  const path = event.url.pathname;
  if (NO_STORE.test(path)) res.headers.set("Cache-Control", "no-store");
  // Strict CSP on the admin document only (the lab pages need frames, workers and websockets that policy would break).
  if (isAdminPath(path) && (res.headers.get("content-type") ?? "").includes("text/html")) {
    const html = await res.text();
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    headers.set("Content-Security-Policy", adminCsp(html, dev));
    res = new Response(html, { status: res.status, statusText: res.statusText, headers });
  }
  return res;
};
