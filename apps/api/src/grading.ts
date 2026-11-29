import { createHash } from "node:crypto";
import { driver } from "./drivers";
import { SandboxUnavailableError, gradingEnabled } from "./drivers/sandbox";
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
}

const GRADE_ROOT = () => `${process.env.PLAYGROUND_ROOT ?? "/tmp/labs-playgrounds"}/_grading`;

function hashFileTree(files: { path: string; content: string }[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    h.update(`${f.path}\0${f.content}\0`);
  }
  return h.digest("hex");
}

async function snapshotWorkspace(sessionId: string): Promise<{ path: string; content: string }[]> {
  // Depth-first walk via driver listing (dotfiles excluded by listFiles).
  const out: { path: string; content: string }[] = [];
  const walk = async (sub: string) => {
    for (const e of await driver.listFiles(sessionId, sub)) {
      if (e.type === "dir") await walk(e.path);
      else {
        try {
          const r = await driver.readFile(sessionId, e.path);
          if (!r.truncated) out.push({ path: e.path, content: r.content });
        } catch {
          /* binary/unreadable: excluded from the commit, noted in log */
        }
      }
    }
  };
  await walk("");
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
const MAX_QUEUE = 50;
export class GradingBusyError extends Error {}
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  const max = Math.max(1, Number(process.env.GRADING_CONCURRENCY ?? 2));
  if (running >= max) {
    if (waiters.length >= MAX_QUEUE) throw new GradingBusyError("grading is busy, try again in a moment");
    await new Promise<void>((res) => waiters.push(res));
  } else running++;
  try {
    return await fn();
  } finally {
    const next = waiters.shift();
    if (next) next();
    else running--;
  }
}

/** Grade a submission inside a throwaway sandbox. Deterministic for passes/fails; write-once. */
export async function gradeSubmission(submissionId: string): Promise<Grade> {
  assertGradingEnabled();
  const existing = grades.get(submissionId);
  if (existing) return existing; // write-once: same commit, same verdict
  const sub = submissions.get(submissionId);
  if (!sub) throw new Error("submission not found");

  const frozen: { path: string; content: string }[] = await Bun.file(
    `${GRADE_ROOT()}/${sub.id}/_files.json`,
  ).json();
  // Check script + fail.sh come from the TRACK, never from the learner session.
  const trusted = await stepCheckBundle(sub.track, sub.step);
  const timeoutMs = GRADE_TIMEOUT_MS();
  const result = await withSlot(() =>
    driver.runSandboxed({
      files: frozen.filter((f) => !f.path.includes("..")),
      trusted,
      argv: ["bash", "/sandbox/check/check"],
      timeoutMs,
    }),
  );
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

export function getSubmission(id: string) {
  return submissions.get(id);
}

export function getGrade(submissionId: string) {
  return grades.get(submissionId);
}
