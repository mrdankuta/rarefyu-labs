import { env } from "$env/dynamic/private";
import { fail, redirect } from "@sveltejs/kit";
import { safeNext } from "$lib/admin-gate";
import { forwardedClientIp, readBoundedFormData, signInMessage, splitSetCookie, stripCredentialParams } from "$lib/sign-in";
import type { Actions, PageServerLoad } from "./$types";

const apiOrigin = () => env.API_ORIGIN || `http://127.0.0.1:${env.API_PORT || "3000"}`;

/** A credential in a URL lands in history, access logs and Referer: refuse it on GET, drop it, never echo it. */
export const load: PageServerLoad = ({ url }) => {
  const clean = stripCredentialParams(url);
  if (clean) redirect(303, clean);
  return {};
};

export const actions: Actions = {
  default: async ({ request, url, locals, getClientAddress }) => {
    const parsed = await readBoundedFormData(request);
    if (!parsed.ok && parsed.reason === "too_large") {
      return fail(413, { message: "Request is too large.", email: "", mode: "in", next: safeNext(url.searchParams.get("next")) });
    }
    const form = parsed.ok ? parsed.form : null;
    const str = (k: string) => (typeof form?.get(k) === "string" ? (form!.get(k) as string) : "");
    const email = str("email").trim();
    const password = str("password");
    const signUp = str("mode") === "up";
    // `next` comes from the form's hidden field (copied from the page URL), same-site relative paths only.
    const next = safeNext(str("next") || url.searchParams.get("next"));
    // Never echo the password; the email is returned so the field stays filled, and `next` (already vetted) so a retry without JS keeps it.
    const bad = (status: number, message: string) => fail(status, { message, email, mode: signUp ? "up" : "in", next });
    if (!email || email.length > 320 || !password || password.length > 1024) return bad(400, "Wrong email or password.");

    let peer = "";
    try { peer = getClientAddress(); } catch { peer = ""; }
    const clientIp = forwardedClientIp(peer, request.headers.get("x-real-client-ip"));

    let res: Response;
    try {
      res = await fetch(`${apiOrigin()}${signUp ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email"}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          // Better-Auth and the API's Origin rule (#59) want the browser's Origin, and the API compares it with Host: pass on both,
          // exactly as Caddy handed them to this server (already vetted by hooks.server.ts). Production: https://<host> and <host>.
          host: request.headers.get("host") ?? url.host,
          origin: request.headers.get("origin") || url.origin,
          // Same as the /admin SSR gate: the API's failed-sign-in limiters (#71/#74) must see the visitor, not this process.
          ...(clientIp ? { "x-real-client-ip": clientIp } : {}),
        },
        body: JSON.stringify(signUp ? { email, password, name: str("name").trim().slice(0, 200) || email.split("@")[0] } : { email, password }),
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      return bad(503, "Could not reach the server.");
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { code?: string };
      return bad(res.status === 429 ? 429 : res.status >= 500 ? 503 : res.status, signInMessage(res.status, body.code));
    }
    // Hand the API's session cookie(s) to the browser verbatim: name, Secure/HttpOnly/SameSite/Path/Max-Age as the API set them.
    locals.setCookies = splitSetCookie(res);
    redirect(303, next);
  },
};
