/** Pure helpers for the admin workspace table (#72): the query it sends, sort state, and how values are shown. */

export interface AdminOwner { kind: "user" | "seat" | "anonymous"; email: string | null; ref: string }
export interface AdminRow {
  id: string;
  status: string;
  owner: AdminOwner;
  seat: { id: string; label: string | null } | null;
  lessonId: string | null;
  labId: string;
  createdAt: string;
  lastSeenAt: string;
  ageSec: number;
  expiresInSec: number | null;
  idleSec: number | null;
  warned: boolean;
  lostReason: string | null;
  endedAt: string | null;
  previewActive: boolean;
  agentActive: boolean;
}
export interface AdminListResponse {
  workspaces: AdminRow[];
  total: number;
  limit: number;
  offset: number;
  includeEnded: boolean;
  endedCap: number;
  now: string;
  facets: { statuses: string[]; lessons: string[]; seats: { id: string; label: string | null }[] };
}

export type SortKey = "status" | "owner" | "seat" | "lesson" | "age" | "expires" | "idle" | "activity" | "created";
export interface View {
  status: string;
  lesson: string;
  seat: string;
  q: string;
  includeEnded: boolean;
  sort: SortKey;
  dir: "asc" | "desc";
  offset: number;
}
export const PAGE_SIZE = 50;
export const STATUS_OPTIONS = ["creating", "active", "sleeping", "lost", "destroyed"] as const;
export const DEFAULT_VIEW: View = { status: "", lesson: "", seat: "", q: "", includeEnded: false, sort: "created", dir: "desc", offset: 0 };

export function buildQuery(v: View): string {
  const p = new URLSearchParams();
  if (v.status) p.set("status", v.status);
  if (v.lesson) p.set("lesson", v.lesson);
  if (v.seat) p.set("seat", v.seat);
  if (v.q.trim()) p.set("q", v.q.trim());
  if (v.includeEnded) p.set("include", "ended");
  p.set("sort", v.sort);
  p.set("dir", v.dir);
  p.set("limit", String(PAGE_SIZE));
  p.set("offset", String(v.offset));
  return p.toString();
}

const NUMERIC: SortKey[] = ["age", "expires", "idle", "activity", "created"];

/** Clicking the active column flips it; a new column starts at its natural direction (numbers/times: biggest first). */
export function nextSort(v: View, key: SortKey): View {
  if (v.sort === key) return { ...v, dir: v.dir === "asc" ? "desc" : "asc", offset: 0 };
  return { ...v, sort: key, dir: NUMERIC.includes(key) ? "desc" : "asc", offset: 0 };
}
export const ariaSort = (v: View, key: SortKey): "ascending" | "descending" | "none" =>
  v.sort !== key ? "none" : v.dir === "asc" ? "ascending" : "descending";

export function fmtDuration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "—";
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (s < 3600) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(s / 3600);
  if (s < 86_400) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(s / 86_400);
  return h % 24 ? `${d}d ${h % 24}h` : `${d}d`;
}
export function fmtExpiry(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return "—";
  return sec <= 0 ? "expired" : `in ${fmtDuration(sec)}`;
}
export function ownerLabel(o: AdminOwner): string {
  if (o.kind === "user" && o.email) return o.email;
  return `${o.kind === "anonymous" ? "anon" : o.kind}·${o.ref}`;
}

/** Delay before the next poll: 5s while healthy; doubles per consecutive failure, capped at 60s. */
export function pollDelay(failures: number): number {
  return failures <= 0 ? 5000 : Math.min(60_000, 5000 * 2 ** failures);
}
