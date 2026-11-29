/** Pure decisions for the admin page's server-side gate (routes/admin/+page.server.ts) and the sign-in redirect. */

/** A post-sign-in destination is honoured only when it is a same-site absolute path: no scheme, host, `//`, backslash or control chars. */
export function safeNext(next: string | null | undefined, fallback = "/admin"): string {
  if (!next || !next.startsWith("/")) return fallback;
  if (next.startsWith("//") || next.includes("\\") || /[\u0000-\u001f\u007f]/.test(next)) return fallback;
  let decoded = next;
  try { decoded = decodeURIComponent(next); } catch { return fallback; }
  if (decoded.startsWith("//") || decoded.includes("\\")) return fallback;
  return next;
}

export const signInUrl = (returnTo: string) => `/sign-in?next=${encodeURIComponent(returnTo)}`;

export interface AdminMe { id: string; email: string; role: string; via: string }
export type GateOutcome =
  | { kind: "allow"; me: AdminMe }
  | { kind: "redirect"; to: string }
  | { kind: "forbidden" }
  | { kind: "rate_limited"; retryAfterSec: number }
  | { kind: "unavailable" };

/** Maps the API's answer to /api/dash/me onto what the page does. Fails closed: only a well-formed 200 lets anyone in. */
export function gateOutcome(status: number, body: unknown, pathname: string, retryAfter?: string | null): GateOutcome {
  // The API is rate limiting this visitor (#74): say so and when to retry, instead of a bare "unavailable". Never an allow.
  if (status === 429) {
    const n = Math.ceil(Number(retryAfter));
    return { kind: "rate_limited", retryAfterSec: Number.isFinite(n) && n >= 1 ? Math.min(n, 3600) : 30 };
  }
  if (status === 401) return { kind: "redirect", to: signInUrl(pathname) };
  if (status === 403) return { kind: "forbidden" };
  if (status === 200) {
    const b = body as Partial<AdminMe> | null;
    if (b && typeof b.id === "string" && typeof b.email === "string" && typeof b.role === "string" && typeof b.via === "string") {
      return { kind: "allow", me: { id: b.id, email: b.email, role: b.role, via: b.via } };
    }
  }
  return { kind: "unavailable" };
}
