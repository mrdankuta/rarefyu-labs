/** Pure helpers for the server-side sign-in form action (routes/sign-in/+page.server.ts). */

/** Methods that change state: every one of them is Origin-checked (SvelteKit's own check covers POST/PUT/PATCH/DELETE too). */
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The second-layer Origin rule applies to every state-changing request except /api/* (the API enforces its own rule there). */
export function originCheckApplies(method: string, pathname: string): boolean {
  return UNSAFE.has(method.toUpperCase()) && !pathname.startsWith("/api/");
}

/**
 * Second layer behind SvelteKit's csrf.checkOrigin (which stays ON: this adapter treats the request as https unless told otherwise,
 * and production is https). Same rule as the API's Origin check (apps/api/src/origin.ts) for a browser form POST to this server: a cross-site
 * Sec-Fetch-Site is refused; an Origin must be a bare origin whose host:port equals the Host header (production: Caddy passes
 * Host through, the browser Origin is https://<same host>); both loopback is fine (local dev). No Origin = not a browser form.
 * It cannot see the scheme (an http:// Origin for the same host passes here), which is what the built-in check adds.
 */
export function formOriginAllowed(h: { origin?: string | null; host?: string | null; secFetchSite?: string | null }): boolean {
  if (h.secFetchSite?.trim().toLowerCase() === "cross-site") return false;
  if (h.origin === undefined || h.origin === null || h.origin === "") return true;
  let u: URL;
  try { u = new URL(h.origin); } catch { return false; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin !== h.origin.trim().toLowerCase() || u.hostname.endsWith(".")) return false;
  const host = (h.host ?? "").trim().toLowerCase();
  if (host && u.host.toLowerCase() === host) return true;
  const loop = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
  return loop.test(u.hostname) && loop.test(host.replace(/:\d+$/, ""));
}

/** Query parameters that must never carry credentials: if present on a GET, the request is bounced to the clean URL. */
export const CREDENTIAL_PARAMS = ["password", "newpassword", "currentpassword", "pass", "pwd", "email", "name"];
const CREDENTIAL_PARAM_SET = new Set(CREDENTIAL_PARAMS);

function hasCredentialQueryParam(rawNext: string): boolean {
  try {
    const u = new URL(rawNext, "https://safe.invalid");
    return [...u.searchParams.keys()].some((k) => CREDENTIAL_PARAM_SET.has(k.toLowerCase()));
  } catch {
    return false;
  }
}

/** The sign-in URL with credential params removed (keeps `next` unless it carries credentials), or null when clean. */
export function stripCredentialParams(url: URL): string | null {
  let hit = false;
  const p = new URLSearchParams(url.search);
  for (const k of [...p.keys()]) if (CREDENTIAL_PARAM_SET.has(k.toLowerCase())) { p.delete(k); hit = true; }
  const next = p.get("next");
  if (next && hasCredentialQueryParam(next)) {
    p.delete("next");
    hit = true;
  }
  if (!hit) return null;
  const s = p.toString();
  return url.pathname + (s ? `?${s}` : "");
}

/** Generic, non-enumerating message for an API answer to a sign-in / sign-up attempt. */
export function signInMessage(status: number, code?: string): string {
  if (status === 429) return "Too many attempts. Wait a minute and try again.";
  if (status === 401 || status === 400 || status === 422) return code === "EMAIL_PASSWORD_SIGN_UP_DISABLED" ? "Account sign-up is closed. Ask an administrator for an account." : "Wrong email or password.";
  if (status === 403 && code === "EMAIL_PASSWORD_SIGN_UP_DISABLED") return "Account sign-up is closed. Ask an administrator for an account.";
  return "Could not sign in. Try again in a moment.";
}

/** Splits a combined Set-Cookie header value list into cookies, keeping attributes (Expires contains commas). */
export function splitSetCookie(res: Response): string[] {
  const h = res.headers as Headers & { getSetCookie?: () => string[] };
  return typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
}
