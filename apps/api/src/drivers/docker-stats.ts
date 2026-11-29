import type { ContainerStats } from "./types";

/**
 * Turn the Docker engine's `GET /containers/{id}/stats?stream=false` JSON and `GET /containers/{id}/json` State into
 * the small ContainerStats the admin drawer shows (#75). Pure and defensive: the engine, cgroup v1 vs v2, and gVisor
 * (runsc) all report different subsets, so every input may be missing, zero, or the wrong type. A figure that cannot be
 * derived is simply absent from the result; the caller never sees NaN/Infinity/negatives.
 */
type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * CPU percent of ONE core (so 100 = one full core, up to limit*100; the same convention as `docker stats`):
 * (container cpu delta / host cpu delta) * online cpus * 100. Without a previous sample (one-shot, first read) or with
 * a zero delta there is nothing honest to report: undefined, never 0 that merely looks real.
 */
export function cpuPercent(raw: unknown): number | undefined {
  const stats = obj(raw);
  const cpu = obj(stats.cpu_stats), pre = obj(stats.precpu_stats);
  const total = num(obj(cpu.cpu_usage).total_usage), preTotal = num(obj(pre.cpu_usage).total_usage);
  const sys = num(cpu.system_cpu_usage), preSys = num(pre.system_cpu_usage);
  if (total === undefined || preTotal === undefined) return undefined;
  const cpuDelta = total - preTotal;
  if (cpuDelta < 0) return undefined;
  if (sys === undefined || preSys === undefined) return undefined; // cgroup v2 / gVisor sometimes omit the host counter
  const sysDelta = sys - preSys;
  if (!(sysDelta > 0)) return undefined;
  const online = num(cpu.online_cpus) || (Array.isArray(obj(cpu.cpu_usage).percpu_usage) ? (obj(cpu.cpu_usage).percpu_usage as unknown[]).length : 0) || 1;
  const pct = (cpuDelta / sysDelta) * online * 100;
  return Number.isFinite(pct) ? Math.round(pct * 100) / 100 : undefined;
}

/**
 * Memory in use the way `docker stats` reports it: usage minus reclaimable page cache. cgroup v1 names the cache
 * `total_inactive_file` (older engines: `cache`), cgroup v2 `inactive_file`. Floors at 0 when cache exceeds usage.
 */
export function memoryUsed(raw: unknown): { used?: number; limit?: number } {
  const m = obj(obj(raw).memory_stats);
  const usage = num(m.usage);
  const s = obj(m.stats);
  const cache = num(s.total_inactive_file) ?? num(s.inactive_file) ?? num(s.cache) ?? 0;
  const limit = num(m.limit);
  return { used: usage === undefined ? undefined : Math.max(0, usage - cache), limit: limit && limit > 0 ? limit : undefined };
}

export function uptimeSeconds(state: unknown, now: number): number | undefined {
  const s = obj(state);
  if (s.Running !== true) return undefined;
  const t = Date.parse(String(s.StartedAt ?? ""));
  if (!Number.isFinite(t) || t <= 0 || String(s.StartedAt).startsWith("0001")) return undefined;
  return Math.max(0, Math.round((now - t) / 1000));
}

/** Everything derivable; undefined when not even memory or cpu came through (the engine gave us nothing usable). */
export function computeStats(raw: unknown, state: unknown, now = Date.now()): ContainerStats | undefined {
  const st = obj(raw);
  const { used, limit } = memoryUsed(st);
  const pids = num(obj(st.pids_stats).current);
  const cpu = cpuPercent(st);
  const up = uptimeSeconds(state, now);
  if (cpu === undefined && used === undefined && pids === undefined && up === undefined) return undefined;
  return { cpuPercent: cpu, memoryUsedBytes: used, memoryLimitBytes: limit, pids, uptimeSeconds: up };
}
