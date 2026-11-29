/** The API answers a rate-limited request with 429 {code:"rate_limited", retryAfterSec} (+ Retry-After). */
export function isRateLimited(status: number, body: unknown): boolean {
  return status === 429 && (body as { code?: string } | null)?.code === "rate_limited";
}

/** Friendly wording for a rate-limited response; never throws on an odd body. */
export function rateLimitMessage(body: unknown, retryAfterHeader?: string | null): string {
  const raw = (body as { retryAfterSec?: unknown } | null)?.retryAfterSec ?? retryAfterHeader;
  const n = Math.max(1, Math.ceil(Number(raw))) || 30;
  return `Slow down a little — please try again in ${n} second${n === 1 ? "" : "s"}.`;
}
