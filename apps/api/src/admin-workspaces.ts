import { createHash } from "node:crypto";
import { listEnded, MAX_ENDED } from "./ended-workspaces";
import { getAllPlaygroundIds, getPlayground, type PlaygroundRecord } from "./playgrounds";
import { previewActive } from "./preview-start";
import { listSeats } from "./seats";

/**
 * The admin workspace table's data (#72). Everything a client sees is built FIELD BY FIELD in `project()`: the internal
 * record (owner key, seat id's code and key, layout, rotated session ids, terminal URLs...) is never spread, so a new
 * field added to PlaygroundRecord cannot reach an admin screen by accident. tests/admin-workspaces.test.ts plants
 * secrets on a record and fails if any appears in a response.
 *
 * Polling must stay cheap on a 1 vCPU box: one pass over the in-memory records, one cached seat listing, one cached
 * batched email lookup. No per-row driver or docker calls (container stats are the detail view's job, #75).
 */
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 200;
const STATUSES = ["creating", "active", "sleeping", "destroyed", "lost"] as const;
const SORTS = ["status", "owner", "seat", "lesson", "age", "expires", "idle", "activity", "created"] as const;
type Sort = (typeof SORTS)[number];

export interface AdminWorkspace {
  id: string;
  status: (typeof STATUSES)[number];
  owner: { kind: "user" | "seat" | "anonymous"; email: string | null; ref: string };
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

export interface AdminList {
  workspaces: AdminWorkspace[];
  total: number;
  limit: number;
  offset: number;
  includeEnded: boolean;
  endedCap: number;
  now: string;
  facets: { statuses: string[]; lessons: string[]; seats: { id: string; label: string | null }[] };
}

// --- Owner email (cached, batched) and seat labels (cached) ---
export type EmailResolver = (userIds: string[]) => Promise<Map<string, string>>;
let resolver: EmailResolver | null = null;
/** Test seam: replace the lookup of user emails (production asks the auth database). */
export function setOwnerEmailResolver(r: EmailResolver | null) { resolver = r; clearAdminWorkspaceCaches(); }

const EMAIL_TTL_MS = 60_000;
const SEAT_TTL_MS = 15_000;
const MAX_CACHE = 1000;
const emailCache = new Map<string, { email: string | null; at: number }>();
let seatCache: { at: number; byId: Map<string, string> } | null = null;
export function clearAdminWorkspaceCaches() { emailCache.clear(); seatCache = null; }

async function defaultResolver(ids: string[]): Promise<Map<string, string>> {
  if (!process.env.POSTGRES_URL) return new Map();
  try {
    const { userEmailsById } = await import("@rarefyu/auth");
    return await userEmailsById(ids);
  } catch { return new Map(); }
}

async function emailsFor(userIds: string[], now: number): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const need: string[] = [];
  for (const id of new Set(userIds)) {
    const c = emailCache.get(id);
    if (c && now - c.at < EMAIL_TTL_MS) out.set(id, c.email);
    else need.push(id);
  }
  if (need.length) {
    let found = new Map<string, string>();
    try { found = await (resolver ?? defaultResolver)(need); } catch { /* degrade to no email */ }
    if (emailCache.size > MAX_CACHE) emailCache.clear();
    for (const id of need) {
      const email = found.get(id)?.toLowerCase() ?? null;
      emailCache.set(id, { email, at: now });
      out.set(id, email);
    }
  }
  return out;
}

async function seatLabels(now: number): Promise<Map<string, string>> {
  if (seatCache && now - seatCache.at < SEAT_TTL_MS) return seatCache.byId;
  try {
    const byId = new Map((await listSeats()).map((s) => [s.id, s.label] as const)); // label only: never code, never key
    seatCache = { at: now, byId };
    return byId;
  } catch {
    return seatCache?.byId ?? new Map(); // seat backend down: rows still list, without labels
  }
}

/** A short stable handle for an owner: tells two owners apart without revealing the IP or cookie it is derived from. */
const ownerRef = (ownerKey: string) => createHash("sha256").update(ownerKey).digest("hex").slice(0, 8);
const kindOf = (rec: PlaygroundRecord): AdminWorkspace["owner"]["kind"] => (rec.userId ? "user" : rec.ownerKey.startsWith("seat:") ? "seat" : "anonymous");

export interface Deps {
  agentActive: (id: string) => boolean;
}
let deps: Deps = { agentActive: () => false };
/** Wired once by app.ts (the AgentServers instance lives there). */
export function configureAdminWorkspaces(d: Deps) { deps = d; }

