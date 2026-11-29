import { createHash } from "node:crypto";
import { driver } from "./drivers";
import { HEAVY_DIRS, SandboxInputError, SandboxUnavailableError, gradingEnabled } from "./drivers/sandbox";
import type { SandboxResult } from "./drivers/types";
import { stepCheckBundle } from "./tracks";
import { getPlayground } from "./playgrounds";

/**
 * Isolated grading (issue #10, workspace-spec §4 split: this is the
 * record-of-truth half; in-session checks stay best-effort UX).
 * Since #65 the check runs ONLY inside a throwaway sandbox (driver.runSandboxed: no network, no secrets,
 * read-only copy of the student's files, resource limits, hard timeout). The API never runs a lesson check
 * on its own host. Check scripts come from the track (TRACKS_ROOT), so in-lab tampering with anything
 * (including a planted `check` binary or fail.sh) cannot change which script runs.
 * Sandbox output is student-influenced: it is reduced to a strictly validated verdict (see parseVerdict)
 * and the official record is written from that verdict only.
 * Identical submissions ⇒ identical verdict hashes (content-addressed).
 * Records are append-only; no update/delete API exists.
 */

export interface Submission {
  id: string;
  sessionId: string;
  track: string;
  step: string;
  commitHash: string; // sha256 over sorted path+content
  at: string;
}

export type GradeStatus = "passed" | "failed" | "timed_out" | "resource_limit";

export interface Grade {
  submissionId: string;
  pass: boolean;
  /** passed | failed | timed_out (hung or looping check) | resource_limit (memory, processes or output) */
  status: GradeStatus;
  failures: { hint: string }[];
  log: string; // immutable, capped and sanitised sandbox output (shown only to the student who ran it)
  verdictHash: string; // sha256(commitHash + pass + failures)
  gradedAt: string;
}

/**
 * Grading is OFF unless GRADING_ENABLED is "1"/"true". When on, it only ever uses the sandbox (see
 * drivers/sandbox.ts); the compose default stays 0 until an operator turns it on (vps-deploy-notes.md).
 */
export { gradingEnabled };

export const GRADING_DISABLED_CODE = "grading_disabled";

function assertGradingEnabled() {
  if (!gradingEnabled()) throw new Error("grading is disabled on this host");
}

const submissions = new Map<string, Submission>();
const grades = new Map<string, Grade>(); // submissionId → grade (write-once)

export function clearGrading() {
  submissions.clear();
  grades.clear();
  inFlight.clear();
  gradeCount.clear();
}

const GRADE_ROOT = () => `${process.env.PLAYGROUND_ROOT ?? "/tmp/labs-playgrounds"}/_grading`;

function hashFileTree(files: { path: string; content: string }[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    h.update(`${f.path}\0${f.content}\0`);
  }
  return h.digest("hex");
}

const intEnv = (k: string, d: number) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };
const SNAP_MAX_DEPTH = 12;
const SNAP_MAX_MS = 90_000;

/**
 * Depth-first walk via the driver (dotfiles excluded by listFiles). Bounded: heavy folders (node_modules, .git, ...)
 * are skipped, and the file count, total bytes, depth and wall time are capped, so a hostile tree cannot make the API
 * walk millions of entries. Over a cap = SandboxInputError (a clear 400 for the student).
 */
async function snapshotWorkspace(sessionId: string): Promise<{ path: string; content: string }[]> {
  const maxFiles = intEnv("GRADING_MAX_FILES", 300);
  const maxBytes = intEnv("GRADING_MAX_BYTES", 10 * 1024 * 1024);
  const deadline = Date.now() + SNAP_MAX_MS;
  const out: { path: string; content: string }[] = [];
  let bytes = 0;
  let entries = 0;
  const tooMany = () => new SandboxInputError(`too many files to grade (limit ${maxFiles}). Remove build output or unused folders.`);
  const walk = async (sub: string, depth: number) => {
    if (depth > SNAP_MAX_DEPTH) throw new SandboxInputError(`folders are nested too deeply to grade (limit ${SNAP_MAX_DEPTH})`);
    for (const e of await driver.listFiles(sessionId, sub)) {
      if (Date.now() > deadline) throw new SandboxInputError("your workspace took too long to read for grading; remove unused files");
      if (++entries > maxFiles * 2) throw tooMany();
      const name = e.path.split("/").pop()!;
      if (e.type === "dir") {
        if (!HEAVY_DIRS.has(name)) await walk(e.path, depth + 1);
      } else {
        try {
          const r = await driver.readFile(sessionId, e.path);
          if (r.truncated) continue;
          if (out.length + 1 > maxFiles) throw tooMany();
          bytes += r.content.length;
          if (bytes > maxBytes) throw new SandboxInputError(`your files are too large to grade (limit ${Math.round(maxBytes / 1024 / 1024)} MB)`);
          out.push({ path: e.path, content: r.content });
        } catch (err) {
          if (err instanceof SandboxInputError) throw err;
          /* binary/unreadable: excluded from the commit */
        }
      }
    }
  };
  await walk("", 0);
  return out;
}

