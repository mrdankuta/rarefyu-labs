import type { SessionIdentity } from "@rarefyu/auth";

/**
 * Admin identity (spec #70/#71). ONE place decides who may use the dashboard and the instructor (teach) routes.
 *
 * A caller is an admin when, for a verified sign-in session:
 *   - their user role is "admin" (assigned by an operator in SQL; sign-up cannot set it), OR
 *   - their email is on the ADMIN_EMAILS allowlist AND the account's email is verified.
 * The allowlist is the bootstrap and break-glass path: it needs no role to exist yet. It requires a VERIFIED email
 * because anyone can register any address; without the check, whoever signs up first with an allowlisted address
 * would be admin. Nothing in this stack sends verification mail, so `emailVerified` becomes true only when the
 * operator sets it (vps-deploy-notes.md): an account the operator has vouched for.
 *
 * The legacy ADMIN_TOKEN is never consulted here: the dashboard is people with personal accounts only.
 * The token stays on the script-facing routes (admin.ts), where it is audited as the distinct actor "token".
 */
export type Identity = SessionIdentity;

/** Audit actor used for script callers that present the legacy bearer token. */
export const ACTOR_TOKEN = "token";

/** ADMIN_EMAILS: comma list. Lower-cased, trimmed; only plain `local@domain` entries count (no wildcards, no bare domains). */
export function adminEmails(env: string | undefined = process.env.ADMIN_EMAILS): string[] {
  return (env ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[^\s@*]+@[^\s@*]+$/.test(s));
}

export type AdminVia = "role" | "allowlist";

/** Why this identity is an admin, or null. Exact, case-insensitive email match; verified emails only. */
export function adminVia(u: Identity): AdminVia | null {
  if (u.role === "admin") return "role";
  if (u.emailVerified && u.email && adminEmails().includes(u.email.toLowerCase())) return "allowlist";
  return null;
}
export const isAdminIdentity = (u: Identity) => adminVia(u) !== null;

type HeaderGet = (name: string) => string | undefined;

/**
 * The signed-in caller, or null. Under NODE_ENV=test only, headers stand in for a session (x-test-user, x-test-email,
 * x-test-verified, x-test-role, x-test-owner) so tests need no database; that branch cannot exist in production.
 */
export async function identityOf(headers: Headers): Promise<Identity | null> {
  if (process.env.NODE_ENV === "test") {
    const id = headers.get("x-test-user");
    if (id) {
      return {
        id,
        email: (headers.get("x-test-email") ?? "").toLowerCase(),
        emailVerified: headers.get("x-test-verified") === "1",
        role: headers.get("x-test-role") === "admin" ? "admin" : "user",
        isOwner: headers.get("x-test-owner") === "1",
      };
    }
  }
  if (!process.env.POSTGRES_URL) return null;
  try {
    const { sessionIdentity } = await import("@rarefyu/auth");
    return await sessionIdentity(headers);
  } catch {
    return null;
  }
}

export const headersFrom = (get: HeaderGet) => {
  const h = new Headers();
  for (const n of ["cookie", "authorization", "x-test-user", "x-test-email", "x-test-verified", "x-test-role", "x-test-owner"]) {
    const v = get(n);
    if (v) h.set(n, v);
  }
  return h;
};

export type Refusal = { status: 401 | 403; body: { error: string; code: string } };
const SIGN_IN = { error: "sign in to continue", code: "sign_in_required" };
const NOT_ADMIN = { error: "this page is for administrators", code: "admin_required" };
const NOT_INSTRUCTOR = { error: "this is for instructors", code: "instructor_required" };

/** Dashboard guard: 401 without a session, 403 for a non-admin, else the admin. The bearer token is not looked at. */
export async function requireAdminSession(headers: Headers): Promise<{ ok: true; user: Identity; via: AdminVia; actor: string } | ({ ok: false } & Refusal)> {
  const user = await identityOf(headers);
  if (!user) return { ok: false, status: 401, body: SIGN_IN };
  const via = adminVia(user);
  if (!via) return { ok: false, status: 403, body: NOT_ADMIN };
  return { ok: true, user, via, actor: `user:${user.id}` };
}

/** Teach-console guard: an org owner (instructor) or an admin. */
export async function requireInstructorSession(headers: Headers): Promise<{ ok: true; user: Identity; actor: string } | ({ ok: false } & Refusal)> {
  const user = await identityOf(headers);
  if (!user) return { ok: false, status: 401, body: SIGN_IN };
  if (!user.isOwner && !isAdminIdentity(user)) return { ok: false, status: 403, body: NOT_INSTRUCTOR };
  return { ok: true, user, actor: user.id };
}

/** Paths the dashboard owns: session-only, never the legacy token (also decides the Origin-check exemption, origin.ts). */
export const DASHBOARD_API_PREFIX = "/api/dash/";

/**
 * Test seams (E2E_TEST_HOOKS=1: set a user's role/verification, crash an agent) exist only on a local, plain-HTTP run.
 * Compose never passes the variable; this is the second lock: NODE_ENV=production or a public https BETTER_AUTH_URL
 * (production sets it, vps-deploy-notes.md) turns them off even if the variable leaks into the environment.
 */
export function testHooksEnabled(env: Record<string, string | undefined> = process.env): boolean {
  if (env.E2E_TEST_HOOKS !== "1") return false;
  if (env.NODE_ENV === "production") return false;
  if (/^https:/i.test((env.BETTER_AUTH_URL ?? "").trim())) return false;
  return true;
}
