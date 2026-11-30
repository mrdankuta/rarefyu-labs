/**
 * Small in-memory token-bucket rate limiter (spec #64). No dependencies, memory-bounded.
 *
 * A bucket holds up to `burst` tokens and refills at `perMin / 60` tokens per second; every request spends one.
 * An empty bucket answers "wait N seconds" (the 429 Retry-After). State is per API process and lost on restart,
 * which is fine: these limits slow abuse, they are not a ledger. Buckets sit in an LRU Map capped at `maxBuckets`;
 * past the cap the least recently used buckets are dropped (an evicted key just starts with a full bucket).
 */
export interface RateCfg { burst: number; perMin: number }
export type RateResult = { ok: true } | { ok: false; retryAfterSec: number };

export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly maxBuckets = 20_000) {}
  get size() { return this.buckets.size; }
  clear() { this.buckets.clear(); }

  private fill(key: string, cfg: RateCfg, now: number) {
    const b = this.buckets.get(key) ?? { tokens: cfg.burst, at: now };
    const perMs = cfg.perMin / 60_000;
    b.tokens = Math.min(cfg.burst, b.tokens + Math.max(0, now - b.at) * perMs);
    b.at = now;
    return b;
  }
  private result(b: { tokens: number }, cfg: RateCfg): RateResult {
    if (b.tokens >= 1) return { ok: true };
    const perSec = cfg.perMin / 60;
    return { ok: false, retryAfterSec: perSec > 0 ? Math.max(1, Math.ceil((1 - b.tokens) / perSec)) : 3600 };
  }

  /** Spend one token. */
  take(key: string, cfg: RateCfg, now = Date.now()): RateResult {
    const b = this.fill(key, cfg, now);
    const r = this.result(b, cfg);
    if (r.ok) b.tokens -= 1;
    this.buckets.delete(key); // re-insert: Map order = recency
    this.buckets.set(key, b);
    while (this.buckets.size > this.maxBuckets) this.buckets.delete(this.buckets.keys().next().value as string);
    return r;
  }
  /** Give back one token (a reservation that turned out not to be needed). No-op for an evicted key. */
  refund(key: string, cfg: RateCfg) {
    const b = this.buckets.get(key);
    if (b) b.tokens = Math.min(cfg.burst, b.tokens + 1);
  }
  /** Would a token be available? Spends nothing. */
  peek(key: string, cfg: RateCfg, now = Date.now()): RateResult {
    return this.result(this.fill(key, cfg, now), cfg);
  }
}

const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
/** RATE_<NAME>_BURST and RATE_<NAME>_PER_MIN, read at call time so ops (and tests) can tune via env. */
export function rateConfig(name: string, burst: number, perMin: number): RateCfg {
  return { burst: num(process.env[`RATE_${name}_BURST`], burst), perMin: num(process.env[`RATE_${name}_PER_MIN`], perMin) };
}

