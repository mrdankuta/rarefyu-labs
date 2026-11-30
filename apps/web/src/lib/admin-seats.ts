/**
 * Pure helpers and the API client for the dashboard's seat management (/api/dash/seats*). No DOM, no state.
 *
 * SECRECY: a model key only ever exists in the request body of createSeats / rotateSeatKey. Nothing here returns, stores
 * or formats one: parse errors name a line number, failures are fixed sentences (plus the server's own message for a
 * validation error, which the server builds without the key), and nothing is written to storage or a URL.
 */

export const MAX_SEATS = 500;
export const MAX_LABEL_LEN = 80;
export const MIN_KEY_LEN = 8;
export const MAX_KEY_LEN = 512;
export const MAX_TTL_DAYS = 60;

// eslint-disable-next-line no-control-regex
const CONTROL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f" + String.fromCharCode(0x2028, 0x2029, 0x202a) + "-" + String.fromCharCode(0x202e, 0x2066) + "-" + String.fromCharCode(0x2069) + "]");
const KEY_SHAPE = /^[!-~]+$/;

export const daysToMinutes = (d: number) => Math.round(d * 1440);
export const statusWord = (s: string) => (s === "revoked" ? "Revoked" : s === "expired" ? "Expired" : "Active");

export type KeyCheck = { ok: true } | { ok: false; message: string };
/** The server's key rules, so a typo is caught before anything is sent. Messages never contain the key. */
export function checkKey(key: string): KeyCheck {
  if (!key) return { ok: false, message: "Enter the key." };
  if (key.length < MIN_KEY_LEN) return { ok: false, message: `A key is at least ${MIN_KEY_LEN} characters.` };
  if (key.length > MAX_KEY_LEN) return { ok: false, message: `A key is at most ${MAX_KEY_LEN} characters.` };
  if (!KEY_SHAPE.test(key)) return { ok: false, message: "A key has no spaces, line breaks or control characters (check for a stray space at the end)." };
  return { ok: true };
}

export interface LineError { line: number; message: string }
const logicalLines = (text: string) =>
  text.replace(/^﻿/, "").split(/\r\n|\n|\r/).map((raw, i) => ({ n: i + 1, text: raw.trim() })).filter((l) => l.text && !l.text.startsWith("#"));

function labelProblem(label: string): string | null {
  if (!label) return "the label is empty";
  if (label.length > MAX_LABEL_LEN) return `the label is longer than ${MAX_LABEL_LEN} characters`;
  if (CONTROL.test(label)) return "the label has a control character";
  return null;
}

/** `label,key` per line, the format of scripts/seats.ts (split at the LAST comma, so a label may contain commas). */
export function parseKeyedLines(text: string): { rows: { label: string; key: string }[]; errors: LineError[] } {
  const rows: { label: string; key: string }[] = [];
  const errors: LineError[] = [];
  const seen = new Set<string>();
  const lines = logicalLines(text);
  if (lines.length > MAX_SEATS) errors.push({ line: 0, message: `at most ${MAX_SEATS} seats at a time` });
  for (const { n, text: l } of lines) {
    const at = l.lastIndexOf(",");
    if (at < 1) { errors.push({ line: n, message: "expected label,key" }); continue; }
    const label = l.slice(0, at).trim();
    const key = l.slice(at + 1).trim();
    const p = labelProblem(label);
    if (p) { errors.push({ line: n, message: p }); continue; }
    const k = checkKey(key);
    if (!k.ok) { errors.push({ line: n, message: k.message }); continue; }
    if (seen.has(label.toLowerCase())) { errors.push({ line: n, message: "duplicate label" }); continue; }
    seen.add(label.toLowerCase());
    rows.push({ label, key });
  }
  return { rows, errors };
}

/** One label per line (commas are part of the label); for the "one shared key" mode. */
export function parseLabelLines(text: string): { rows: string[]; errors: LineError[] } {
  const rows: string[] = [];
  const errors: LineError[] = [];
  const seen = new Set<string>();
  const lines = logicalLines(text);
  if (lines.length > MAX_SEATS) errors.push({ line: 0, message: `at most ${MAX_SEATS} seats at a time` });
  for (const { n, text: label } of lines) {
    const p = labelProblem(label);
    if (p) { errors.push({ line: n, message: p }); continue; }
    if (seen.has(label.toLowerCase())) { errors.push({ line: n, message: "duplicate label" }); continue; }
    seen.add(label.toLowerCase());
    rows.push(label);
  }
  return { rows, errors };
}

