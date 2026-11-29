import { statfsSync } from "node:fs";
import { driver } from "./drivers";
import { getAllPlaygroundIds, getPlayground } from "./playgrounds";
import { auditEvent, noticeFor } from "./teach";

/**
 * Disk protection (spec #64). SOFT, API-enforced limits: nothing here is a filesystem quota (see
 * docs/labs-platform/capacity.md for why, and for the hard option an operator can add later).
 *
 *  1. Per workspace: a reaper measures each running workspace's home volume (the only writable disk: the container root is
 *     read-only and /tmp is a RAM tmpfs). Over WORKSPACE_DISK_SOFT_MB the workspace is flagged: uploads and file saves are
 *     refused (413 disk_quota; deleting still works) and the student gets a notice + banner. Past soft x
 *     WORKSPACE_DISK_HARD_FACTOR its processes are stopped (hibernated; files kept) so a runaway writer ends.
 *  2. Host: before a NEW workspace is created, free space on DISK_FREE_PATH must be above the threshold (503 disk_low).
 *     Below the critical threshold the reaper also stops the biggest workspace each pass until space recovers.
 */
const MB = 1024 * 1024, GB = 1024 * MB;
const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);

export function quotaConfig() {
  const softMb = num(process.env.WORKSPACE_DISK_SOFT_MB, 2048);
  const factor = Math.max(1, num(process.env.WORKSPACE_DISK_HARD_FACTOR, 2));
  return {
    softBytes: softMb * MB,
    hardBytes: softMb * factor * MB,
    intervalSec: Math.max(5, num(process.env.DISK_CHECK_INTERVAL_SEC, 60)),
    minFreeBytes: num(process.env.DISK_MIN_FREE_GB, 5) * GB,
    minFreePct: num(process.env.DISK_MIN_FREE_PCT, 8),
    criticalFreeBytes: num(process.env.DISK_CRITICAL_FREE_GB, 2) * GB,
  };
}

// --- host free space ---
export interface DiskProbe { freeBytes: number; totalBytes: number }
type ProbeFn = () => DiskProbe;
let probeOverride: ProbeFn | null = null;
export const setDiskProbe = (fn: ProbeFn | null) => { probeOverride = fn; cached = null; };
let cached: { at: number; v: DiskProbe } | null = null;

function defaultProbe(): DiskProbe {
  const path = process.env.DISK_FREE_PATH || process.env.SNAPSHOT_DIR || "/";
  const s = statfsSync(path);
  return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
}

export function hostDisk(now = Date.now()) {
  let p: DiskProbe | null = null;
  try {
    if (probeOverride) p = probeOverride();
    else if (cached && now - cached.at < 5_000) p = cached.v;
    else { p = defaultProbe(); cached = { at: now, v: p }; }
  } catch { /* unreadable path: unknown, treated as not low (never block class on a probe bug) */ }
  const cfg = quotaConfig();
  if (!p) return { path: process.env.DISK_FREE_PATH || process.env.SNAPSHOT_DIR || "/", freeBytes: null as number | null, totalBytes: null as number | null, freePct: null as number | null, low: false, critical: false, minFreeBytes: cfg.minFreeBytes, minFreePct: cfg.minFreePct };
  const freePct = p.totalBytes > 0 ? (p.freeBytes / p.totalBytes) * 100 : 100;
  return {
    path: process.env.DISK_FREE_PATH || process.env.SNAPSHOT_DIR || "/",
    freeBytes: p.freeBytes as number | null, totalBytes: p.totalBytes as number | null, freePct: Math.round(freePct * 10) / 10 as number | null,
    low: p.freeBytes < cfg.minFreeBytes || freePct < cfg.minFreePct,
    critical: p.freeBytes < cfg.criticalFreeBytes,
    minFreeBytes: cfg.minFreeBytes, minFreePct: cfg.minFreePct,
  };
}
export const DISK_LOW_RETRY_SEC = 60;
export const diskLowBody = () => ({ error: "the lab's disk is nearly full, so new workspaces are paused for a moment — please try again shortly", code: "disk_low", retryAfterSec: DISK_LOW_RETRY_SEC });

// --- per-workspace usage ---
type Meter = (id: string) => Promise<number>;
let meterOverride: Meter | null = null;
export const setUsageMeter = (fn: Meter | null) => { meterOverride = fn; };

interface Usage { usedBytes: number; at: number; over: boolean; hardBreached: boolean }
const usage = new Map<string, Usage>();
export function clearDiskState() { usage.clear(); cached = null; }

