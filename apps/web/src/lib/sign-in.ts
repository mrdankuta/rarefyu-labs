/** Pure helpers for the server-side sign-in form action (routes/sign-in/+page.server.ts). */
import { isIP } from "node:net";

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
  if (!host) return false;
  if (u.host.toLowerCase() === host) return true;
  const loop = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
  if (!loop.test(u.hostname)) return false;
  try {
    const hu = new URL(`${u.protocol}//${host}`);
    return loop.test(hu.hostname) && u.port === hu.port;
  } catch {
    return false;
  }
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

/** True when the TCP peer address is loopback (127.0.0.0/8, ::1, or ::ffff:127.0.0.0/8). */
export function isLoopbackAddress(addr: string): boolean {
  const a = addr.trim().replace(/%.*$/, "").toLowerCase();
  if (!a) return false;
  const kind = isIP(a);
  if (kind === 4) return a.startsWith("127.");
  if (kind !== 6) return false;
  if (a === "::1" || a === "0:0:0:0:0:0:0:1") return true;
  if (a.startsWith("::ffff:")) {
    const mapped = a.slice(7);
    return isIP(mapped) === 4 && mapped.startsWith("127.");
  }
  return false;
}

/**
 * Only trust Caddy's X-Real-Client-IP when the TCP peer reaching this server is loopback (Caddy).
 * For non-loopback peers, ignore client-supplied forwarding headers and forward the peer IP instead.
 * Fails closed (null) when the peer cannot be determined.
 */
export function forwardedClientIp(peer: string | null | undefined, header: string | null | undefined): string | null {
  const p = (peer ?? "").trim();
  if (!p) return null;
  if (isLoopbackAddress(p)) return header?.trim() || null;
  return p;
}

export type BoundedFormResult = { ok: true; form: FormData } | { ok: false; reason: "too_large" | "bad_body" };

/** Reads form data with a strict byte cap so an oversized POST returns 413 instead of buffering arbitrarily. */
export async function readBoundedFormData(request: Request, maxBytes = 16_384): Promise<BoundedFormResult> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, reason: "too_large" };
  if (!request.body) return { ok: false, reason: "bad_body" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: "too_large" };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, reason: "bad_body" };
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const form = await new Response(buf, { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
    return { ok: true, form };
  } catch {
    return { ok: false, reason: "bad_body" };
  }
}
