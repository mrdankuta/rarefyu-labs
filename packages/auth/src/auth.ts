import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";
import { and, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

/**
 * Better-Auth server. Organizations model cohorts: owner = instructor, member = learner.
 * Email + password sign-in only (students normally never sign in: they use class codes). The tables come from
 * ../migrations (src/migrate.ts), not from better-auth.
 * Requires POSTGRES_URL and BETTER_AUTH_SECRET; BETTER_AUTH_URL must be the public origin in production
 * (it decides the Secure cookie flag). See .env.example.
 *
 * `user.role` ("user" | "admin") is a plain additional field with input:false: sign-up and update-user can never set
 * it, only an operator in SQL. `emailVerified` is likewise not client-settable, and nothing here sends verification
 * mail, so it stays false until an operator flips it (the admin guard only honours the email allowlist for verified
 * accounts: apps/api/src/admin-guard.ts).
 */
/** Why BETTER_AUTH_SECRET cannot be used (missing, short, or still the .env.example placeholder), or null. Never includes the secret. */
export function authSecretProblem(secret: string | undefined): string | null {
  if (!secret) return "BETTER_AUTH_SECRET is not set";
  if (secret.length < 32) return "BETTER_AUTH_SECRET is shorter than 32 characters";
  if (secret.trim().toLowerCase().startsWith("replace-with")) return "BETTER_AUTH_SECRET is still the placeholder from .env.example";
  return null;
}
const secretProblem = authSecretProblem(process.env.BETTER_AUTH_SECRET);

/** Sign-up is closed unless the operator opens it (ENABLE_SIGNUP=1): see docs/labs-platform/vps-deploy-notes.md. */
export const signupOpen = () => process.env.ENABLE_SIGNUP === "1";

/** ADMIN_EMAILS entries, lower-cased (same rule as the API's admin guard: plain local@domain only). */
const adminEmails = () =>
  (process.env.ADMIN_EMAILS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^[^\s@*]+@[^\s@*]+$/.test(s));

/** Only admins make cohorts (organizations): an owner is an instructor and may act on every workspace, so it is never self-service. */
export const mayCreateOrganization = (u: { role?: unknown; email?: unknown; emailVerified?: unknown }) =>
  u.role === "admin" || (u.emailVerified === true && adminEmails().includes(String(u.email ?? "").toLowerCase()));

const pool = new Pool({ connectionString: process.env.POSTGRES_URL });
const db = drizzle(pool, { schema });

const extraOrigins = () =>
  (process.env.PUBLIC_ORIGINS ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);

const build = () => betterAuth({
  secret: process.env.BETTER_AUTH_SECRET,
  database: drizzleAdapter(db, { provider: "pg" }),
  emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128, disableSignUp: !signupOpen() },
  user: { additionalFields: { role: { type: "string", required: false, defaultValue: "user", input: false } } },
  // The API's own Origin check (apps/api/src/origin.ts, spec #59) already refuses cross-site state-changing requests;
  // trust the request's own origin here so a Host that differs from BETTER_AUTH_URL (local ports, previews) still works.
  trustedOrigins: (request) => [...extraOrigins(), ...(request ? [new URL(request.url).origin] : [])],
  plugins: [organization({ allowUserToCreateOrganization: async (user) => mayCreateOrganization(user) })],
});

/**
 * With a missing/short/placeholder secret the auth server is never built: touching `auth` throws a clear error (the API
 * answers 503 on /api/auth/* and logs it) while this module stays importable, because the quota helpers below live here too.
 */
export const auth: ReturnType<typeof build> = secretProblem
  ? (new Proxy({}, { get: () => { throw new Error(`sign-in is disabled: ${secretProblem}`); } }) as ReturnType<typeof build>)
  : build();

export type Auth = typeof auth;

export interface SessionIdentity {
  id: string;
  email: string;
  emailVerified: boolean;
  role: string;
  /** true when the user owns at least one organization (cohort): the instructor rule for the teach console. */
  isOwner: boolean;
}

/** Who is calling? A verified session (cookie, or a bearer header better-auth recognises), or null. Never throws. */
export async function sessionIdentity(headers: Headers): Promise<SessionIdentity | null> {
  try {
    const s = await auth.api.getSession({ headers });
    const u = s?.user as (typeof s extends { user: infer U } | null | undefined ? U : never) & { role?: string };
    if (!u?.id) return null;
    const owner = await db
      .select({ id: schema.member.id })
      .from(schema.member)
      .where(and(eq(schema.member.userId, u.id), eq(schema.member.role, "owner")))
      .limit(1);
    return { id: u.id, email: String(u.email ?? "").toLowerCase(), emailVerified: u.emailVerified === true, role: u.role === "admin" ? "admin" : "user", isOwner: owner.length > 0 };
  } catch {
    return null;
  }
}

/** Emails (lower-cased) for these user ids, in one query. Unknown ids are absent. Never throws: the admin table degrades to no email. */
export async function userEmailsById(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  try {
    const rows = await db.select({ id: schema.user.id, email: schema.user.email }).from(schema.user).where(inArray(schema.user.id, ids));
    for (const r of rows) out.set(r.id, String(r.email).toLowerCase());
  } catch { /* leave empty */ }
  return out;
}

export { LEARNER_POLICY, INSTRUCTOR_POLICY, checkQuota, requireGuidedAuth } from "./quotas";
export type { QuotaPolicy, QuotaUsage, QuotaDecision } from "./quotas";
