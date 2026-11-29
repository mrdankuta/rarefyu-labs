import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";
import { and, eq } from "drizzle-orm";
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
const pool = new Pool({ connectionString: process.env.POSTGRES_URL });
const db = drizzle(pool, { schema });

const extraOrigins = () =>
  (process.env.PUBLIC_ORIGINS ?? "").split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);

export const auth = betterAuth({
  database: drizzleAdapter(db, { provider: "pg" }),
  emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128 },
  user: { additionalFields: { role: { type: "string", required: false, defaultValue: "user", input: false } } },
  // The API's own Origin check (apps/api/src/origin.ts, spec #59) already refuses cross-site state-changing requests;
  // trust the request's own origin here so a Host that differs from BETTER_AUTH_URL (local ports, previews) still works.
  trustedOrigins: (request) => [...extraOrigins(), ...(request ? [new URL(request.url).origin] : [])],
  plugins: [organization()],
});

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

export { LEARNER_POLICY, INSTRUCTOR_POLICY, checkQuota, requireGuidedAuth } from "./quotas";
export type { QuotaPolicy, QuotaUsage, QuotaDecision } from "./quotas";
