import { projectAdminWorkspace, type AdminWorkspace } from "./admin-workspaces";
import { getAudit, redact, type AuditRecord } from "./agent";
import { scrubString } from "./agent-redact";
import { getAttempts } from "./checks";
import { driver as defaultDriver } from "./drivers";
import type { ContainerStats, ExecDriver } from "./drivers/types";
import { getGrade, submissionsOf } from "./grading";
import { previewSeen } from "./preview-start";
import { getSeat } from "./seats";

/**
 * The admin workspace detail (#75): the table row (same projection function, never a spread of the record) plus what the
 * drawer adds. Every addition is built field by field and is METADATA: no source code, no student files, no check output
 * and no model conversation. The agent audit tail goes through the existing redactor plus a second scrub, and even then
 * carries only the tool, the decision, the timing and a short redacted command/path summary: never file contents
 * (fs.write args) and never tool output.
 *
 * Stats are the expensive part (about a second of engine time on Docker), so they are fetched only here, only for an
 * active workspace, cached briefly per workspace, bounded by a timeout, and optional: any failure leaves them absent
 * and the rest of the response intact.
 */
export const STATS_TIMEOUT_MS = 3000;
export const STATS_TTL_MS = 4000;
export const TAIL_LINES = 20;
export const RECENT = 10;
const MAX_CACHE = 200;

let statsDriver: ExecDriver | null = null;
/** Test seam: a fake driver (slow, throwing, ...) in place of the process-wide one. */
export function setDetailDriver(d: ExecDriver | null) { statsDriver = d; statsCache.clear(); }
const drv = () => statsDriver ?? defaultDriver;

const statsCache = new Map<string, { at: number; value: ContainerStats | undefined; pending?: Promise<ContainerStats | undefined> }>();
export const clearDetailCaches = () => statsCache.clear();

async function liveStats(id: string, now: number): Promise<ContainerStats | undefined> {
  const hit = statsCache.get(id);
  if (hit && (hit.pending || now - hit.at < STATS_TTL_MS)) return hit.pending ?? hit.value;
  const d = drv();
  if (!d.stats) return undefined;
  const entry: { at: number; value: ContainerStats | undefined; pending?: Promise<ContainerStats | undefined> } = { at: now, value: undefined };
  // One request in flight per workspace: two admins (or two quick refreshes) share it. The timeout answers the request;
  // the slow call is left to finish on its own (docker has its own timeouts) and its late answer is dropped.
  let timer: ReturnType<typeof setTimeout> | undefined;
  entry.pending = Promise.race([
    d.stats(id).catch(() => undefined),
    new Promise<undefined>((res) => { timer = setTimeout(() => res(undefined), STATS_TIMEOUT_MS); }),
  ]).then((v) => { clearTimeout(timer); entry.value = v; entry.at = Date.now(); entry.pending = undefined; return v; });
  if (statsCache.size >= MAX_CACHE) statsCache.clear();
  statsCache.set(id, entry);
  return entry.pending;
}

/** The only fields of a reading that reach a client: numbers, finite, non-negative. */
function cleanStats(s: ContainerStats | undefined) {
  if (!s) return null;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const out = { cpuPercent: n(s.cpuPercent), memoryUsedBytes: n(s.memoryUsedBytes), memoryLimitBytes: n(s.memoryLimitBytes), pids: n(s.pids), uptimeSeconds: n(s.uptimeSeconds) };
  return Object.values(out).every((v) => v === null) ? null : out;
}