/**
 * Defaults, sized for ONE school NAT: 60 students share a single public IP and all claim a seat in the same minute.
 *  CREATE_IP      240 burst, 120/min  ~4 POSTs per student (typo, right code, a double click, one retry) in the first seconds; 2/min sustained per student.
 *  CREATE_SESSION   6 burst,  6/min   one browser/user/seat cannot hammer create (it needs 1).
 *  CLAIM_IP       300 burst, 200/min  ceiling on class-code attempts per IP (5 tries each for 60 students).
 *  CLAIM_CODE      15 burst,  15/min  per (IP, code): a student retrying their own code; also caps one-code hammering.
 *  CLAIM_MISS     120 burst,  30/min  wrong codes per IP: 60 students x 2 typos fit; a guesser is then held to 30/min.
 *  ADMIN_FAIL      20 burst,  10/min  wrong admin tokens per IP (the token is 24+ random chars; this is noise control).
 *  AUTH_FAIL      10 burst,   6/min   failed sign-ins per IP (people, not scripts); AUTH_SIGNUP 10 burst, 3/min sign-ups per IP.
 *  AUTH_FAIL_ACCOUNT 20 burst, 12/min failed sign-ins per ACCOUNT (email), from any IP: caps distributed guessing at one admin.
 *  DASH_IP        600 burst, 600/min  authenticated /api/dash/* calls per real IP (several admins, several tabs each, on one office NAT).
 *  DASH_ACCOUNT   300 burst, 300/min  per admin ACCOUNT. A dashboard polling ~4 endpoints every 5 s is ~48/min per open tab (6 tabs = 288/min), a page load ~10:
 *                                     a person clicking around never gets near it; a runaway script (or a stolen session) does.
 *  DASH_SEAT_WRITE 20 burst, 20/min  seat writes that carry or rotate model keys (create, re-key, revoke, expiry) per admin ACCOUNT: a
 *                                     class is set up in a handful of calls; a runaway script or stolen session is held to 20/min. Reads are not charged.
 *  DASH_FAIL       20 burst,  10/min  refused (401/403) /api/dash/* calls per IP: a stranger probing the admin API is held to 10/min.
 *  ADMIN_OK       300 burst, 300/min  correct-token /api/admin/* calls per IP; ADMIN_ACTOR 600 burst, 600/min for the actor "token" overall.
 *  AUTH_REQ       300 burst, 300/min  every /api/auth/* call per IP (sessions, sign-in, sign-up), a ceiling for one NAT; the sharper
 *                                     limits are the failure buckets above.
 *  GRADE_IP       300 burst, 300/min (a NAT: 60 students x ~5 step checks); GRADE_WS 3 burst, 6/min per workspace (grading is off; this is the hook).
 */
export const RATES = {
  createIp: () => rateConfig("CREATE_IP", 240, 120),
  createSession: () => rateConfig("CREATE_SESSION", 6, 6),
  claimIp: () => rateConfig("CLAIM_IP", 300, 200),
  claimCode: () => rateConfig("CLAIM_CODE", 15, 15),
  claimMiss: () => rateConfig("CLAIM_MISS", 120, 30),
  adminFail: () => rateConfig("ADMIN_FAIL", 20, 10),
  authFail: () => rateConfig("AUTH_FAIL", 10, 6),
  authFailAccount: () => rateConfig("AUTH_FAIL_ACCOUNT", 20, 12),
  dashIp: () => rateConfig("DASH_IP", 600, 600),
  dashAccount: () => rateConfig("DASH_ACCOUNT", 300, 300),
  dashFail: () => rateConfig("DASH_FAIL", 20, 10),
  dashSeatWrite: () => rateConfig("DASH_SEAT_WRITE", 20, 20),
  adminOk: () => rateConfig("ADMIN_OK", 300, 300),
  adminActor: () => rateConfig("ADMIN_ACTOR", 600, 600),
  authReq: () => rateConfig("AUTH_REQ", 300, 300),
  authSignup: () => rateConfig("AUTH_SIGNUP", 10, 3),
  gradeIp: () => rateConfig("GRADE_IP", 300, 300),
  gradeWs: () => rateConfig("GRADE_WS", 3, 6),
};

export const limiter = new RateLimiter();
export function resetRateLimits() { limiter.clear(); }

export const RATE_LIMITED = "rate_limited";
export function rateLimitedBody(retryAfterSec: number, scope: string) {
  return { error: `Too many requests — slow down and try again in ${retryAfterSec} second${retryAfterSec === 1 ? "" : "s"}.`, code: RATE_LIMITED, scope, retryAfterSec };
}

/** First failing bucket wins; returns null when every bucket had a token. */
export function takeAll(checks: [key: string, cfg: RateCfg, scope: string][]): { retryAfterSec: number; scope: string } | null {
  for (const [key, cfg, scope] of checks) {
    const r = limiter.take(key, cfg);
    if (!r.ok) return { retryAfterSec: r.retryAfterSec, scope };
  }
  return null;
}