export async function submitForGrading(
  sessionId: string,
  track: string,
  step: string,
): Promise<Submission> {
  assertGradingEnabled();
  const rec = getPlayground(sessionId);
  if (!rec) throw new Error("session not found");
  const files = await snapshotWorkspace(sessionId);
  const sub: Submission = {
    id: crypto.randomUUID(),
    sessionId,
    track,
    step,
    commitHash: hashFileTree(files),
    at: new Date().toISOString(),
  };
  submissions.set(sub.id, sub);
  // Materialize the frozen copy now (fresh env per run, below, clones this).
  const dir = `${GRADE_ROOT()}/${sub.id}`;
  await Bun.$`mkdir -p ${dir}`.quiet();
  await Bun.write(`${dir}/_files.json`, JSON.stringify(files));
  return sub;
}

const MAX_FAILURES = 20;
const MAX_HINT = 300;
const MAX_LOG_OUT = 8 * 1024;
const MAX_LOG_ERR = 2 * 1024;
const GRADE_TIMEOUT_MS = () => Number(process.env.GRADING_TIMEOUT_MS ?? 30_000);

/** Strip control chars (keep \n, \t), so sandbox output can't smuggle terminal/escape tricks to the student's browser. */
function clean(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

export interface Verdict {
  status: GradeStatus;
  pass: boolean;
  failures: { hint: string }[];
}

/**
 * Verdict contract. The check script's stdout is untrusted (the student's code can run inside the check), so
 * only a tiny shape is accepted: exit status, plus up to 20 `FAIL: <hint>` lines of at most 300 chars each.
 * Pass = sandbox exit 0 AND no FAIL line AND no timeout/resource event. Anything else is a fail.
 */
export function parseVerdict(r: SandboxResult, timeoutMs: number): Verdict {
  if (r.timedOut) {
    return { status: "timed_out", pass: false, failures: [{ hint: `Your check took too long (limit ${Math.round(timeoutMs / 1000)}s) and was stopped. Look for an infinite loop, or a server or command that never finishes.` }] };
  }
  const exhausted = r.oomKilled || r.outputTruncated || (r.exitCode === 137 && !r.timedOut)
    || /Cannot fork|Resource temporarily unavailable|fork: retry/i.test(r.stderr);
  if (exhausted) {
    return { status: "resource_limit", pass: false, failures: [{ hint: "Your check used too much memory, too many processes or printed too much output, and was stopped." }] };
  }
  const failures = clean(r.stdout)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("FAIL:"))
    .slice(0, MAX_FAILURES)
    .map((l) => ({ hint: l.slice(5).trim().slice(0, MAX_HINT) }));
  if (r.exitCode !== 0 && failures.length === 0) failures.push({ hint: "check script errored with no message" });
  const pass = r.exitCode === 0 && failures.length === 0;
  return { status: pass ? "passed" : "failed", pass, failures };
}

// Bound concurrent sandboxes so a class pressing Submit at once cannot exhaust the host.
let running = 0;
const waiters: (() => void)[] = [];
const MAX_QUEUE = () => intEnv("GRADING_QUEUE_MAX", 50);
export class GradingBusyError extends Error {}
/** This workspace already has a grade running or queued. */
export class GradingInProgressError extends Error {}
export class GradingCancelledError extends Error {}
async function withSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const max = Math.max(1, Number(process.env.GRADING_CONCURRENCY ?? 2));
  if (signal?.aborted) throw new GradingCancelledError("grading cancelled: client disconnected");
  if (running >= max) {
    if (waiters.length >= MAX_QUEUE()) throw new GradingBusyError("grading is busy, try again in a moment");
    await new Promise<void>((res) => waiters.push(res));
  } else running++;
  try {
    // Slot is ours. A client that left while queued never starts a sandbox.
    if (signal?.aborted) throw new GradingCancelledError("grading cancelled: client disconnected");
    return await fn();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else running--;
  }
}