// --- agent audit tail ---
const EXTRA_SECRETS: [RegExp, string][] = [
  [/authorization["']?\s*[:=]\s*["']?[^\s"',;}]+(\s+[^\s"',;}]+)?/gi, "authorization: [REDACTED]"],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]"],
  [/\b[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|URL|URI|DSN|COOKIE|SESSION|PAT|JWT)[A-Za-z0-9_]*\s*=\s*\S+/gi, "[REDACTED]"],
  [/\b[A-Z][A-Z0-9_]{2,}\s*=\s*(?:"[^"]*"|'[^']*'|\S+)/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{6,}/g, "[REDACTED]"],
  [/\b[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]"], // long opaque runs: keys, tokens, hashes
];
const clipText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+", "g");
const printable = (s: string) => s.replace(CONTROL, " ");

export function scrubAuditText(text: string, known: string[] = []): string {
  let out = scrubString(redact(text));
  for (const [re, to] of EXTRA_SECRETS) out = out.replace(re, to);
  for (const k of known) if (k.length >= 4) out = out.split(k).join("[REDACTED]");
  return out;
}

/** What the tool did, as one short redacted line: the command for exec, the path for fs.*; nothing for anything else. */
function summaryOf(r: AuditRecord, known: string[]): string {
  let args: Record<string, unknown> | null = null;
  try { const a = JSON.parse(r.argsPreview); if (a && typeof a === "object") args = a as Record<string, unknown>; } catch { /* truncated JSON: no summary rather than raw text */ }
  if (!args) return "";
  const pick = r.tool === "exec" ? args.cmd : r.tool.startsWith("fs.") ? args.path : undefined; // fs.write's `content` is never looked at
  return typeof pick === "string" ? clipText(printable(scrubAuditText(pick, known)), 160) : "";
}

function auditTail(id: string, known: string[]) {
  const all = getAudit(id);
  return all.slice(-TAIL_LINES).map((r) => ({
    seq: r.seq,
    tool: clipText(String(r.tool), 40),
    decision: r.decision,
    ms: Number.isFinite(r.ms) ? Math.max(0, Math.round(r.ms)) : 0,
    summary: summaryOf(r, known),
  }));
}

export interface AdminWorkspaceDetail {
  workspace: AdminWorkspace;
  now: string;
  /** null = the driver cannot report, the workspace is not running, or it did not answer within STATS_TIMEOUT_MS. */
  stats: { cpuPercent: number | null; memoryUsedBytes: number | null; memoryLimitBytes: number | null; pids: number | null; uptimeSeconds: number | null } | null;
  heartbeat: { lastSeenAt: string; agoSec: number | null };
  preview: { active: boolean; lastSeen: { state: string; agoSec: number } | null };
  checks: { at: string; step: string; lessonId: string; pass: boolean; failures: number }[];
  submissions: { at: string; step: string; lessonId: string; status: string }[];
  agentAudit: { seq: number; tool: string; decision: string; ms: number; summary: string }[];
}

export async function adminWorkspaceDetail(id: string, now = Date.now()): Promise<AdminWorkspaceDetail | null> {
  const p = await projectAdminWorkspace(id, now);
  if (!p) return null;
  const w = p.workspace;
  const sid = p.rec.id;
  // Exact secrets of THIS workspace are scrubbed from the audit text on top of the patterns (a seat key has no fixed shape).
  const seat = p.rec.seatId ? await getSeat(p.rec.seatId).catch(() => undefined) : undefined;
  const ownerSuffix = p.rec.ownerKey?.includes("::") ? p.rec.ownerKey.split("::").slice(1).join("::") : undefined;
  const known = [
    seat?.key,
    seat?.code,
    p.rec.ownerKey,
    ownerSuffix,
    ...(p.rec.movedSids ?? []),
    ...[process.env.PREVIEW_SECRET, process.env.ADMIN_TOKEN, process.env.BETTER_AUTH_SECRET].filter(
      (s): s is string => typeof s === "string" && s.length >= 6,
    ),
  ].filter((x): x is string => typeof x === "string" && x.length > 0);
  const stats = !p.ended && w.status === "active" ? await liveStats(sid, now) : undefined;
  const ago = Date.parse(w.lastSeenAt);
  return {
    workspace: w,
    now: new Date(now).toISOString(),
    stats: cleanStats(stats),
    heartbeat: { lastSeenAt: w.lastSeenAt, agoSec: Number.isFinite(ago) ? Math.max(0, Math.round((now - ago) / 1000)) : null },
    preview: { active: w.previewActive, lastSeen: previewSeen(sid, now) },
    checks: getAttempts(sid).slice(-RECENT).reverse().map((a) => ({ at: a.at, step: clipText(String(a.step), 80), lessonId: clipText(String(a.track), 80), pass: a.pass === true, failures: Array.isArray(a.failures) ? a.failures.length : 0 })),
    submissions: submissionsOf(sid).slice(0, RECENT).map((s) => ({ at: s.at, step: clipText(String(s.step), 80), lessonId: clipText(String(s.track), 80), status: getGrade(s.id)?.status ?? "pending" })),
    agentAudit: auditTail(sid, known),
  };
}
