/** Pure decisions for the admin page's server-side gate (routes/admin/+page.server.ts) and the sign-in redirect. */

const CTRL = /[\u0000-\u001f\u007f]/;
const NEXT_CREDENTIAL_KEYS = new Set(["password", "newpassword", "currentpassword", "pass", "pwd"]);

/** A post-sign-in destination is honoured only when it is a bounded, same-site absolute path with no scheme, host, `//`, backslash, control chars (even encoded), or credential params. */
export function safeNext(next: string | null | undefined, fallback = "/admin"): string {
  if (!next || next.length > 2048 || !next.startsWith("/")) return fallback;
  if (next.startsWith("//") || next.includes("\\") || CTRL.test(next)) return fallback;
  let decoded = next;
  try { decoded = decodeURIComponent(next); } catch { return fallback; }
  if (decoded.startsWith("//") || decoded.includes("\\") || CTRL.test(decoded)) return fallback;
  try {
    const uRaw = new URL(next, "https://safe.invalid");
    const uDec = new URL(decoded, "https://safe.invalid");
    if (uRaw.origin !== "https://safe.invalid" || uDec.origin !== "https://safe.invalid") return fallback;
    for (const k of [...uRaw.searchParams.keys(), ...uDec.searchParams.keys()]) {
      if (NEXT_CREDENTIAL_KEYS.has(k.toLowerCase())) return fallback;
    }
  } catch {
    return fallback;
  }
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
