/**
 * A small, generic polling loop for dashboard panels (admin host overview and workspace table share it).
 * One request in flight at a time; no overlap, no pile-up. It stops while the tab is hidden, backs off on errors and on a
 * 429 (honouring Retry-After), aborts in-flight work on stop()/hide/preemptive pollNow(), and halts for good on an auth outcome.
 */
export type PollOutcome =
  | { kind: "ok" }
  | { kind: "auth"; status?: 401 | 403 } // 401/403: stop polling; the caller redirects (401) or shows forbidden (403)
  | { kind: "rate"; retryAfterSec?: number } // 429
  | { kind: "error"; detail?: string }; // network failure, 5xx, unreadable body

export const POLL_BASE_MS = 5_000;
export const POLL_MAX_BACKOFF_MS = 60_000;
export const POLL_MAX_RETRY_AFTER_MS = 300_000;

/** Delay before the next poll, or null to stop. `failures` = consecutive non-ok results INCLUDING this one. */
export function nextDelayMs(outcome: PollOutcome, failures: number, baseMs = POLL_BASE_MS): number | null {
  switch (outcome.kind) {
    case "ok": return baseMs;
    case "auth": return null;
    case "rate": {
      const ra = Number(outcome.retryAfterSec);
      const asked = Number.isFinite(ra) && ra > 0 ? ra * 1000 : baseMs * 2;
      return Math.min(POLL_MAX_RETRY_AFTER_MS, Math.max(baseMs, asked));
    }
    case "error": return Math.min(POLL_MAX_BACKOFF_MS, baseMs * 2 ** Math.max(0, failures - 1));
  }
}

/** Map a fetch Response status (+ Retry-After header) to an outcome. */
export function outcomeFromStatus(status: number, retryAfterHeader?: string | null): PollOutcome {
  if (status >= 200 && status < 300) return { kind: "ok" };
  if (status === 401 || status === 403) return { kind: "auth", status };
  if (status === 429) {
    const n = Math.ceil(Number(retryAfterHeader));
    return { kind: "rate", retryAfterSec: Number.isFinite(n) && n > 0 ? n : undefined };
  }
  return { kind: "error" };
}

export interface PollerOptions {
  /** Do one poll. Must honour `signal`. A throw is an "error" outcome (an abort is ignored). */
  run: (signal: AbortSignal) => Promise<PollOutcome>;
  onOutcome?: (o: PollOutcome, failures: number) => void;
  baseMs?: number;
  /** Extra wait after the FIRST ok result only: offsets this poller from a sibling on the same page (so two do not burst on one tick). */
  phaseMs?: number;
  /** Seams for tests. */
  isHidden?: () => boolean;
  doc?: Pick<Document, "addEventListener" | "removeEventListener">;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export function startPoller(opts: PollerOptions): { stop: () => void; pollNow: () => void } {
  const baseMs = opts.baseMs ?? POLL_BASE_MS;
  const isHidden = opts.isHidden ?? (() => typeof document !== "undefined" && (document.hidden || document.visibilityState === "hidden"));
  const doc = opts.doc ?? (typeof document !== "undefined" ? document : undefined);
  const setT = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let timer: unknown = null;
  let ctrl: AbortController | null = null;
  let failures = 0;
  let stopped = false;
  let running = false;
  let seq = 0;
  let phase = opts.phaseMs ?? 0;

  const schedule = (ms: number) => {
    if (stopped || isHidden()) return;
    if (timer !== null) clearT(timer);
    timer = setT(() => { timer = null; void tick(); }, ms);
  };

  async function tick() {
    if (stopped || running) return;
    if (isHidden()) return; // resumed by the visibility listener; nothing runs in a background tab
    running = true;
    const mine = ++seq;
    const c = (ctrl = new AbortController());
    const signal = c.signal;
    let outcome: PollOutcome;
    try { outcome = await opts.run(signal); } catch { outcome = { kind: "error" }; }
    if (mine !== seq) return;
    running = false;
    if (stopped || signal.aborted || isHidden()) return;
    failures = outcome.kind === "ok" ? 0 : failures + 1;
    opts.onOutcome?.(outcome, failures);
    const d = nextDelayMs(outcome, failures, baseMs);
    if (d === null) { stopped = true; cleanup(); return; }
    schedule(outcome.kind === "ok" ? d + phase : d);
    if (outcome.kind === "ok") phase = 0;
  }

  const onVis = () => {
    if (stopped) return;
    if (isHidden()) {
      if (timer !== null) { clearT(timer); timer = null; }
      phase = opts.phaseMs ?? 0; // re-arm stagger across tab switches so sibling pollers do not align on resume
      if (running) { seq++; ctrl?.abort(); running = false; }
      return;
    }
    if (timer === null && !running) void tick(); // back in view: refresh now, do not wait out the interval
  };
  const cleanup = () => doc?.removeEventListener("visibilitychange", onVis);
  doc?.addEventListener("visibilitychange", onVis);
  void tick();

  return {
    pollNow: () => {
      if (stopped) return;
      if (timer !== null) { clearT(timer); timer = null; }
      if (running) { seq++; ctrl?.abort(); running = false; }
      void tick();
    },
    stop: () => { stopped = true; seq++; running = false; if (timer !== null) clearT(timer); timer = null; ctrl?.abort(); cleanup(); },
  };
}
