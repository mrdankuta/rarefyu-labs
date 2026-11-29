/** Pure helpers for the workspace detail drawer (#75): response types, how readings are shown, and the drawer's poll rhythm. */
import type { AdminRow } from "./admin-table";

export interface DetailStats { cpuPercent: number | null; memoryUsedBytes: number | null; memoryLimitBytes: number | null; pids: number | null; uptimeSeconds: number | null }
export interface AdminDetail {
  workspace: AdminRow;
  now: string;
  stats: DetailStats | null;
  heartbeat: { lastSeenAt: string; agoSec: number | null };
  preview: { active: boolean; lastSeen: { state: string; agoSec: number } | null };
  checks: { at: string; step: string; lessonId: string; pass: boolean; failures: number }[];
  submissions: { at: string; step: string; lessonId: string; status: string }[];
  agentAudit: { seq: number; tool: string; decision: string; ms: number; summary: string }[];
}

/** "12.4 MB", "1.9 GB". Binary units, one decimal under 10, none above. */
export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 || v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function fmtPercent(p: number | null | undefined): string {
  if (p === null || p === undefined || !Number.isFinite(p) || p < 0) return "—";
  return `${p < 10 ? p.toFixed(1) : Math.round(p)}%`;
}

/** Bar fill 0–100 and a text level (never colour alone). Null when there is nothing to draw. */
export function meter(value: number | null | undefined, max: number | null | undefined): { pct: number; level: "ok" | "high" | "critical" } | null {
  if (value === null || value === undefined || max === null || max === undefined || !Number.isFinite(value) || !Number.isFinite(max) || max <= 0 || value < 0) return null;
  const pct = Math.min(100, Math.round((value / max) * 100));
  return { pct, level: pct >= 90 ? "critical" : pct >= 70 ? "high" : "ok" };
}

/** CPU is a percent of one core and can exceed 100 on a multi-core limit; the bar is scaled to the cores seen so far (at least 1). */
export const cpuMeter = (p: number | null | undefined) => meter(p, Math.max(100, Math.ceil((p ?? 0) / 100) * 100));

export function fmtAgo(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
  const s = Math.max(0, Math.round(sec));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** Drawer poll delay: 5 s while healthy, doubling per consecutive failure up to 60 s (same rhythm as the table). */
export const detailDelay = (failures: number) => (failures <= 0 ? 5000 : Math.min(60_000, 5000 * 2 ** failures));

export const submissionLabel = (status: string) => ({ passed: "passed", failed: "failed", timed_out: "timed out", resource_limit: "hit a resource limit", pending: "not graded yet" } as Record<string, string>)[status] ?? status;

export type FetchOutcome = "ok" | "error" | "stop";
export interface Poller { start(opts?: { paused?: boolean }): void; stop(): void; pause(): void; resume(): void; readonly inFlight: boolean }

/**
 * Generic poll loop for the drawer. One request in flight (a new tick never starts while one is running), backs off after
 * `error`, ends on `stop` (session lost, workspace unknown), pauses while hidden (`pause`/`resume`), and `stop()` aborts
 * the request in flight. `run` receives the AbortSignal and resolves with the outcome; it never needs to throw.
 */
export function createPoller(run: (signal: AbortSignal) => Promise<FetchOutcome>, delay: (failures: number) => number = detailDelay): Poller {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ctrl: AbortController | undefined;
  let failures = 0;
  let running = false;
  let stopped = true;
  let paused = false;
  let gen = 0;

  const schedule = () => {
    clearTimeout(timer);
    if (stopped || paused) return;
    timer = setTimeout(tick, delay(failures));
  };
  async function tick() {
    if (running || stopped || paused) return;
    running = true;
    const mine = ++gen;
    const c = (ctrl = new AbortController());
    let outcome: FetchOutcome = "error";
    try { outcome = await run(c.signal); } catch { outcome = c.signal.aborted ? "stop" : "error"; }
    if (mine !== gen) return; // a newer tick (after pause/resume) owns the state now
    running = false;
    if (c.signal.aborted) return; // stop() or pause() cancelled it: whoever did that owns the next step
    if (outcome === "stop") { stopped = true; return; }
    failures = outcome === "ok" ? 0 : failures + 1;
    schedule();
  }
  return {
    start(opts?: { paused?: boolean }) {
      stopped = false;
      paused = !!opts?.paused;
      failures = 0;
      gen++;
      running = false;
      clearTimeout(timer);
      ctrl?.abort();
      if (!paused) void tick();
    },
    stop() { stopped = true; gen++; running = false; clearTimeout(timer); ctrl?.abort(); },
    pause() { paused = true; gen++; running = false; clearTimeout(timer); ctrl?.abort(); },
    resume() { if (stopped || !paused) return; paused = false; void tick(); },
    get inFlight() { return running; },
  };
}

export type DetailResult =
  | { kind: "ok"; detail: AdminDetail }
  | { kind: "missing" | "signin" | "forbidden" | "aborted" }
  | { kind: "limited"; retryAfterSec: number }
  | { kind: "error"; message: string };

/** GET /api/dash/workspaces/:id with the browser's cookie. Never throws; every outcome is a value the drawer can render. */
export async function fetchDetail(id: string, signal?: AbortSignal, f: typeof fetch = fetch): Promise<DetailResult> {
  try {
    const res = await f(`/api/dash/workspaces/${encodeURIComponent(id)}`, { signal, headers: { accept: "application/json" }, cache: "no-store" });
    if (res.status === 401) return { kind: "signin" };
    if (res.status === 403) return { kind: "forbidden" };
    if (res.status === 404) return { kind: "missing" };
    if (res.status === 429) { const s = Number(res.headers.get("retry-after")); return { kind: "limited", retryAfterSec: Number.isFinite(s) && s > 0 ? Math.min(300, Math.ceil(s)) : 30 }; }
    if (!res.ok) return { kind: "error", message: `The server answered ${res.status}` };
    return { kind: "ok", detail: (await res.json()) as AdminDetail };
  } catch (e) {
    if ((e as Error).name === "AbortError" || signal?.aborted) return { kind: "aborted" };
    return { kind: "error", message: (e as Error).message || "network error" };
  }
}
