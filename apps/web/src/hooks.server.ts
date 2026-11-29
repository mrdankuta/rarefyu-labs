import type { Handle } from "@sveltejs/kit";
import { dev } from "$app/environment";
import { adminCsp, isAdminPath } from "$lib/admin-csp";

/** The admin page and sign-in carry per-user state: never cacheable by browsers, Cloudflare or any shared cache. */
const NO_STORE = /^\/(admin|sign-in)(\/|$)/;

export const handle: Handle = async ({ event, resolve }) => {
  let res = await resolve(event);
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
