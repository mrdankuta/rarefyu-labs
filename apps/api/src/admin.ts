import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Operator (admin) token policy. Admin routes exist only when ADMIN_TOKEN is a real secret:
 * unset, shorter than ADMIN_TOKEN_MIN_LENGTH, or still the placeholder from .env.example means the routes are DISABLED
 * (503 `admin_disabled`), never open. Tokens are compared by SHA-256 digest with timingSafeEqual.
 */
export const ADMIN_TOKEN_MIN_LENGTH = 24;
/** The example value shipped in .env.example. Anything starting with it is a placeholder someone forgot to replace. */
export const ADMIN_TOKEN_PLACEHOLDER = "replace-with";

/** Why the configured token cannot be used, or null when it is acceptable. Never includes the token. */
export function adminTokenProblem(token: string | undefined = process.env.ADMIN_TOKEN): string | null {
  if (!token) return "ADMIN_TOKEN is not set";
  if (token.length < ADMIN_TOKEN_MIN_LENGTH) return `ADMIN_TOKEN is shorter than ${ADMIN_TOKEN_MIN_LENGTH} characters`;
  if (token.trim().toLowerCase().startsWith(ADMIN_TOKEN_PLACEHOLDER)) return "ADMIN_TOKEN is still the placeholder from .env.example";
  return null;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Constant-time string equality: both sides are hashed to 32 bytes first, so length is not leaked either. */
export function tokensEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/** null when the caller presented the admin token; otherwise the refusal to send. */
export function adminDenied(header: (name: string) => string | undefined): { status: 401 | 503; body: { error: string; code: string } } | null {
  if (adminTokenProblem()) {
    return { status: 503, body: { error: "admin routes are disabled: set a strong ADMIN_TOKEN (see .env.example)", code: "admin_disabled" } };
  }
  const m = /^Bearer (.+)$/.exec(header("authorization") ?? "");
  if (!m || !tokensEqual(m[1]!, process.env.ADMIN_TOKEN!)) return { status: 401, body: { error: "operator token required", code: "operator_token_required" } };
  return null;
}

/** One startup line. Says what is wrong, never prints the token. */
export function adminStartupWarning(): string | null {
  const p = adminTokenProblem();
  return p ? `WARNING: admin routes are DISABLED (${p}). Kill switch, pause, reconcile and seat management will answer 503 until a strong ADMIN_TOKEN is set.` : null;
}

/**
 * Startup line when sign-in cannot work safely: a database is configured but BETTER_AUTH_SECRET is missing, short or the
 * .env.example placeholder (same rule as packages/auth/src/auth.ts, which refuses to build the auth server then; the API
 * stays up for class codes and answers 503 on /api/auth/*). Never prints the secret.
 */
export function authStartupWarning(env: Record<string, string | undefined> = process.env): string | null {
  if (!env.POSTGRES_URL) return null;
  const s = env.BETTER_AUTH_SECRET;
  const why = !s ? "BETTER_AUTH_SECRET is not set" : s.length < 32 ? "BETTER_AUTH_SECRET is shorter than 32 characters" : s.trim().toLowerCase().startsWith("replace-with") ? "BETTER_AUTH_SECRET is still the placeholder from .env.example" : null;
  return why ? `WARNING: sign-in is DISABLED (${why}). /api/auth/* answers 503 and /admin is unavailable until a strong secret is set. Class codes are unaffected.` : null;
}
