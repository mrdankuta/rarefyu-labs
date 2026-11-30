import { setCookie } from "hono/cookie";
import type { Context } from "hono";
import { previewOriginConfig } from "./preview-origin";

/**
 * The lab's session cookie (the anonymous / seat identity).
 *
 * With previews on their own origin (spec #56, ticket #66) the preview host is a sibling of the lab host, usually under the same
 * registrable domain. A page the student controls on that host can run `document.cookie = "rfy_sid=<its own session id>; Domain=<parent>"`
 * (the proxy only sees Set-Cookie headers, never document.cookie), and the lab host then receives that cookie too, possibly first
 * (longer Path first), so a victim could be locked out or moved onto the attacker's session. A `__Host-` cookie cannot carry a Domain
 * attribute, so no other host can set or shadow it. In that mode, over https, the lab therefore uses `__Host-rfy_sid` and a plain `rfy_sid` is
 * not an identity at all. Default mode (no separate preview origin) keeps the plain name, byte for byte as before.
 */
export const SID_COOKIE = "rfy_sid";
export const HOST_SID_COOKIE = "__Host-rfy_sid";

/** `forwardedProto` is the request's X-Forwarded-Proto (set by Caddy; `__Host-` needs Secure, which only exists over https). */
export const sidCookieName = (forwardedProto: string | null | undefined): string =>
  previewOriginConfig() && forwardedProto?.toLowerCase() === "https" ? HOST_SID_COOKIE : SID_COOKIE;

export function sidFromCookie(cookieHeader: string | null | undefined, forwardedProto: string | null | undefined): string {
  const name = sidCookieName(forwardedProto);
  return new RegExp(`(?:^|;\\s*)${name}=([\\w-]+)`).exec(cookieHeader ?? "")?.[1] ?? "";
}

export const sidFromHeaders = (h: Headers): string => sidFromCookie(h.get("cookie"), h.get("x-forwarded-proto"));

/** Cookie lifetime: 24 h by default; `SID_COOKIE_MAX_AGE_SEC` raises it for multi-day programs (whole seconds, 1 s to 60 days, same cap as a class code). */
export function sidCookieMaxAgeSec(): number {
  const n = Number(process.env.SID_COOKIE_MAX_AGE_SEC);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 60 * 86_400) : 86_400;
}

export function issueSidCookie(c: Context, sid: string): void {
  const secure = c.req.header("x-forwarded-proto") === "https";
  setCookie(c, sidCookieName(c.req.header("x-forwarded-proto")), sid, { httpOnly: true, sameSite: "Lax", path: "/", maxAge: sidCookieMaxAgeSec(), secure });
}
