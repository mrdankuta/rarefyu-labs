import { env } from "$env/dynamic/private";
import { error, redirect } from "@sveltejs/kit";
import { gateOutcome } from "$lib/admin-gate";
import type { PageServerLoad } from "./$types";

/**
 * The admin gate, server-side: nothing in this page (or its data) is built for a visitor the API has not confirmed as an
 * admin. The browser's cookie is forwarded to the API's session-only dashboard route (/api/dash/me). The legacy admin
 * token is never involved here.
 */
const apiOrigin = () => env.API_ORIGIN || `http://127.0.0.1:${env.API_PORT || "3000"}`;

export const load: PageServerLoad = async ({ request, url }) => {
  let status = 0;
  let body: unknown = null;
  let retryAfter: string | null = null;
  try {
    const res = await fetch(`${apiOrigin()}/api/dash/me`, {
      // Caddy sets X-Real-Client-IP (the real visitor, #64) on the request to this server. Passing it on lets the API's
      // admin rate limits (#74) see the visitor, not this process's loopback address (one shared bucket for everyone).
      // The API honours it only from a loopback peer, i.e. from here or Caddy.
      headers: {
        cookie: request.headers.get("cookie") ?? "",
        accept: "application/json",
        ...(request.headers.get("x-real-client-ip") ? { "x-real-client-ip": request.headers.get("x-real-client-ip")! } : {}),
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