/** THE allowlist. Add a field here on purpose or not at all. */
function project(rec: PlaygroundRecord, endedAt: number | null, now: number, emails: Map<string, string | null>, labels: Map<string, string>): AdminWorkspace {
  const created = Date.parse(rec.createdAt);
  const ended = endedAt !== null;
  const expires = rec.expiresAt ? Date.parse(rec.expiresAt) : NaN;
  return {
    id: rec.id,
    status: rec.lostReason ? "lost" : rec.status,
    owner: { kind: kindOf(rec), email: rec.userId ? (emails.get(rec.userId) ?? null) : null, ref: ownerRef(rec.ownerKey) },
    seat: rec.seatId ? { id: rec.seatId, label: labels.get(rec.seatId) ?? null } : null,
    lessonId: rec.track ?? null,
    labId: rec.labId,
    createdAt: rec.createdAt,
    lastSeenAt: rec.lastSeenAt,
    ageSec: Math.max(0, Math.round(((ended ? endedAt : now) - created) / 1000)),
    expiresInSec: ended || Number.isNaN(expires) ? null : Math.round((expires - now) / 1000),
    idleSec: ended ? null : Math.max(0, Math.round((now - Date.parse(rec.lastSeenAt)) / 1000)),
    warned: rec.warned,
    lostReason: rec.lostReason ?? null,
    endedAt: ended ? new Date(endedAt).toISOString() : null,
    previewActive: !ended && previewActive(rec.id),
    agentActive: !ended && deps.agentActive(rec.id),
  };
}

export class BadQuery extends Error {}

function intParam(v: string | null, name: string, def: number, min: number, max: number): number {
  if (v === null || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new BadQuery(`${name} must be an integer >= ${min}`);
  return Math.min(n, max);
}

const SORT_KEY: Record<Sort, (w: AdminWorkspace) => string | number> = {
  status: (w) => w.status,
  owner: (w) => (w.owner.email ?? w.owner.ref).toLowerCase(),
  seat: (w) => (w.seat?.label ?? "\uffff").toLowerCase(), // rows without one sort last
  lesson: (w) => (w.lessonId ?? "\uffff").toLowerCase(),
  age: (w) => w.ageSec,
  expires: (w) => w.expiresInSec ?? Number.POSITIVE_INFINITY,
  idle: (w) => w.idleSec ?? -1,
  activity: (w) => Date.parse(w.lastSeenAt),
  created: (w) => Date.parse(w.createdAt),
};

export async function listAdminWorkspaces(q: URLSearchParams, now = Date.now()): Promise<AdminList> {
  const statuses = (q.get("status") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const s of statuses) if (!(STATUSES as readonly string[]).includes(s)) throw new BadQuery(`unknown status "${s}"`);
  const sort = (q.get("sort") ?? "created") as Sort;
  if (!SORTS.includes(sort)) throw new BadQuery(`sort must be one of ${SORTS.join(", ")}`);
  const dir = q.get("dir") ?? (sort === "created" || sort === "age" ? "desc" : "asc");
  if (dir !== "asc" && dir !== "desc") throw new BadQuery("dir must be asc or desc");
  const limit = intParam(q.get("limit"), "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
  const offset = intParam(q.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  const includeEnded = ["ended", "1", "true"].includes(q.get("include") ?? "");
  const lesson = q.get("lesson")?.trim() || null;
  const seat = q.get("seat")?.trim() || null;
  const needle = (q.get("q") ?? "").trim().toLowerCase().slice(0, 200);

  const source: { rec: PlaygroundRecord; endedAt: number | null }[] = [];
  for (const id of getAllPlaygroundIds()) {
    const rec = getPlayground(id);
    if (rec && rec.status !== "destroyed") source.push({ rec, endedAt: null });
  }
  if (includeEnded) for (const e of listEnded()) source.push({ rec: e.rec, endedAt: e.endedAt });

  const userIds = source.flatMap((s) => (s.rec.userId ? [s.rec.userId] : []));
  const [emails, labels] = await Promise.all([emailsFor(userIds, now), source.some((s) => s.rec.seatId) ? seatLabels(now) : Promise.resolve(new Map<string, string>())]);
  const all = source.map((s) => project(s.rec, s.endedAt, now, emails, labels));

  const facets = {
    statuses: [...new Set(all.map((w) => w.status))].sort(),
    lessons: [...new Set(all.flatMap((w) => (w.lessonId ? [w.lessonId] : [])))].sort(),
    seats: [...new Map(all.flatMap((w) => (w.seat ? [[w.seat.id, w.seat] as const] : []))).values()].sort((a, b) => (a.label ?? a.id).localeCompare(b.label ?? b.id)),
  };

  const matched = all.filter((w) => {
    if (statuses.length && !statuses.includes(w.status)) return false;
    if (lesson && w.lessonId !== lesson) return false;
    if (seat && w.seat?.id !== seat) return false;
    if (needle && !(w.id.toLowerCase().includes(needle) || (w.owner.email ?? "").includes(needle) || (w.seat?.label ?? "").toLowerCase().includes(needle))) return false;
    return true;
  });
  const key = SORT_KEY[sort];
  const sign = dir === "asc" ? 1 : -1;
  matched.sort((a, b) => {
    const x = key(a), y = key(b);
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c !== 0 ? c * sign : a.id < b.id ? -1 : 1; // stable: ties break on id so rows do not jump between polls
  });

  return { workspaces: matched.slice(offset, offset + limit), total: matched.length, limit, offset, includeEnded, endedCap: MAX_ENDED, now: new Date(now).toISOString(), facets };
}
