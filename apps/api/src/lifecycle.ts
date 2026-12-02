import { readdirSync, statSync, unlinkSync } from "node:fs";
import { driver } from "./drivers";
import type { DestroyOpts } from "./drivers/types";
import {
  SNAPSHOT_RETENTION_DAYS,
  getAllPlaygroundIds,
  destroyPlayground,
  getPlayground,
  snapshotRetentionUntil,
  sweepPlaygrounds,
  type SweepResult,
} from "./playgrounds";
import { auditEvent, noticeFor } from "./teach";
import { dropConns } from "./conns";
import { seatState } from "./seats";
import { flushSessions } from "./session-store";

/**
 * Workspace lifecycle policy applied to real workspaces (spec #30):
 * idle → hibernate (files kept), activity → wake, warn → one snapshot → destroy,
 * snapshots retained for a bounded period.
 */

const SNAPSHOT_DIR = () => process.env.SNAPSHOT_DIR ?? "/tmp/labs-snapshots";
const snapPath = (id: string) => `${SNAPSHOT_DIR()}/${id}.tar.gz`;

/** Save the workspace tarball (best effort), then destroy the workspace. */
export async function retireWorkspace(id: string, opts?: DestroyOpts): Promise<void> {
  try {
    await Bun.$`mkdir -p ${SNAPSHOT_DIR()}`.quiet();
    const stream = await driver.snapshotTar(id);
    await Bun.write(snapPath(id), await new Response(stream).arrayBuffer());
  } catch {
    /* snapshot is best effort; never block destroy */
  }
  await driver.destroy(id, opts).catch(() => {});
}

export type SnapshotLookup =
  | { kind: "file"; path: string }
  | { kind: "live" }
  | { kind: "expired" }
  | { kind: "none" };

/** Where to read a workspace's snapshot bytes from, honoring retention. */
export async function lookupSnapshot(id: string, now = Date.now()): Promise<SnapshotLookup> {
  const rec = getPlayground(id);
  if (!rec) return { kind: "none" };
  if (rec.status !== "destroyed") return { kind: "live" };
  if (now > Date.parse(snapshotRetentionUntil(rec))) {
    await Bun.$`rm -f ${snapPath(id)}`.quiet();
    return { kind: "expired" };
  }
  return (await Bun.file(snapPath(id)).exists()) ? { kind: "file", path: snapPath(id) } : { kind: "none" };
}

/**
 * A seat stopped being active (revoked, or its code expired): end its workspace now. Every open socket and stream goes
 * first. Expiry means the class is over, so the work is snapshotted (kept for the usual retention) before the
 * workspace goes; revocation means the instructor withdrew trust, so it is destroyed without a snapshot.
 */
export async function endSeatWorkspace(id: string, reason: "revoked" | "expired"): Promise<void> {
  const rec = getPlayground(id);
  if (!rec || rec.status === "destroyed") {
    dropConns(id);
    return;
  }
  rec.endedReason ??= reason;
  dropConns(id);
  destroyPlayground(id);
  flushSessions();
  auditEvent("system", `seat-${reason}`, id, `seat=${rec.seatId ?? "-"}`);
  const opts: DestroyOpts = { deleteVolume: true, seatId: rec.seatId };
  if (reason === "expired") await retireWorkspace(id, opts);
  else await driver.destroy(id, opts).catch(() => {});
}

/**
 * Admin destroy (#76). The same teardown as a revoke: every open socket and stream is closed first, the record is marked
 * destroyed (which also records the ended-workspace entry, once), then the container and volume go. NO snapshot: an
 * administrator destroying a workspace is a trust or ops action (abuse, runaway load, wrong class), and a snapshot would
 * keep the very files being removed. The owner's own "stop" and the TTL expiry still snapshot.
 * Idempotent: "already" when the record is already destroyed (the driver is still told, to finish a half-done teardown);
 * "unknown" when this API has no record of the id.
 */
export async function adminDestroyWorkspace(id: string): Promise<"destroyed" | "already" | "unknown"> {
  const rec = getPlayground(id);
  if (!rec) return "unknown";
  const opts: DestroyOpts = { deleteVolume: true, seatId: rec.seatId };
  if (rec.status === "destroyed") {
    dropConns(id);
    await driver.destroy(id, opts).catch(() => {});
    return "already";
  }
  dropConns(id);
  destroyPlayground(id);
  flushSessions();
  await driver.destroy(id, opts).catch(() => {});
  return "destroyed";
}

/** End the workspace of every seat that is no longer active. Backend errors are skipped (the request gate fails closed). */
export async function enforceSeatLifecycle(): Promise<number> {
  let n = 0;
  for (const id of getAllPlaygroundIds()) {
    const rec = getPlayground(id);
    if (!rec?.seatId || rec.status === "destroyed") continue;
    try {
      const st = await seatState(rec.seatId);
      if (st !== "active") {
        n++;
        await endSeatWorkspace(id, st === "expired" ? "expired" : "revoked");
      }
    } catch {
      /* seat backend unreachable: leave it to the gate */
    }
  }
  return n;
}

/** One lifecycle pass: apply policy transitions to the real workspaces. */
export async function runLifecycle(now?: number): Promise<SweepResult> {
  await enforceSeatLifecycle();
  const r = sweepPlaygrounds(now);
  if (r.destroyed > 0) flushSessions();
  for (const id of r.hibernatedIds) auditEvent("system", "hibernate", id, "idle");
  for (const id of r.destroyedIds) auditEvent("system", "expire", id, "ttl reached; snapshot taken then destroyed");
  for (const id of r.warnedIds) {
    noticeFor(id, "Your workspace expires in about 15 minutes — download a snapshot or save your work.");
  }
  await Promise.all(r.hibernatedIds.map((id) => driver.hibernate(id).catch(() => {})));
  await Promise.all(r.destroyedIds.map((id) => retireWorkspace(id)));
  // Purge snapshots past retention.
  const t = now ?? Date.now();
  for (const id of getAllPlaygroundIds()) {
    const rec = getPlayground(id);
    if (rec?.status === "destroyed" && rec.snapshotAt && t > Date.parse(snapshotRetentionUntil(rec))) {
      await Bun.$`rm -f ${snapPath(id)}`.quiet();
    }
  }
  purgeStaleSnapshots(t);
  return r;
}

const SNAPSHOT_FILE = /^[0-9a-f-]{36}\.tar\.gz$/;

/**
 * Snapshot tarballs older than the retention period are deleted by file age, whether or not any record remembers them:
 * destroyed records do not survive an API restart, and without this their snapshots (written at class end) would pile up
 * on the disk forever.
 */
export function purgeStaleSnapshots(now = Date.now()): number {
  let n = 0;
  try {
    for (const f of readdirSync(SNAPSHOT_DIR())) {
      if (!SNAPSHOT_FILE.test(f)) continue;
      const path = `${SNAPSHOT_DIR()}/${f}`;
      try {
        if (now - statSync(path).mtimeMs > SNAPSHOT_RETENTION_DAYS * 86_400_000) {
          unlinkSync(path);
          n++;
        }
      } catch { /* raced with another delete */ }
    }
  } catch { /* no snapshot directory yet */ }
  return n;
}

export { SNAPSHOT_RETENTION_DAYS };
