import { readFileSync } from "node:fs";
import { getAllPlaygroundIds, getLimits, getPlayground } from "./playgrounds";
import { getAttempts } from "./checks";

/**
 * Minimal Prometheus observability (issue #11).
 * Counters + gauges the bench actually produces: session provision outcomes,
 * boot latency (create → first heartbeat), check pass rates, kill-switch
 * drills. A Grafana dashboard + alert rules land with the production OTEL
 * pipe; the metric NAMES here are the contract dashboards will use.
 */

/** Newest-last cap for the boot-time series: a long-lived API must not grow a list per session forever. */
export const BOOT_SAMPLES_MAX = 200;
export function pushBounded(a: number[], v: number, max = BOOT_SAMPLES_MAX) {
  a.push(v);
  if (a.length > max) a.splice(0, a.length - max);
}
/** Nearest-rank percentile (p in 0..100) of ANY array; null when there are no samples or p is not finite. */
export function percentileOf(values: readonly number[], p: number): number | null {
  if (!values.length || !Number.isFinite(p)) return null;
  const s = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.min(100, Math.max(0, p)) / 100) * s.length);
  return s[Math.max(0, rank - 1)];
}

export const bootMs: number[] = []; // create → first heartbeat per session (bounded, BOOT_SAMPLES_MAX)
/** create request → workspace ready (driver create + credentials done), bounded. Feeds the admin overview (#73). */
export const readyMs: number[] = [];
/** Counters and the series reset when the API process restarts: the admin overview says so. */
export const startedAt = Date.now();
const createdAt = new Map<string, number>();
let provisionsOk = 0;
let provisionsErr = 0;
let kills = 0;

export function clearMetrics() {
  bootMs.length = 0;
  readyMs.length = 0;
  createdAt.clear();
  provisionsOk = 0;
  provisionsErr = 0;
  kills = 0;
}

const MAX_PENDING_BOOT_TIMINGS = 1000;
export function noteProvisionStart(id: string) {
  if (createdAt.size >= MAX_PENDING_BOOT_TIMINGS && !createdAt.has(id)) {
    const oldest = createdAt.keys().next().value;
    if (oldest !== undefined) createdAt.delete(oldest);
  }
  createdAt.set(id, Date.now());
}

/** `elapsedMs`: create request → ready, when the caller measured it. */
export function noteProvisionOk(elapsedMs?: number) {
  provisionsOk++;
  if (elapsedMs !== undefined && Number.isFinite(elapsedMs) && elapsedMs >= 0) pushBounded(readyMs, elapsedMs);
}

export const provisionCounts = () => ({ ok: provisionsOk, failed: provisionsErr });

export const pendingBootTimings = () => createdAt.size;

/** A create that will never heartbeat (failed, or torn down mid-build): its pending boot timing must not sit in the map forever. */
export const dropBootTiming = (id: string) => { createdAt.delete(id); };

export function noteProvisionErr() {
  provisionsErr++;
}

export function noteHeartbeat(id: string) {
  const t0 = createdAt.get(id);
  if (t0 === undefined) return;
  createdAt.delete(id);
  pushBounded(bootMs, Date.now() - t0);
}

export function noteKill(n: number) {
  kills += n;
}

function hostStats(): { load1: number; memAvailable: number; memTotal: number } {
  try {
    const load1 = Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]) || 0;
    const mem = readFileSync("/proc/meminfo", "utf8");
    const kb = (k: string) => Number(new RegExp(`${k}:\\s+(\\d+)`).exec(mem)?.[1] ?? 0) * 1024;
    return { load1, memAvailable: kb("MemAvailable"), memTotal: kb("MemTotal") };
  } catch {
    return { load1: 0, memAvailable: 0, memTotal: 0 }; // non-Linux dev machines
  }
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

export function renderMetrics(): string {
  const ids = getAllPlaygroundIds();
  let live = 0;
  for (const id of ids) {
    const r = getPlayground(id);
    if (r && (r.status === "active" || r.status === "creating")) live++;
  }
  let checks = 0;
  let passes = 0;
  for (const id of ids) {
    for (const a of getAttempts(id)) {
      checks++;
      if (a.pass) passes++;
    }
  }
  const states: Record<string, number> = { creating: 0, active: 0, sleeping: 0, destroyed: 0 };
  for (const id of ids) {
    const r = getPlayground(id);
    if (r) states[r.status] = (states[r.status] ?? 0) + 1;
  }
  const lim = getLimits();
  const host = hostStats();
  const boots = [...bootMs].sort((a, b) => a - b);
  const lines = [
    `# HELP labs_provisions_total Playground provisions by outcome.`,
    `# TYPE labs_provisions_total counter`,
    `labs_provisions_total{outcome="ok"} ${provisionsOk}`,
    `labs_provisions_total{outcome="error"} ${provisionsErr}`,
    `# HELP labs_sessions_live Live (active/creating) playground sessions.`,
    `# TYPE labs_sessions_live gauge`,
    `labs_sessions_live ${live}`,
    `# HELP labs_boot_ms Session boot latency (create→first heartbeat).`,
    `# TYPE labs_boot_ms summary`,
    `labs_boot_ms{quantile="0.5"} ${percentile(boots, 50)}`,
    `labs_boot_ms{quantile="0.95"} ${percentile(boots, 95)}`,
    `# HELP labs_checks_total In-session check executions and passes.`,
    `# TYPE labs_checks_total counter`,
    `labs_checks_total{outcome="pass"} ${passes}`,
    `labs_checks_total{outcome="fail"} ${checks - passes}`,
    `# HELP labs_workspaces Workspaces by lifecycle state.`,
    `# TYPE labs_workspaces gauge`,
    ...Object.entries(states).map(([k, v]) => `labs_workspaces{state="${k}"} ${v}`),
    `# HELP labs_workspace_limit Configured concurrency limits.`,
    `# TYPE labs_workspace_limit gauge`,
    `labs_workspace_limit{kind="global"} ${lim.global}`,
    `labs_workspace_limit{kind="per_ip"} ${lim.perIp}`,
    `labs_workspace_limit{kind="per_owner"} ${lim.perOwner}`,
    `# HELP labs_host_load1 Host 1-minute load average.`,
    `# TYPE labs_host_load1 gauge`,
    `labs_host_load1 ${host.load1}`,
    `# HELP labs_host_mem_available_bytes Host memory available.`,
    `# TYPE labs_host_mem_available_bytes gauge`,
    `labs_host_mem_available_bytes ${host.memAvailable}`,
    `# HELP labs_host_mem_total_bytes Host memory total.`,
    `# TYPE labs_host_mem_total_bytes gauge`,
    `labs_host_mem_total_bytes ${host.memTotal}`,
    `# HELP labs_kills_total Sessions destroyed via kill switch.`,
    `# TYPE labs_kills_total counter`,
    `labs_kills_total ${kills}`,
  ];
  return lines.join("\n") + "\n";
}
