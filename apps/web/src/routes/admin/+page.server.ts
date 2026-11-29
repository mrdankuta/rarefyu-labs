import { env } from "$env/dynamic/private";
import { error, redirect } from "@sveltejs/kit";
import { gateOutcome } from "$lib/admin-gate";
import { forwardedClientIp } from "$lib/sign-in";
import type { PageServerLoad } from "./$types";

/**
 * The admin gate, server-side: nothing in this page (or its data) is built for a visitor the API has not confirmed as an
 * admin. The browser's cookie is forwarded to the API's session-only dashboard route (/api/dash/me). The legacy admin
 * token is never involved here.
 */
const apiOrigin = () => env.API_ORIGIN || `http://127.0.0.1:${env.API_PORT || "3000"}`;

export const load: PageServerLoad = async ({ request, url, getClientAddress }) => {
  let status = 0;
  let body: unknown = null;
  let retryAfter: string | null = null;
  let peer = "";
  try { peer = getClientAddress(); } catch { peer = ""; }
  const clientIp = forwardedClientIp(peer, request.headers.get("x-real-client-ip"));
  try {
    const res = await fetch(`${apiOrigin()}/api/dash/me`, {
      // Caddy sets X-Real-Client-IP (the real visitor, #64) on the request to this server. Passing it on lets the API's
      // admin rate limits (#74) see the visitor, not this process's loopback address (one shared bucket for everyone).
      // Only trusted when the peer reaching this server is loopback (Caddy).
      headers: {
        cookie: request.headers.get("cookie") ?? "",
        accept: "application/json",
        ...(clientIp ? { "x-real-client-ip": clientIp } : {}),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    status = res.status;
    retryAfter = res.headers.get("retry-after");
    body = status === 200 ? await res.json().catch(() => null) : null;
  } catch {
    status = 0;
  }
  const out = gateOutcome(status, body, url.pathname, retryAfter);
  if (out.kind === "redirect") redirect(303, out.to);
  if (out.kind === "forbidden") error(403, "This page is for administrators.");
  if (out.kind === "rate_limited") error(429, `Too many requests. Wait ${out.retryAfterSec} second${out.retryAfterSec === 1 ? "" : "s"} and reload.`);
  if (out.kind === "unavailable") error(503, "The admin page is unavailable right now. Try again in a moment.");
  return { me: out.me };
};