/** Grade a submission inside a throwaway sandbox. Deterministic for passes/fails; write-once. */
export async function gradeSubmission(submissionId: string, signal?: AbortSignal): Promise<Grade> {
  assertGradingEnabled();
  const existing = grades.get(submissionId);
  if (existing) return existing; // write-once: same commit, same verdict
  const sub = submissions.get(submissionId);
  if (!sub) throw new Error("submission not found");

  const frozen: { path: string; content: string }[] = await Bun.file(
    `${GRADE_ROOT()}/${sub.id}/_files.json`,
  ).json();
  // The frozen copy has served its purpose once the sandbox has it: never let these accumulate on disk.
  const dropFrozen = () => Bun.$`rm -rf ${GRADE_ROOT()}/${sub.id}`.quiet().nothrow();
  // Check script + fail.sh come from the TRACK, never from the learner session.
  const trusted = await stepCheckBundle(sub.track, sub.step);
  const timeoutMs = GRADE_TIMEOUT_MS();
  let result: SandboxResult;
  try {
    result = await withSlot(() =>
      driver.runSandboxed({
        files: frozen.filter((f) => !f.path.includes("..")),
        trusted,
        argv: ["bash", "/sandbox/check/check"],
        timeoutMs,
      }),
      signal,
    );
  } finally {
    await dropFrozen();
  }
  const verdict = parseVerdict(result, timeoutMs);
  const verdictHash = createHash("sha256")
    .update(`${sub.commitHash}:${verdict.pass}:${JSON.stringify(verdict.failures)}`)
    .digest("hex");
  const out = clean(result.stdout).slice(0, MAX_LOG_OUT);
  const err = clean(result.stderr).slice(0, MAX_LOG_ERR);
  const grade: Grade = {
    submissionId,
    pass: verdict.pass,
    status: verdict.status,
    failures: verdict.failures,
    log: `$ grade ${sub.track}/${sub.step} @${sub.commitHash.slice(0, 12)}\n${out}${err ? `\n[stderr]\n${err}` : ""}`,
    verdictHash,
    gradedAt: new Date().toISOString(),
  };
  grades.set(submissionId, grade);
  return grade;
}

/** Newest first. Metadata only is for callers to pick: the Submission itself holds no source, the Grade holds a log (never read it for admin views). */
export function submissionsOf(sessionId: string): Submission[] {
  return [...submissions.values()].filter((s) => s.sessionId === sessionId).sort((a, b) => (a.at < b.at ? 1 : -1));
}

export function getSubmission(id: string) {
  return submissions.get(id);
}

export function getGrade(submissionId: string) {
  return grades.get(submissionId);
}

const inFlight = new Set<string>();
const gradeCount = new Map<string, number>();
const MAX_GRADES_PER_WORKSPACE = 200;

/**
 * The one entry point for the route: snapshot + grade, with ONE grade per workspace at a time (a student cannot hold
 * several queue places), a per-workspace total, and cancellation when the client disconnects while queued.
 */
export async function gradeWorkspace(sessionId: string, track: string, step: string, signal?: AbortSignal): Promise<{ submission: Submission; grade: Grade }> {
  assertGradingEnabled();
  if (inFlight.has(sessionId)) throw new GradingInProgressError("a grade for this workspace is already running; wait for it to finish");
  if ((gradeCount.get(sessionId) ?? 0) >= MAX_GRADES_PER_WORKSPACE) throw new GradingBusyError("too many grades for this workspace");
  inFlight.add(sessionId);
  try {
    gradeCount.set(sessionId, (gradeCount.get(sessionId) ?? 0) + 1);
    const submission = await submitForGrading(sessionId, track, step);
    try {
      const grade = await gradeSubmission(submission.id, signal);
      return { submission, grade };
    } catch (e) {
      submissions.delete(submission.id);
      throw e;
    }
  } finally {
    inFlight.delete(sessionId);
  }
}

/** Boot-time: remove frozen snapshots a crash left behind. */
export async function sweepGradeDirs() {
  await Bun.$`find ${GRADE_ROOT()} -mindepth 1 -maxdepth 1 -mmin +60 -exec rm -rf {} +`.quiet().nothrow();
}