export function diskStatus(id: string) {
  const u = usage.get(id);
  if (!u) return undefined;
  const cfg = quotaConfig();
  return { ...u, softBytes: cfg.softBytes, hardBytes: cfg.hardBytes };
}
/** What a student's own workspace view shows (no host details). */
export function diskView(id: string) {
  const s = diskStatus(id);
  return s ? { usedMb: Math.round(s.usedBytes / MB), limitMb: Math.round(s.softBytes / MB), over: s.over } : undefined;
}
export const isOverQuota = (id: string) => usage.get(id)?.over === true;
export const diskQuotaBody = (id: string) => {
  const v = diskView(id)!;
  return { error: `this workspace is using ${v.usedMb} MB of its ${v.limitMb} MB — delete files (node_modules, build output, downloads) to continue`, code: "disk_quota", ...v };
};

export function listUsage() {
  const cfg = quotaConfig();
  return getAllPlaygroundIds().flatMap((id) => {
    const rec = getPlayground(id);
    if (!rec || rec.status === "destroyed") return [];
    const u = usage.get(id);
    return [{
      id, status: rec.status, track: rec.track ?? null, createdAt: rec.createdAt, expiresAt: rec.expiresAt,
      usedMb: u ? Math.round(u.usedBytes / MB) : null, measuredAt: u ? new Date(u.at).toISOString() : null,
      over: u?.over ?? false, hardBreached: u?.hardBreached ?? false, softMb: Math.round(cfg.softBytes / MB),
    }];
  });
}

async function stop(id: string, why: string) {
  const rec = getPlayground(id);
  if (!rec || rec.status === "destroyed") return;
  if (rec.status === "active") rec.status = "sleeping";
  await driver.hibernate(id).catch(() => {});
  noticeFor(id, `Your workspace was stopped because it is using too much disk space (${why}). Delete large files (node_modules, build output, downloads), then reopen it.`);
  auditEvent("system", "disk-stop", id, why);
}

/** One reaper pass. Safe to run concurrently with traffic; a failing meter skips that workspace only. */
let reaping = false;
export async function reapDisk(now = Date.now()): Promise<{ measured: number; over: string[]; stopped: string[] }> {
  // Never overlap: a slow pass (60 workspaces x du) must not stack a second wave of du's on the host.
  if (reaping) return { measured: 0, over: [], stopped: [] };
  reaping = true;
  try { return await reapPass(now); } finally { reaping = false; }
}

async function reapPass(now: number): Promise<{ measured: number; over: string[]; stopped: string[] }> {
  const cfg = quotaConfig();
  const meter: Meter = meterOverride ?? ((id) => driver.diskUsageBytes(id));
  const ids = getAllPlaygroundIds().filter((id) => getPlayground(id)?.status === "active");
  for (const id of [...usage.keys()]) if (!getPlayground(id) || getPlayground(id)!.status === "destroyed") usage.delete(id);
  let measured = 0;
  const over: string[] = [], stopped: string[] = [];
  const queue = [...ids];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      let bytes: number;
      try { bytes = await meter(id); } catch (e) {
        // Too big to walk in time (millions of inodes, a runaway writer): that IS the case the quota exists for, so it counts
        // as over the soft limit (uploads/saves paused, student told) rather than escaping measurement forever.
        if ((e as { code?: string }).code !== "timeout") continue;
        bytes = Math.max(usage.get(id)?.usedBytes ?? 0, cfg.softBytes + 1);
      }
      measured++;
      const prev = usage.get(id);
      const isOver = bytes > cfg.softBytes, hard = bytes > cfg.hardBytes;
      usage.set(id, { usedBytes: bytes, at: now, over: isOver, hardBreached: hard });
      if (isOver) over.push(id);
      if (isOver && !prev?.over) {
        noticeFor(id, `Your workspace is using ${Math.round(bytes / MB)} MB of its ${Math.round(cfg.softBytes / MB)} MB disk allowance. Uploads and saves are paused until you delete some files (node_modules and build folders are the usual culprits).`);
        auditEvent("system", "disk-over-quota", id, `${Math.round(bytes / MB)} MB`);
      }
      if (hard && !(prev?.hardBreached && getPlayground(id)?.status === "sleeping")) {
        await stop(id, `${Math.round(bytes / MB)} MB, limit ${Math.round(cfg.hardBytes / MB)} MB`);
        stopped.push(id);
      }
    }
  }));
  // Critically low host disk: stop the biggest still-running workspace (one per pass; the next pass re-checks).
  if (hostDisk(now).critical) {
    const biggest = [...usage.entries()]
      .filter(([id]) => getPlayground(id)?.status === "active")
      .sort((a, b) => b[1].usedBytes - a[1].usedBytes)[0];
    if (biggest) { await stop(biggest[0], "the lab's disk is critically low"); stopped.push(biggest[0]); }
  }
  return { measured, over, stopped };
}

let timer: ReturnType<typeof setInterval> | undefined;
export function startDiskReaper() {
  if (timer) return;
  timer = setInterval(() => void reapDisk().catch((e) => console.error("disk reaper failed", e)), quotaConfig().intervalSec * 1000);
}
