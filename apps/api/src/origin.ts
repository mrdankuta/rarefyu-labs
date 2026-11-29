import { adminTokenProblem, tokensEqual } from "./admin";
import { DASHBOARD_API_PREFIX } from "./admin-guard";

/**
 * Cross-site request protection (CSRF and cross-site websocket hijacking).
 *
 * The lab authenticates browsers with a SameSite=Lax cookie, so a state-changing request or websocket upgrade made by
 * another website must be refused. Rule, for POST/PUT/PATCH/DELETE and every websocket upgrade:
 *   - `Sec-Fetch-Site: cross-site`                                   -> refuse
 *   - an `Origin` header (including the literal "null")              -> must be allowed, else refuse
 *   - neither header (curl, server-to-server, Playwright requests)   -> allowed (not a browser cross-site request)
 * An Origin is allowed when it is listed in PUBLIC_ORIGINS, or its host:port equals the request's Host header
 * (same-origin, as behind Caddy), or both it and the Host are loopback (local dev: vite on :5173 -> API on :3000).
 * A valid admin bearer token exempts a request on script routes (never on /api/dash/*): browsers never attach it by themselves.
 */
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/i;

/**
 * Strict origin parse: only a bare http(s) `scheme://host[:port]` (what a browser sends) is an origin. Userinfo, paths,
 * queries, other schemes, trailing dots and anything that does not round-trip through URL unchanged are rejected.
 */
function parts(origin: string): { origin: string; host: string; hostname: string } | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.origin !== origin.trim().toLowerCase() || u.hostname.endsWith(".")) return null;
    return { origin: u.origin, host: u.host.toLowerCase(), hostname: u.hostname.toLowerCase() };
  } catch {
    return null;
  }
}

/** PUBLIC_ORIGINS: comma list of bare origins. Wildcards, paths and junk entries are dropped (they trust nothing). */
export function publicOrigins(env: string | undefined = process.env.PUBLIC_ORIGINS): string[] {
  return (env ?? "")
    .split(",")
    .map((s) => parts(s.trim().replace(/\/+$/, "")))
    .filter((o): o is NonNullable<typeof o> => !!o)
    .map((o) => o.origin);
}

export type OriginHeaders = { origin?: string | null; host?: string | null; secFetchSite?: string | null; authorization?: string | null; path?: string };

/** True when the request may proceed as far as Origin/CSRF protection is concerned. */
export function originAllowed(h: OriginHeaders): boolean {
  const m = /^Bearer (.+)$/.exec(h.authorization ?? "");
  // The token exempts script routes only. Dashboard routes (session cookie) get no exemption: a browser request there must
  // pass the Origin rule even if it also happens to carry the token.
  if (m && !h.path?.startsWith(DASHBOARD_API_PREFIX) && !adminTokenProblem() && tokensEqual(m[1]!, process.env.ADMIN_TOKEN!)) return true;
  if (h.secFetchSite?.toLowerCase() === "cross-site") return false;
  const origin = h.origin;
  if (origin === undefined || origin === null || origin === "") return true;
  const o = parts(origin);
  if (!o) return false; // "null" and anything unparseable or not a bare origin
  if (publicOrigins().includes(o.origin)) return true;
  const host = (h.host ?? "").toLowerCase();
  if (host && o.host === host) return true;
  const hostName = host.replace(/:\d+$/, "");
  return LOOPBACK.test(o.hostname) && LOOPBACK.test(hostName);
}

export const isStateChanging = (method: string) => UNSAFE.has(method.toUpperCase());

export const BAD_ORIGIN = { error: "cross-site request refused", code: "bad_origin" } as const;

export function requestOriginAllowed(req: Request): boolean {
  return originAllowed({
    origin: req.headers.get("origin"),
    host: req.headers.get("host") ?? new URL(req.url).host,
    secFetchSite: req.headers.get("sec-fetch-site"),
    authorization: req.headers.get("authorization"),
    path: new URL(req.url).pathname,
  });
}
