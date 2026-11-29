import { readFileSync } from "node:fs";
import { lstat, opendir } from "node:fs/promises";
import { availableParallelism, loadavg } from "node:os";
import { hostDisk } from "./disk-quota";
import { percentileOf, provisionCounts, readyMs, startedAt } from "./metrics";
import { getAllPlaygroundIds, getLimits, getPlayground, isCreationPaused } from "./playgrounds";
import { listSeats, seatStatus } from "./seats";

/**
 * GET /api/dash/overview (spec #73): the admin top bar. COUNTS AND NUMBERS ONLY. No seat code, key, owner key, email or
 * workspace id is ever put in this object (tests plant canaries to prove it). Polled every few seconds by every open
 * admin tab on a 1 vCPU box, so everything here is in-memory, a procfs read, or cached with a TTL:
 *   - snapshot dir size: one readdir + stat pass, cached 30 s, bounded to SNAPSHOT_SCAN_MAX files;
 *   - seat listing (a Convex network call in production): cached 10 s, concurrent callers share one request;
 *   - no docker calls anywhere.
 * Provisioning counters and boot-time percentiles live in memory and reset when the API restarts.
 */
export const SNAPSHOT_TTL_MS = 30_000;
export const SEATS_TTL_MS = 10_000;
export const SNAPSHOT_SCAN_MAX = 5000;
export const SEATS_FAIL_TTL_MS = 5_000;

export interface Overview {
  generatedAt: string;
  workspaces: { creating: number; active: number; sleeping: number; running: number; cap: number; headroom: number; headroomPct: number };
  creation: { paused: boolean; diskLow: boolean };
  host: { load: [number, number, number]; cpus: number; memAvailableBytes: number | null; memTotalBytes: number | null; freeDiskBytes: number | null; totalDiskBytes: number | null };
  snapshots: { bytes: number; files: number; truncated: boolean };
  provisioning: { ok: number; failed: number; bootP50Ms: number | null; bootP95Ms: number | null; bootSamples: number; since: string };
  /** null when the seat store is unreachable right now (the bar says "unavailable", not zero). */
  seats: { total: number; inUse: number; active: number; expired: number; revoked: number } | null;
}

// --- host (procfs; zeros for unknown load, null for unknown memory) ---
const finiteOrZero = (n: number) => (Number.isFinite(n) ? n : 0);

export function readHost(
  read: (p: string) => string = (p) => readFileSync(p, "utf8"),
  getLoadavg: () => number[] = loadavg,
): Pick<Overview["host"], "load" | "cpus" | "memAvailableBytes" | "memTotalBytes"> {
  let load: [number, number, number] = [0, 0, 0];
  try {
    const l = getLoadavg();
    load = [finiteOrZero(l[0] ?? 0), finiteOrZero(l[1] ?? 0), finiteOrZero(l[2] ?? 0)];
    if (!load[0] && !load[1] && !load[2]) {
      const p = read("/proc/loadavg").split(/\s+/).map(Number);
      load = [finiteOrZero(p[0] ?? 0), finiteOrZero(p[1] ?? 0), finiteOrZero(p[2] ?? 0)];
    }
  } catch { /* unknown */ }
  let memAvailableBytes: number | null = null, memTotalBytes: number | null = null;
  try {
    const mem = read("/proc/meminfo");
    // MemAvailable (what a new process can really get, caches included), never MemFree. Missing => unknown (null), not 0.
    const kb = (k: string) => {
      const m = new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(mem);
      return m ? Number(m[1]) * 1024 : null;
    };
    memAvailableBytes = kb("MemAvailable");
    memTotalBytes = kb("MemTotal");
  } catch { /* non-Linux dev machine or a restricted container: unknown (null), not an error */ }
  let cpus = 0; // 0 = unknown
  try { cpus = availableParallelism(); } catch { /* unknown */ }
  return { load, cpus, memAvailableBytes, memTotalBytes };
}

// --- snapshot disk usage (cached) ---
let snap: { at: number; v: Overview["snapshots"] } | null = null;
let snapInflight: Promise<Overview["snapshots"]> | null = null;
export const snapshotDir = () => process.env.SNAPSHOT_DIR ?? "/tmp/labs-snapshots";

/**
 * One flat pass over the snapshot dir (snapshots are `<id>.tar.gz` files, never nested). Async, so the event loop keeps
 * serving requests; streamed with opendir, so a huge directory never becomes a huge array; capped at SNAPSHOT_SCAN_MAX
 * entries; lstat, so a symlink (to a big file elsewhere, or back to the directory) is never followed or counted; and
 * only regular files count, so sub-directories are ignored rather than descended into.
 */
