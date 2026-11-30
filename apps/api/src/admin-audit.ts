import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { auditEvent } from "./teach";

/**
 * Admin audit log (spec #70, #76): what an administrator (or the operator token) did, kept across API restarts.
 *
 * Storage: an append-only JSONL file, `${AUDIT_FILE ?? DATA_DIR/admin-audit.jsonl}` (DATA_DIR is where seats.json and
 * sessions.json already live, and it is the volume the deployment already backs up). A table in the auth database was
 * the alternative; the file wins because the audit must keep working when Postgres is down (that is when an operator
 * most needs to destroy things and be on the record), it needs no migration, and an operator can read it from the
 * host with `jq`. The cost, no queries beyond "newest first", is all the dashboard needs.
 *
 * Append-only from the API's point of view: this module exposes record and read, nothing edits or deletes an entry.
 * Each entry is one line, written with a single O_APPEND write followed by fsync, so a crash loses at most the entry
 * being written and never tears an earlier one. A torn last line (crash mid-write) is skipped by readers and fenced
 * off by a newline before the next append. Disk use is bounded: when the file passes AUDIT_MAX_MB (default 5) it is
 * renamed to `.1` (older ones shift up) and only AUDIT_KEEP_FILES (default 5) files are kept: about 25 MB, tens of
 * thousands of actions, the oldest dropped first.
 *
 * Writes are synchronous: the process is single-threaded, so concurrent requests cannot interleave lines, and an
 * audit write is a few hundred bytes (an fsync costs milliseconds on a rare admin action; nothing polls this).
 *
 * What is NEVER recorded: seat codes, model keys, owner keys, cookies, file contents, terminal or agent conversations.
 * `detail` is an allowlist (DETAIL_KEYS) of short scalars: any other key a caller passes is dropped, not stored.
 */
export const DETAIL_KEYS = ["reason", "result", "status", "minutes", "count", "paused", "newExpiresAt", "clamped", "batch"] as const;
export const MAX_DETAIL_STRING = 200;
const MAX_ID = 80;
const MAX_EMAIL = 120;
export const DEFAULT_MAX_MB = 5;
export const DEFAULT_KEEP_FILES = 5;

/** `id` is "token" for operator-token calls on /api/admin/*, else "user:<account id>" with the email the dashboard shows. */
export interface AuditActor { id: string; email?: string | null }
/** The audit identity of a signed-in admin: their account id and the email the dashboard shows. */
export const auditActorOf = (g: { user: { id: string; email?: string | null } }): AuditActor => ({ id: `user:${g.user.id}`, email: g.user.email });
export interface AuditTarget { workspaceId?: string | null; seatId?: string | null }
export type AuditDetail = Partial<Record<(typeof DETAIL_KEYS)[number], string | number | boolean>>;

export interface AdminAuditEntry {
  /** Sortable and unique: time (ms, zero padded) + in-process counter. The pagination cursor. */
  id: string;
  at: string;
  actor: string;
  actorEmail: string | null;
  action: string;
  workspaceId: string | null;
  seatId: string | null;
  detail: AuditDetail;
}

const file = () => process.env.AUDIT_FILE ?? `${process.env.DATA_DIR ?? "/tmp/labs-data"}/admin-audit.jsonl`;
const intEnv = (name: string, def: number, min: number, max: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.min(Math.floor(n), max) : def;
};
// MB may be fractional so tests can rotate with tiny files.
const maxBytes = () => {
  const n = Number(process.env.AUDIT_MAX_MB);
  return (Number.isFinite(n) && n > 0 ? Math.min(n, 100) : DEFAULT_MAX_MB) * 1024 * 1024;
};
const keepFiles = () => intEnv("AUDIT_KEEP_FILES", DEFAULT_KEEP_FILES, 1, 50);

const clip = (v: unknown, n: number): string => { const s = String(v ?? ""); return s.length > n ? `${s.slice(0, n)}…` : s; };
// Every control character (C0, DEL, C1 incl. NEL and CSI), the Unicode line/paragraph separators: one line, and no terminal
// escape sequence can ride from an audited string into the process log or an operator's `tail`.
// eslint-disable-next-line no-control-regex
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");