/** One CSV cell. A leading = + - @ tab or CR would be run as a formula by Excel / Sheets: it is defused with a leading apostrophe. */
export function csvCell(s: string): string {
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
/** `label,code` lines (what scripts/seats.ts prints), ready to copy or download. */
export const codesCsv = (seats: { label: string; code: string }[]) => seats.map((s) => `${csvCell(s.label)},${csvCell(s.code)}`).join("\n") + "\n";

export interface SeatRow {
  id: string; label: string; code: string; status: "active" | "expired" | "revoked"; createdAt: string; expiresAt: string;
  revokedAt: string | null; batch?: string; inUse: boolean; workspaceId: string | null;
}
export interface SeatDefaults { ttlMin: number; maxTtlMin: number; maxPerCall: number }
export interface IssuedSeat { id: string; code: string; label: string; expiresAt: string; batch?: string }

export type Failure = { ok: false; kind: "signin" | "forbidden" | "limited" | "invalid" | "missing" | "conflict" | "audit" | "server" | "network"; message: string };

async function failure(res: Response, what: string): Promise<Failure> {
  const b = (await res.json().catch(() => ({}))) as { code?: string; error?: unknown };
  const code = typeof b.code === "string" ? b.code : "";
  if (res.status === 401) return { ok: false, kind: "signin", message: "Your session ended. Sign in again." };
  if (res.status === 403) return { ok: false, kind: "forbidden", message: "Refused (403). This account may no longer be an administrator, or the page was opened from another site." };
  if (res.status === 404) return { ok: false, kind: "missing", message: "That seat no longer exists. Refresh the list." };
  if (res.status === 409) return { ok: false, kind: "conflict", message: code === "seat_revoked" ? "This seat is revoked. A revoked class code is never brought back." : "The request conflicts with the current state. Refresh and try again." };
  if (res.status === 413) return { ok: false, kind: "invalid", message: "That is too much to send at once. Create fewer seats per batch." };
  if (res.status === 429) {
    const s = Number(res.headers.get("retry-after"));
    return { ok: false, kind: "limited", message: `Too many requests. ${Number.isFinite(s) && s > 0 ? `Try again in ${Math.ceil(s)} seconds.` : "Wait a moment and try again."}` };
  }
  // The server builds validation messages from fixed text and row numbers (never from a key), so showing it is safe.
  if (res.status === 400 && typeof b.error === "string") return { ok: false, kind: "invalid", message: b.error.slice(0, 300) };
  if (code === "audit_unavailable") return { ok: false, kind: "audit", message: `The audit log could not be written, so ${what} was not done. Check disk space on the data volume.` };
  if (code === "seat_backend_unavailable") return { ok: false, kind: "server", message: "The seat store did not answer. Check the list before trying again." };
  return { ok: false, kind: "server", message: `The server answered ${res.status}. ${what[0]!.toUpperCase()}${what.slice(1)} may not have happened; check the list and try again.` };
}
const NETWORK = (what: string): Failure => ({ ok: false, kind: "network", message: `Could not reach the server. ${what[0]!.toUpperCase()}${what.slice(1)} did not happen that we know of; check the list and try again.` });

async function send(f: typeof fetch, url: string, method: "GET" | "POST", body: unknown): Promise<Response | null> {
  try {
    return await f(url, { method, headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  } catch {
    return null;
  }
}

export async function listSeats(f: typeof fetch = fetch): Promise<{ ok: true; seats: SeatRow[]; defaults: SeatDefaults } | Failure> {
  const r = await send(f, "/api/dash/seats", "GET", undefined);
  if (!r) return NETWORK("the list");
  if (!r.ok) return failure(r, "loading the list");
  const b = (await r.json().catch(() => ({}))) as { seats?: SeatRow[]; defaults?: SeatDefaults };
  return { ok: true, seats: b.seats ?? [], defaults: b.defaults ?? { ttlMin: 1440, maxTtlMin: MAX_TTL_DAYS * 1440, maxPerCall: MAX_SEATS } };
}

export interface CreateInput { seats: { label: string; key?: string }[]; sharedKey?: string; expiresInMin?: number }
export async function createSeats(input: CreateInput, f: typeof fetch = fetch): Promise<{ ok: true; batch: string; seats: IssuedSeat[] } | Failure> {
  const r = await send(f, "/api/dash/seats", "POST", input);
  if (!r) return NETWORK("creating the seats");
  if (!r.ok) return failure(r, "creating the seats");
  const b = (await r.json().catch(() => ({}))) as { batch?: string; seats?: IssuedSeat[] };
  return { ok: true, batch: String(b.batch ?? ""), seats: b.seats ?? [] };
}

export async function revokeSeat(id: string, f: typeof fetch = fetch): Promise<{ ok: true; already: boolean; workspaceEnded: boolean } | Failure> {
  const r = await send(f, `/api/dash/seats/${encodeURIComponent(id)}/revoke`, "POST", {});
  if (!r) return NETWORK("the revoke");
  if (!r.ok) return failure(r, "the revoke");
  const b = (await r.json().catch(() => ({}))) as { already?: boolean; workspaceEnded?: boolean };
  return { ok: true, already: b.already === true, workspaceEnded: b.workspaceEnded === true };
}

export async function revealSeatCode(id: string, f: typeof fetch = fetch): Promise<{ ok: true; code: string; label: string } | Failure> {
  const r = await send(f, `/api/dash/seats/${encodeURIComponent(id)}/reveal`, "POST", {});
  if (!r) return NETWORK("showing the code");
  if (!r.ok) return failure(r, "showing the code");
  const b = (await r.json().catch(() => ({}))) as { code?: string; label?: string };
  return { ok: true, code: String(b.code ?? ""), label: String(b.label ?? "") };
}

export async function setSeatExpiry(id: string, expiresInMin: number, f: typeof fetch = fetch): Promise<{ ok: true; expiresAt: string } | Failure> {
  const r = await send(f, `/api/dash/seats/${encodeURIComponent(id)}/expiry`, "POST", { expiresInMin });
  if (!r) return NETWORK("the expiry change");
  if (!r.ok) return failure(r, "the expiry change");
  return { ok: true, expiresAt: String(((await r.json().catch(() => ({}))) as { expiresAt?: string }).expiresAt ?? "") };
}

export type Applied = "live" | "next-start" | "no-workspace";
export async function rotateSeatKey(id: string, key: string, f: typeof fetch = fetch): Promise<{ ok: true; applied: Applied } | Failure> {
  const r = await send(f, `/api/dash/seats/${encodeURIComponent(id)}/key`, "POST", { key });
  if (!r) return NETWORK("replacing the key");
  if (!r.ok) return failure(r, "replacing the key");
  const a = ((await r.json().catch(() => ({}))) as { applied?: Applied }).applied;
  return { ok: true, applied: a === "live" || a === "no-workspace" ? a : "next-start" };
}
