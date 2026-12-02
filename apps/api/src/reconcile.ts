import { driver } from "./drivers";
import { auditEvent } from "./teach";
import { getAllPlaygroundIds, getPlayground, isProvisioning } from "./playgrounds";
import { getGuided } from "./guided";
import { recordEnded } from "./ended-workspaces";
import { flushSessions, sessionStoreStatus } from "./session-store";

export interface ReconcilePlan {
  /** Backend workspaces nothing in the session store owns: would be destroyed. */
  orphans: string[];
  /** Live records whose workspace is missing from the backend: would be marked gone. */
  lost: string[];
}

export interface ReconcileResult extends ReconcilePlan {
  dryRun: boolean;
  /** Orphans actually destroyed (legacy field of the token route). */
  orphansDestroyed: string[];
  /** Number of orphans removed (a destroy that failed or timed out is an error, not a removal). */
  removed: number;
  errors: number;
  durationMs: number;
  /** The runtime bound was hit: the rest was left for the next run. */
  timedOut: boolean;
  /** Set when reconcile refused to run destructive actions (e.g. corrupt or missing session store). */
  skippedReason?: string;
}

/** A real run was refused because another is still going. */
export class ReconcileBusy extends Error {}
/** `onPlan` said no (the audit entry could not be written): nothing was touched. */
export class ReconcileAborted extends Error {}

export const DEFAULT_RECONCILE_TIMEOUT_MS = 60_000;
const timeoutMs = () => {
  const n = Number(process.env.RECONCILE_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 600_000) : DEFAULT_RECONCILE_TIMEOUT_MS;
};

let running = false;
export const reconcileRunning = () => running;

/** A workspace this API is entitled to: a live playground or guided record, or one still being provisioned. */
function owned(id: string): boolean {
  if (isProvisioning(id)) return true;
  const rec = getPlayground(id);
  if (rec && rec.status !== "destroyed") return true;
  const g = getGuided(id);
  return !!g && g.status === "active";
}

/** Past the grace window and not provisioning: a record whose workspace never materialised or vanished. */
function isLost(id: string, held: Set<string>, now: number): boolean {
  const rec = getPlayground(id);
  if (!rec || !(rec.status === "active" || rec.status === "sleeping") || held.has(id) || isProvisioning(id)) return false;
  // A workspace is created lazily by some backends on first use; only flag it once it has existed for a while without
  // ever materializing.
  return !(now - Date.parse(rec.createdAt) < 30_000);
}

function plan(held: Set<string>, now: number): ReconcilePlan {
  return {
    orphans: [...held].filter((id) => !owned(id)),
    lost: getAllPlaygroundIds().filter((id) => isLost(id, held, now)),
  };
}

const TIMED_OUT = Symbol("timed out");
const within = <T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve(TIMED_OUT), Math.max(1, ms));
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

/**
 * Make backend reality match the session store:
 *  - backend workspaces with no live record (crash, restart, failed create) are destroyed;
 *  - live records whose workspace vanished from the backend are marked gone with a reason.
 *
 * Safety (#77):
 *  - the driver's list() only returns resources carrying our `rfy.workspace` label (docker) or our own workspace root
 *    (local): nothing the lab did not create is ever a candidate;
 *  - records are created before their workspaces, and a workspace still being PROVISIONED is never an orphan nor "lost",
 *    however long a cold start takes (the old 30 s grace alone could mark a slow create as lost);
 *  - guided sessions hold a workspace without a playground record: they are live too;
 *  - every orphan is re-checked right before it is destroyed;
 *  - only workspaces already planned lost at list time are marked lost (and re-checked before marking), so a workspace
 *    created or finishing provisioning during orphan teardown is never falsely marked lost against a stale list;
 *  - real runs are one at a time (ReconcileBusy) and bounded (RECONCILE_TIMEOUT_MS, default 60 s): a stuck backend call
 *    ends the run with `timedOut` instead of holding the lock forever;
 *  - `dryRun` only reads: it reports the plan and changes nothing, takes no lock.
 * `onPlan` runs after the plan is known and before anything is touched: return false to stop (the dashboard writes its
 * audit entry there; no entry, no run).
 */
export async function reconcile(opts: { dryRun?: boolean; boot?: boolean; onPlan?: (p: ReconcilePlan) => boolean } = {}): Promise<ReconcileResult> {
  const dryRun = opts.dryRun === true;
  if (!dryRun) {
    if (running) throw new ReconcileBusy("a reconcile run is already in progress");
    running = true;
  }
  const t0 = Date.now();
  try {
    const deadline = t0 + timeoutMs();
    const listed = await within(driver.list(), deadline - Date.now());
    if (listed === TIMED_OUT) throw new Error("the workspace backend did not answer in time");
    const held = new Set(listed);
    const p = plan(held, t0); // judged as of the start: a workspace created while a slow list() ran is never "lost"
    const base = { dryRun, orphans: p.orphans, lost: p.lost, orphansDestroyed: [] as string[], removed: 0, errors: 0, timedOut: false };
    if (dryRun) return { ...base, durationMs: Date.now() - t0 };

    const store = sessionStoreStatus();
    if (store.status === "corrupt") {
      const reason = `sessions.json is corrupt (${store.error ?? "parse error"}); refusing to destroy ${p.orphans.length} workspace(s)`;
      console.error(reason);
      auditEvent("system", "reconcile-skipped", "all", reason);
      return { ...base, lost: [], skippedReason: reason, durationMs: Date.now() - t0 };
    }
    if (opts.boot === true && store.status === "missing" && p.orphans.length > 0) {
      const reason = `sessions.json is missing on boot with ${p.orphans.length} existing workspace(s); refusing to mass-wipe`;
      console.warn(reason);
      auditEvent("system", "reconcile-skipped", "all", reason);
      return { ...base, lost: [], skippedReason: reason, durationMs: Date.now() - t0 };
    }

    if (opts.onPlan && !opts.onPlan(p)) throw new ReconcileAborted("not authorised");

    const orphansDestroyed: string[] = [];
    let errors = 0, timedOut = false;
    for (const id of p.orphans) {
      if (owned(id)) continue; // a record appeared since the plan: never destroy what is owned now
      const left = deadline - Date.now();
      if (left <= 0) { timedOut = true; break; }
      try {
        const done = await within(driver.destroy(id), left);
        if (done === TIMED_OUT) { errors++; timedOut = true; break; }
        orphansDestroyed.push(id);
        auditEvent("system", "reconcile-orphan", id, "workspace had no live session; destroyed");
      } catch {
        errors++;
      }
    }
    const lost: string[] = [];
    if (!timedOut) {
      for (const id of p.lost) {
        const rec = getPlayground(id);
        if (!rec || !(rec.status === "active" || rec.status === "sleeping") || isProvisioning(id)) continue;
        rec.status = "destroyed";
        rec.lostReason = "workspace missing from backend";
        recordEnded(rec);
        lost.push(id);
        auditEvent("system", "reconcile-lost", id, rec.lostReason);
      }
    }
    if (lost.length > 0) flushSessions();
    return { ...base, lost, orphansDestroyed, removed: orphansDestroyed.length, errors, timedOut, durationMs: Date.now() - t0 };
  } finally {
    if (!dryRun) running = false;
  }
}
