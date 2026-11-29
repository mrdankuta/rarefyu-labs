import { createHmac, randomBytes } from "node:crypto";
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
  ageSec: number | null;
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
let seatInflight: Promise<Map<string, string>> | null = null;
let seatFailedAt = 0;
export function clearAdminWorkspaceCaches() { emailCache.clear(); emailInflight.clear(); seatCache = null; seatInflight = null; seatFailedAt = 0; }

async function defaultResolver(ids: string[]): Promise<Map<string, string>> {
  if (!process.env.POSTGRES_URL) return new Map();
  const { userEmailsById } = await import("@rarefyu/auth");
  return await userEmailsById(ids); // a thrown error means "do not cache this answer" (see emailsFor)
}

/** Lookups in flight, by user id: two admin tabs polling at the same moment share one query, not one each. */
const emailInflight = new Map<string, Promise<Map<string, string>>>();

async function emailsFor(userIds: string[], now: number): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const need: string[] = [];
  for (const id of new Set(userIds)) {
    const c = emailCache.get(id);
    if (c && now - c.at < EMAIL_TTL_MS) out.set(id, c.email);
    else need.push(id);
  }
  const waiting: Promise<void>[] = [];
  const fresh = need.filter((id) => !emailInflight.has(id));
  if (fresh.length) {
    const p = (async () => (resolver ?? defaultResolver)(fresh))();
    for (const id of fresh) emailInflight.set(id, p);
    p.then(
      (found) => {
        if (emailCache.size > MAX_CACHE) emailCache.clear();
        for (const id of fresh) emailCache.set(id, { email: found.get(id)?.toLowerCase() ?? null, at: Date.now() });
      },
      () => { /* auth database unreachable: rows show without email; NOT cached, so the next poll retries */ },
    ).finally(() => { for (const id of fresh) emailInflight.delete(id); });
  }
  for (const id of need) {
    const p = emailInflight.get(id);
    if (p) waiting.push(p.then(() => undefined, () => undefined));
  }
  await Promise.all(waiting);
  for (const id of need) out.set(id, emailCache.get(id)?.email ?? null);
  return out;
}

/** Seat labels, at most one backend call per SEAT_TTL_MS however many tabs poll; a failing backend is not retried per poll either. */
async function seatLabels(now: number): Promise<Map<string, string>> {
  if (seatCache && now - seatCache.at < SEAT_TTL_MS) return seatCache.byId;
  if (seatInflight) return seatInflight;
  if (now - seatFailedAt < SEAT_TTL_MS) return seatCache?.byId ?? new Map();
  seatInflight = (async () => {
    try {
      const byId = new Map((await listSeats()).map((s) => [s.id, s.label] as const)); // label only: never code, never key
      seatCache = { at: now, byId };
      return byId;
    } catch {
      seatFailedAt = now;
      return seatCache?.byId ?? new Map<string, string>(); // seat backend down: rows still list, without labels
    } finally {
      seatInflight = null;
    }
  })();
  return seatInflight;
}

/** A short stable handle for an owner: tells two owners apart without revealing the IP or cookie it is derived from. */
/** Keyed with a per-process secret: a bare sha256 of an IPv4 address could be brute-forced back to the IP. Stable while the API runs. */
const REF_KEY = randomBytes(32);
const ownerRef = (ownerKey: string | undefined) => createHmac("sha256", REF_KEY).update(String(ownerKey ?? "")).digest("hex").slice(0, 8);
const kindOf = (rec: PlaygroundRecord): AdminWorkspace["owner"]["kind"] => (rec.userId ? "user" : String(rec.ownerKey ?? "").startsWith("seat:") ? "seat" : "anonymous");

/** Student-chosen strings (labId, a lesson slug, a lost reason...) are bounded so one huge value cannot bloat every poll. */
export const MAX_FIELD = 120;
const clip = (v: unknown): string => { const s = String(v ?? ""); return s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD)}…` : s; };
const clipN = (v: unknown): string | null => (v === undefined || v === null || v === "" ? null : clip(v));
/** Seconds between two instants, or null when either is not a real date (legacy or hand-edited records). */
const secBetween = (to: number, fromIso: unknown): number | null => { const f = Date.parse(String(fromIso)); const n = Math.round((to - f) / 1000); return Number.isFinite(n) ? Math.max(0, n) : null; };

export interface Deps {
  agentActive: (id: string) => boolean;
}
let deps: Deps = { agentActive: () => false };
/** Wired once by app.ts (the AgentServers instance lives there). */
export function configureAdminWorkspaces(d: Deps) { deps = d; }

/** THE allowlist. Add a field here on purpose or not at all. */
function project(rec: PlaygroundRecord, endedAt: number | null, now: number, emails: Map<string, string | null>, labels: Map<string, string>): AdminWorkspace {
  const ended = endedAt !== null;
  const expires = rec.expiresAt ? Date.parse(rec.expiresAt) : NaN;
  const live = !ended && rec.status === "active"; // a sleeping or creating workspace is not "seen" with a preview or agent
  return {
    id: clip(rec.id),
    status: rec.lostReason ? "lost" : rec.status,
    owner: { kind: kindOf(rec), email: rec.userId ? clipN(emails.get(rec.userId)) : null, ref: ownerRef(rec.ownerKey) },
    seat: rec.seatId ? { id: clip(rec.seatId), label: labels.has(rec.seatId) ? clip(labels.get(rec.seatId)) : null } : null,
    lessonId: clipN(rec.track),
    labId: clip(rec.labId),
    createdAt: clip(rec.createdAt),
    lastSeenAt: clip(rec.lastSeenAt),
    ageSec: secBetween(ended ? endedAt : now, rec.createdAt),
    expiresInSec: ended || !Number.isFinite(expires) ? null : Math.round((expires - now) / 1000),
    idleSec: ended ? null : secBetween(now, rec.lastSeenAt),
    warned: rec.warned === true,
    lostReason: clipN(rec.lostReason),
    endedAt: ended ? new Date(endedAt).toISOString() : null,
    previewActive: live && previewActive(rec.id, now),
    agentActive: live && deps.agentActive(rec.id),
  };
}

/** One workspace through the SAME projection as the table rows (#75 detail), live or ended; null when this API never held the id. */
export async function projectAdminWorkspace(id: string, now = Date.now()): Promise<{ workspace: AdminWorkspace; ended: boolean; rec: PlaygroundRecord } | null> {
  let rec = getPlayground(id);
  let endedAt: number | null = null;
  if (!rec || rec.status === "destroyed") {
    const e = listEnded().find((x) => x.rec.id === id);
    if (!e) return null;
    rec = e.rec;
    endedAt = e.endedAt;
  }
  const [emails, labels] = await Promise.all([emailsFor(rec.userId ? [rec.userId] : [], now), rec.seatId ? seatLabels(now) : Promise.resolve(new Map<string, string>())]);
  return { workspace: project(rec, endedAt, now, emails, labels), ended: endedAt !== null, rec };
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
  age: (w) => w.ageSec ?? -1,
  expires: (w) => w.expiresInSec ?? Number.POSITIVE_INFINITY,
  idle: (w) => w.idleSec ?? -1,
  activity: (w) => Date.parse(w.lastSeenAt) || 0,
  created: (w) => Date.parse(w.createdAt) || 0,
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
    if (needle && !(w.id.toLowerCase().includes(needle) || (w.owner.email ?? "").includes(needle) || w.owner.ref.includes(needle) || (w.seat?.label ?? "").toLowerCase().includes(needle))) return false;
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