/** Keep only allowlisted keys with short scalar values. */
export function cleanDetail(d: unknown): AuditDetail {
  const out: AuditDetail = {};
  if (!d || typeof d !== "object") return out;
  for (const k of DETAIL_KEYS) {
    const v = (d as Record<string, unknown>)[k];
    if (typeof v === "string") out[k] = oneLine(clip(v, MAX_DETAIL_STRING));
    else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

let lastMs = 0;
let counter = 0;
let seededFor: string | null = null;
/** After a restart the clock may be behind the newest entry on disk (NTP step, VM restore): resume from it so ids stay ordered. */
function seedFromDisk(): void {
  const p = file();
  if (seededFor === p) return;
  seededFor = p;
  const newest = readAdminAudit({ limit: 1 }).entries[0];
  const m = newest && /^(\d{13})-(\d{6})$/.exec(newest.id);
  if (m && Number(m[1]) >= lastMs) { lastMs = Number(m[1]); counter = Number(m[2]); }
}
function nextId(): { id: string; at: string } {
  seedFromDisk();
  const ms = Math.max(Date.now(), lastMs); // never goes backwards, inside one process or across restarts
  counter = ms === lastMs ? counter + 1 : 0;
  lastMs = ms;
  return { id: `${String(ms).padStart(13, "0")}-${String(counter).padStart(6, "0")}`, at: new Date(ms).toISOString() };
}

const rotated = (n: number) => `${file()}.${n}`;

function rotate(): void {
  const keep = keepFiles();
  // Files kept: current + (keep - 1) rotated. The oldest rotated one is dropped.
  try { unlinkSync(rotated(keep - 1)); } catch { /* not there */ }
  for (let i = keep - 2; i >= 1; i--) {
    try { renameSync(rotated(i), rotated(i + 1)); } catch { /* not there */ }
  }
  if (keep > 1) renameSync(file(), rotated(1));
  else unlinkSync(file());
}

/** True when the file ends mid-line (a crash tore the last write): the next append must start on a fresh line. */
function endsMidLine(path: string, size: number): boolean {
  if (size === 0) return false;
  const buf = Buffer.alloc(1);
  const fd = openSync(path, "r");
  try {
    // Bun/Node: positional read of the last byte.
    readSync(fd, buf, 0, 1, size - 1);
  } finally {
    closeSync(fd);
  }
  return buf[0] !== 0x0a;
}

/**
 * THE one function every admin action goes through (#77 calls it too). Returns false when the entry could not be
 * written (disk full, unwritable volume): the action it describes has already happened and is not undone, so the
 * failure is shouted into the process log instead of thrown at the admin.
 */
export function recordAdminAction(actor: AuditActor, action: string, target: AuditTarget = {}, detail: unknown = {}): boolean {
  const { id, at } = nextId();
  const entry: AdminAuditEntry = {
    id,
    at,
    actor: oneLine(clip(actor.id, MAX_ID)),
    actorEmail: actor.email ? oneLine(clip(actor.email, MAX_EMAIL)) : null,
    action: oneLine(clip(action, 40)),
    workspaceId: target.workspaceId ? oneLine(clip(target.workspaceId, MAX_ID)) : null,
    seatId: target.seatId ? oneLine(clip(target.seatId, MAX_ID)) : null,
    detail: cleanDetail(detail),
  };
  // The existing trails: the process log (one greppable line, ids only) and the instructor-visible teach audit list.
  console.log(`[audit] admin ${entry.action} actor=${entry.actor} workspace=${entry.workspaceId ?? "-"}${entry.seatId ? ` seat=${entry.seatId}` : ""}${entry.detail.result ? ` result=${entry.detail.result}` : ""}`);
  const brief = [entry.seatId ? `seat=${entry.seatId}` : "", ...Object.entries(entry.detail).map(([k, v]) => `${k}=${v}`)].filter(Boolean).join(" ");
  auditEvent(entry.actor, entry.action, entry.workspaceId ?? undefined, brief || undefined);
  try {
    const path = file();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    let size = existsSync(path) ? statSync(path).size : 0;
    if (size >= maxBytes()) {
      // A rotation that cannot happen (permissions, a stuck rename) must not cost the entry: keep appending and say so.
      try { rotate(); size = 0; } catch (e) { console.error(`[audit] rotation failed (${(e as Error).message}); appending to the current file`); }
    }
    const line = `${size > 0 && endsMidLine(path, size) ? "\n" : ""}${JSON.stringify(entry)}\n`;
    const fd = openSync(path, "a", 0o600);
    try {
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (e) {
    console.error(`[audit] WRITE FAILED for admin ${entry.action} (${(e as Error).message}); the action was not undone`);
    return false;
  }
}

/** Parse one line; anything that is not a well-formed entry (a torn write, hand edits) is skipped. Output is rebuilt field by field. */
function parse(line: string): AdminAuditEntry | null {
  if (!line.trim()) return null;
  try {
    const o = JSON.parse(line);
    if (!o || typeof o.id !== "string" || typeof o.at !== "string" || typeof o.actor !== "string" || typeof o.action !== "string") return null;
    return {
      id: o.id,
      at: o.at,
      actor: clip(o.actor, MAX_ID),
      actorEmail: typeof o.actorEmail === "string" ? clip(o.actorEmail, MAX_EMAIL) : null,
      action: clip(o.action, 40),
      workspaceId: typeof o.workspaceId === "string" ? clip(o.workspaceId, MAX_ID) : null,
      seatId: typeof o.seatId === "string" ? clip(o.seatId, MAX_ID) : null,
      detail: cleanDetail(o.detail),
    };
  } catch {
    return null;
  }
}

export const MAX_AUDIT_LIMIT = 200;
export const DEFAULT_AUDIT_LIMIT = 50;

export interface AuditPage { entries: AdminAuditEntry[]; next: string | null; limit: number }

/**
 * Newest first. `before` is an entry id (the `next` of the previous page): only older entries are returned. Files are
 * read newest to oldest and reading stops as soon as the page is full.
 */
export function readAdminAudit(opts: { limit?: number; before?: string | null } = {}): AuditPage {
  const limit = Math.max(1, Math.min(MAX_AUDIT_LIMIT, Math.floor(opts.limit ?? DEFAULT_AUDIT_LIMIT) || DEFAULT_AUDIT_LIMIT));
  const before = opts.before || null;
  const out: AdminAuditEntry[] = [];
  let more = false;
  const paths = [file(), ...Array.from({ length: keepFiles() - 1 }, (_, i) => rotated(i + 1))];
  outer: for (const p of paths) {
    let text: string;
    try { text = readFileSync(p, "utf8"); } catch { continue; }
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const e = parse(lines[i]!);
      if (!e || (before !== null && e.id >= before)) continue;
      if (out.length === limit) { more = true; break outer; }
      out.push(e);
    }
  }
  return { entries: out, next: more && out.length ? out[out.length - 1]!.id : null, limit };
}

/** Test seam: forget the in-process id counter. */
export function resetAdminAuditClock() { lastMs = 0; counter = 0; seededFor = null; }