async function scanSnapshots(): Promise<Overview["snapshots"]> {
  const dir = snapshotDir();
  let bytes = 0, files = 0, entries = 0, truncated = false;
  try {
    const d = await opendir(dir);
    try {
      for await (const e of d) {
        if (entries >= SNAPSHOT_SCAN_MAX) { truncated = true; break; }
        entries++; // bound total dirents inspected too, so a flood of symlinks/subdirs cannot stall the pass
        if (e.isSymbolicLink() || e.isDirectory() || !e.isFile()) continue; // dirent type from readdir: no extra syscall, and symlinks/subdirs are skipped
        try {
          const s = await lstat(`${dir}/${e.name}`);
          if (s.isFile()) { bytes += s.size; files++; }
        } catch { /* deleted while scanning */ }
      }
    } finally { await d.close().catch(() => {}); }
  } catch { /* no directory yet, not a directory, or unreadable: nothing known to be stored */ }
  return { bytes, files, truncated };
}

export async function snapshotUsage(now = Date.now()): Promise<Overview["snapshots"]> {
  if (snap && now - snap.at < SNAPSHOT_TTL_MS) return snap.v;
  snapInflight ??= scanSnapshots().then((v) => { snap = { at: now, v }; return v; }).finally(() => { snapInflight = null; });
  return snapInflight;
}

// --- seats (cached; counts only, ids stay inside this module) ---
type SeatRow = { id: string; expiresAt: string; revokedAt?: string };
let seatCache: { at: number; rows: SeatRow[] } | null = null;
let seatInflight: Promise<SeatRow[] | null> | null = null;
let seatFailAt: number | null = null;

async function seatRows(now = Date.now()): Promise<SeatRow[] | null> {
  if (seatCache && now - seatCache.at < SEATS_TTL_MS) return seatCache.rows;
  if (seatFailAt !== null && now - seatFailAt < SEATS_FAIL_TTL_MS) return null; // a down backend is asked once per window, not by every tab's poll
  seatInflight ??= listSeats()
    .then((l) => {
      const rows = l.map((s) => ({ id: s.id, expiresAt: s.expiresAt, revokedAt: s.revokedAt }));
      seatCache = { at: now, rows };
      seatFailAt = null;
      return rows;
    })
    .catch(() => {
      seatCache = null;
      seatFailAt = now;
      return null; // honest unavailable ("unavailable" in the bar) rather than stale counts
    })
    .finally(() => { seatInflight = null; });
  return seatInflight;
}

export function resetOverviewCaches() {
  snap = null; snapInflight = null; seatCache = null; seatInflight = null; seatFailAt = null;
}

export async function buildOverview(now = Date.now()): Promise<Overview> {
  let creating = 0, active = 0, sleeping = 0;
  const liveSeatIds = new Set<string>();
  for (const id of getAllPlaygroundIds()) {
    const r = getPlayground(id);
    if (!r) continue;
    if (r.status === "creating") creating++;
    else if (r.status === "active") active++;
    else if (r.status === "sleeping") sleeping++;
    if (r.seatId && r.status !== "destroyed" && !r.lostReason) liveSeatIds.add(r.seatId);
  }
  const cap = getLimits().global;
  const running = creating + active;
  const headroom = Math.max(0, cap - running);
  const disk = hostDisk(now);
  const [snapshots, rows] = await Promise.all([snapshotUsage(now), seatRows(now)]);
  const counts = provisionCounts();

  let seats: Overview["seats"] = null;
  if (rows) {
    seats = { total: rows.length, inUse: 0, active: 0, expired: 0, revoked: 0 };
    for (const s of rows) {
      const st = seatStatus(s, now);
      seats[st]++;
      if (st === "active" && liveSeatIds.has(s.id)) seats.inUse++;
    }
  }
  return {
    generatedAt: new Date(now).toISOString(),
    workspaces: { creating, active, sleeping, running, cap, headroom, headroomPct: cap > 0 ? Math.round((headroom / cap) * 100) : 0 },
    creation: { paused: isCreationPaused(), diskLow: disk.low },
    host: { ...readHost(), freeDiskBytes: disk.freeBytes, totalDiskBytes: disk.totalBytes },
    snapshots,
    provisioning: {
      ok: counts.ok, failed: counts.failed,
      bootP50Ms: percentileOf(readyMs, 50), bootP95Ms: percentileOf(readyMs, 95), bootSamples: readyMs.length,
      since: new Date(startedAt).toISOString(),
    },
    seats,
  };
}
