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

/** Message (and resumable workspace id) for a refused creation: 429 (rate limit / caps) or 503 (paused, disk low, capacity). */
export function creationRefusal(status: number, body: unknown, retryAfterHeader: string | null): { message: string; existingId: string | null } {
  const b = (body && typeof body === "object" ? body : {}) as { code?: string; error?: string; retryAfterSec?: number; existingId?: string };
  if (status === 429) {
    if (b.code === "quota_ip") return { message: "Too many workspaces are running from your network. Close one and try again.", existingId: null };
    if (b.code === "quota_owner") return { message: "You already have a live workspace.", existingId: b.existingId ?? null };
    // rate_limited, or a 429 we don't know (an unreadable body from a proxy): same advice, never a wrong claim.
    return { message: rateLimitMessage(b, retryAfterHeader), existingId: null };
  }
  if (b.code === "paused") return { message: "New workspaces are paused right now. Please check back soon.", existingId: null };
  const wait = b.retryAfterSec ?? 30;
  if (b.code === "disk_low") return { message: `The lab's disk is nearly full. Please try again in about ${wait} seconds.`, existingId: null };
  return { message: `Sorry, ${b.error ?? "we're at capacity right now"}. Please try again in about ${wait} seconds.`, existingId: null };
}
