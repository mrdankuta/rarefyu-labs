/** Pure formatting and thresholds for the admin host overview bar (components/HostOverview.svelte). */

export interface Overview {
  generatedAt: string;
  workspaces: { creating: number; active: number; sleeping: number; running: number; cap: number; headroom: number; headroomPct: number };
  creation: { paused: boolean; diskLow: boolean };
  host: { load: [number, number, number]; cpus: number; memAvailableBytes: number | null; memTotalBytes: number | null; freeDiskBytes: number | null; totalDiskBytes: number | null };
  snapshots: { bytes: number; files: number; truncated: boolean };
  provisioning: { ok: number; failed: number; bootP50Ms: number | null; bootP95Ms: number | null; bootSamples: number; since: string };
  seats: { total: number; inUse: number; active: number; expired: number; revoked: number } | null;
}

/** Narrow an unknown JSON body to an Overview, or null (a proxy's HTML or a half-written body never reaches the UI). */
export function parseOverview(b: unknown): Overview | null {
  const o = b as Partial<Overview> | null;
  if (!o || typeof o !== "object") return null;
  if (!o.workspaces || !o.creation || !o.host || !o.snapshots || !o.provisioning) return null;
  if (typeof o.workspaces.cap !== "number" || !Array.isArray(o.host.load)) return null;
  return o as Overview;
}

const MB = 1024 * 1024, GB = 1024 * MB;
export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n < 0) return "–";
  if (n >= GB) return `${(n / GB).toFixed(n >= 10 * GB ? 0 : 1)} GB`;
  if (n >= MB) return `${Math.round(n / MB)} MB`;
  return n === 0 ? "0 MB" : "<1 MB";
}
export function formatSeconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "–";
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}
export const formatPct = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(n) ? "–" : `${Math.round(n)}%`);
export const formatLoad = (n: number) => (Number.isFinite(n) ? n.toFixed(2) : "–");

export type Level = "ok" | "warn" | "crit" | "unknown";
export const LEVEL_WORD: Record<Level, string> = { ok: "OK", warn: "High", crit: "Critical", unknown: "" };

/** Headroom under the global cap: few free slots left is the danger. */
export function headroomLevel(headroomPct: number, cap: number): Level {
  if (!(cap > 0)) return "unknown";
  if (headroomPct <= 10) return "crit";
  if (headroomPct <= 25) return "warn";
  return "ok";
}
/** Load average against cpu count: >= 1 per cpu is saturated, >= 1.5 is queueing. Unknown cpus (0) gives no verdict. */
export function loadLevel(load1: number, cpus: number): Level {
  if (!(cpus > 0)) return "unknown";
  const per = load1 / cpus;
  return per >= 1.5 ? "crit" : per >= 1 ? "warn" : "ok";
}
export function memLevel(available: number | null, total: number | null): Level {
  if (available === null || total === null || !(total > 0)) return "unknown";
  const pct = (available / total) * 100;
  return pct < 10 ? "crit" : pct < 20 ? "warn" : "ok";
}
/** Boot time: slow starts mean the host is struggling. */
export function bootLevel(p95Ms: number | null): Level {
  if (p95Ms === null) return "unknown";
  return p95Ms >= 30_000 ? "crit" : p95Ms >= 10_000 ? "warn" : "ok";
}
export function failureLevel(ok: number, failed: number): Level {
  const n = ok + failed;
  if (n === 0 || failed === 0) return n === 0 ? "unknown" : "ok";
  return failed / n >= 0.2 ? "crit" : "warn";
}

/** "Updated 12:01:05", or null before the first success. */
export const updatedLabel = (iso: string | null) => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : `Updated ${d.toLocaleTimeString([], { hour12: false })}`;
};

/** "Last updated 14 s ago" / "Last updated 2 min ago" while a poll is failing, or null on missing/invalid ISO. */
export function staleAgoLabel(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const sec = Math.max(0, Math.floor((now - t) / 1000));
  if (sec < 60) return `Last updated ${sec} s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `Last updated ${min} min ago`;
  return `Last updated ${Math.floor(min / 60)} h ago`;
}
