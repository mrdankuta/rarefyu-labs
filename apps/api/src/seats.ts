/**
 * Class seats: one code per student, mapped server-side to that student's model key
 * (e.g. an OpenCode Go key). The key never leaves the server except into the
 * student's own workspace home; admin listings show codes, never keys.
 *
 * Two backends, picked by env:
 *   CONVEX_URL set → Convex (the class backend; see /convex). Students' containers need
 *                    only the URL (redeem takes just a code); admin calls also need
 *                    CONVEX_ADMIN_SECRET.
 *   otherwise      → JSON file (mode 0600) under DATA_DIR (dev / single host)
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface Seat {
  id: string;
  code: string;
  label: string;
  /** The model key. Emptied when the seat is revoked: nothing is left to leak from the seat store. */
  key: string;
  createdAt: string;
  /** ISO time after which the class code is dead. Absolute: activity never extends it. */
  expiresAt: string;
  /** Set when the instructor revoked the seat. Revoked stays revoked (a code is never un-revoked). */
  revokedAt?: string;
  /** Everything one add call issued shares a batch, so a class can be revoked in one go. */
  batch?: string;
}

export type SeatStatus = "active" | "expired" | "revoked";
export type SeatState = SeatStatus | "unknown";

/** Default lifetime of a class code: one day (a class day plus slack). SEAT_CODE_TTL_MIN overrides. Not the workspace TTL (SEAT_TTL_MIN). */
export const DEFAULT_SEAT_CODE_TTL_MIN = 1440;
export const MAX_SEAT_CODE_TTL_MIN = 60 * 24 * 60; // 60 days
export function seatCodeTtlMin(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.SEAT_CODE_TTL_MIN ?? DEFAULT_SEAT_CODE_TTL_MIN);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_SEAT_CODE_TTL_MIN) : DEFAULT_SEAT_CODE_TTL_MIN;
}

/** Status of a seat at `now`: revoked beats expired. */
export function seatStatus(s: Pick<Seat, "expiresAt" | "revokedAt">, now = Date.now()): SeatStatus {
  if (s.revokedAt) return "revoked";
  return Date.parse(s.expiresAt) <= now ? "expired" : "active";
}

// No 0/O/1/I/L: codes get read aloud and typed by hand.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

const file = () => process.env.SEATS_FILE ?? `${process.env.DATA_DIR ?? "/tmp/labs-data"}/seats.json`;

const seats = new Map<string, Seat>(); // id -> seat
const byCode = new Map<string, string>(); // normalised code -> id
let loaded: string | null = null;

export const normalizeCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

function genCode(): string {
  for (;;) {
    const b = crypto.getRandomValues(new Uint8Array(8));
    const raw = [...b].map((x) => ALPHABET[x % ALPHABET.length]).join("");
    if (!byCode.has(raw)) return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  }
}

function load() {
  const f = file();
  if (loaded === f) return;
  seats.clear();
  byCode.clear();
  validity.clear();
  loaded = f;
  if (!existsSync(f)) return;
  for (const s of JSON.parse(readFileSync(f, "utf8")) as Seat[]) {
    // Seats written before expiry existed get one counted from their creation, so old codes do not live forever.
    // (A row with no usable creation time counts from now rather than breaking the whole store.)
    const created = Date.parse(s.createdAt);
    s.expiresAt ??= new Date((Number.isFinite(created) ? created : Date.now()) + seatCodeTtlMin() * 60_000).toISOString();
    seats.set(s.id, s);
    byCode.set(normalizeCode(s.code), s.id);
  }
}

function save() {
  const f = file();
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  writeFileSync(tmp, JSON.stringify([...seats.values()], null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
}

function fileAdd(input: { label: string; key: string }[], expiresAt: string, batch: string): Seat[] {
  load();
  const made = input.map(({ label, key }) => {
    const seat: Seat = { id: crypto.randomUUID(), code: genCode(), label, key, createdAt: new Date().toISOString(), expiresAt, batch };
    seats.set(seat.id, seat);
    byCode.set(normalizeCode(seat.code), seat.id);
    return seat;
  });
  save();
  return made;
}

function fileFind(code: string): Seat | undefined {
  load();
  const id = byCode.get(normalizeCode(code));
  return id ? seats.get(id) : undefined;
}

function fileRevoke(match: (s: Seat) => boolean, now: string): string[] {
  load();
  const done: string[] = [];
  for (const s of seats.values()) {
    if (s.revokedAt || !match(s)) continue;
    s.revokedAt = now;
    s.key = "";
    done.push(s.id);
  }
  if (done.length) save();
  return done;
}

function fileSetExpiry(id: string, expiresAt: string): boolean {
  load();
  const s = seats.get(id);
  if (!s || s.revokedAt) return false;
  s.expiresAt = expiresAt;
  save();
  return true;
}

function fileSetKey(id: string, key: string): "ok" | "unknown" | "revoked" {
  load();
  const s = seats.get(id);
  if (!s) return "unknown";
  if (s.revokedAt) return "revoked";
  s.key = key;
  save();
  return "ok";
}

function fileGet(id: string): Seat | undefined {
  load();
  return seats.get(id);
}

function fileList(): Seat[] {
  load();
  return [...seats.values()];
}

function fileRemove(id: string): boolean {
  load();
  const s = seats.get(id);
  if (!s) return false;
  seats.delete(id);
  byCode.delete(normalizeCode(s.code));
  save();
  return true;
}


// --- Convex backend (plain HTTP API; no client dependency) ---

/** Too many wrong codes (backend throttle). */
export class SeatThrottled extends Error {}
/** Seat backend unreachable or misconfigured. */
export class SeatBackendError extends Error {}

const convexUrl = () => (process.env.CONVEX_URL ? process.env.CONVEX_URL.replace(/\/$/, "") : null);

async function convex<T>(kind: "query" | "mutation", path: string, args: Record<string, unknown>): Promise<T> {
  const base = convexUrl()!;
  let res: Response;
  try {
    res = await fetch(`${base}/api/${kind}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, args, format: "json" }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    throw new SeatBackendError(`seat backend unreachable: ${(e as Error).message}`);
  }
  const body: any = await res.json().catch(() => ({}));
  if (body.status !== "success") throw new SeatBackendError(`seat backend error: ${body.errorMessage ?? res.status}`);
  return body.value as T;
}
const secret = () => process.env.CONVEX_ADMIN_SECRET ?? "";

// --- Public API (async; backend chosen per call) ---

export async function addSeats(input: { label: string; key: string }[], opts: { expiresInMin?: number; batch?: string } = {}): Promise<Seat[]> {
  const expiresAt = new Date(Date.now() + (opts.expiresInMin ?? seatCodeTtlMin()) * 60_000).toISOString();
  const batch = opts.batch ?? crypto.randomUUID();
  if (!convexUrl()) return fileAdd(input, expiresAt, batch);
  const made = await convex<{ id: string; code: string; label: string }[]>("mutation", "seats:add", { secret: secret(), seats: input, expiresAt: Date.parse(expiresAt), batch });
  return made.map((m, i) => ({ ...m, key: input[i].key, createdAt: new Date().toISOString(), expiresAt, batch }));
}

export type Redeemed = { ok: true; seat: Seat } | { ok: false; reason: "unknown" | "expired" | "revoked" };

/**
 * Resolve a class code to its seat for a claim. Revoked and expired codes are refused with their reason.
 * Throws SeatThrottled / SeatBackendError on Convex.
 */
export async function redeemSeatCode(code: string, now = Date.now()): Promise<Redeemed> {
  if (!convexUrl()) {
    const s = fileFind(code);
    if (!s) return { ok: false, reason: "unknown" };
    const st = seatStatus(s, now);
    return st === "active" ? { ok: true, seat: s } : { ok: false, reason: st };
  }
  const r = await convex<
    | { ok: true; id: string; label: string; key: string; expiresAt: number }
    | { ok: false; reason: "throttled" | "unknown" | "expired" | "revoked" }
  >("mutation", "seats:redeem", { code });
  if (r.ok) return { ok: true, seat: { id: r.id, code: normalizeCode(code), label: r.label, key: r.key, createdAt: "", expiresAt: new Date(r.expiresAt).toISOString() } };
  if (r.reason === "throttled") throw new SeatThrottled("too many wrong codes");
  return { ok: false, reason: r.reason };
}

/** Resolve a class code to a usable seat, or undefined (unknown, expired or revoked). */
export async function findSeatByCode(code: string): Promise<Seat | undefined> {
  const r = await redeemSeatCode(code);
  return r.ok ? r.seat : undefined;
}

export async function getSeat(id: string): Promise<Seat | undefined> {
  if (!convexUrl()) return fileGet(id);
  const r = await convex<{ id: string; code: string; label: string; key: string; expiresAt: number; revokedAt?: number; batch?: string } | null>("query", "seats:get", { secret: secret(), id });
  return r ? { ...r, createdAt: "", expiresAt: new Date(r.expiresAt).toISOString(), revokedAt: r.revokedAt ? new Date(r.revokedAt).toISOString() : undefined } : undefined;
}

export type SeatListing = Omit<Seat, "key"> & { status: SeatStatus };

/** Every seat, including revoked and expired ones, never with its key. Codes are in full here: the HTTP layer masks them. */
export async function listSeats(): Promise<SeatListing[]> {
  const now = Date.now();
  if (!convexUrl()) return fileList().map(({ key: _k, ...rest }) => ({ ...rest, status: seatStatus(rest, now) }));
  const rows = await convex<{ id: string; code: string; label: string; createdAt: string; expiresAt: number; revokedAt?: number; batch?: string }[]>("query", "seats:list", { secret: secret() });
  return rows.map((r) => {
    const x = { ...r, expiresAt: new Date(r.expiresAt).toISOString(), revokedAt: r.revokedAt ? new Date(r.revokedAt).toISOString() : undefined };
    return { ...x, status: seatStatus(x, now) };
  });
}

/** Permanently delete a seat record (housekeeping and tests). Revoking is `revokeSeat`: it keeps the record so the listing can say so. */
export async function removeSeat(id: string): Promise<boolean> {
  validity.delete(id);
  if (!convexUrl()) return fileRemove(id);
  return convex<boolean>("mutation", "seats:remove", { secret: secret(), id });
}

/**
 * Revoke seats. Idempotent: already-revoked seats are left alone. The key is wiped from the record and the validity
 * cache entry is dropped in the same call, so the very next gate check sees the revocation (no cache window).
 * Returns the ids revoked now; `unknown` ids are simply not in the result.
 */
async function revokeWhere(args: { ids?: string[]; batch?: string; all?: boolean }): Promise<string[]> {
  const done = convexUrl()
    ? await convex<string[]>("mutation", "seats:revoke", { secret: secret(), ...args })
    : fileRevoke((s) => !!args.all || (args.ids?.includes(s.id) ?? false) || (!!args.batch && s.batch === args.batch), new Date().toISOString());
  validity.clear();
  return done;
}
export async function revokeSeat(id: string): Promise<"revoked" | "already" | "unknown"> {
  const before = await getSeat(id);
  if (!before) return "unknown";
  if (before.revokedAt) return "already";
  await revokeWhere({ ids: [id] });
  return "revoked";
}
export const revokeBatch = (batch: string) => revokeWhere({ batch });
export const revokeAllSeats = () => revokeWhere({ all: true });

/** Move a seat's expiry (shorten to end a class early, or extend). Not allowed once revoked. `at` is epoch ms. */
export async function setSeatExpiry(id: string, at: number): Promise<boolean> {
  const ok = convexUrl()
    ? await convex<boolean>("mutation", "seats:setExpiry", { secret: secret(), id, expiresAt: at })
    : fileSetExpiry(id, new Date(at).toISOString());
  validity.delete(id);
  return ok;
}

/**
 * Replace a seat's model key (rotation). The code stays the same. Unknown and revoked seats are refused (a revoked seat's key
 * stays wiped). Takes effect for NEW workspaces at once; an already running one needs the key pushed in (seat-rotate.ts).
 */
export async function setSeatKey(id: string, key: string): Promise<"ok" | "unknown" | "revoked"> {
  const r = convexUrl() ? await convex<"ok" | "unknown" | "revoked">("mutation", "seats:setKey", { secret: secret(), id, key }) : fileSetKey(id, key);
  validity.delete(id);
  return r;
}

const SEAT_VALID_TTL_MS = 5_000;
const validity = new Map<string, { seat: Pick<Seat, "expiresAt" | "revokedAt"> | null; at: number }>();

/**
 * Where does this seat stand (active / expired / revoked / unknown)? Gate for resuming a workspace: a revoked or
 * expired seat must not keep a workspace reachable. The seat backend answer is cached for a few seconds so polling does
 * not hit it on every request; expiry is judged against the clock on every call (never frozen by the cache) and every
 * revoke / expiry change made through this module clears the cache, so those take effect at once.
 * Throws SeatBackendError when the backend cannot answer; callers fail closed.
 */
export async function seatState(id: string, now = Date.now()): Promise<SeatState> {
  let hit = validity.get(id);
  if (!hit || now - hit.at >= SEAT_VALID_TTL_MS) {
    const s = await getSeat(id);
    hit = { seat: s ? { expiresAt: s.expiresAt, revokedAt: s.revokedAt } : null, at: now };
    validity.set(id, hit);
  }
  return hit.seat ? seatStatus(hit.seat, now) : "unknown";
}

export async function seatIsValid(id: string, now = Date.now()): Promise<boolean> {
  return (await seatState(id, now)) === "active";
}

/** Test helper: forget in-memory state (does not touch the file). */
export function resetSeatsCache() {
  seats.clear();
  byCode.clear();
  validity.clear();
  loaded = null;
}

/** The class model: what a seat's OpenCode starts on unless SEAT_DEFAULT_MODEL says otherwise. */
export const DEFAULT_SEAT_MODEL = "opencode-go/muse-spark-1.3-contributor";

/**
 * Seat OpenCode config (global file, read by the terminal TUI and the chat's agent server):
 * - `update: "disable"`: no "/update to install vX" nag; students must not move off the pinned version.
 * - `enabled_providers: ["opencode-go"]`: only the class provider is usable, even if a student connects another
 *   integration from the TUI. (OpenCode 2.4.1 has no supported per-model allowlist: its provider `whitelist` is
 *   ignored, so the picker still lists every model the plan allows; spend is capped per key by the plan.)
 */
export function seatConfig(model: string) {
  return {
    $schema: "https://opencode.ai/config.json",
    model,
    update: "disable",
    enabled_providers: ["opencode-go"],
  };
}

/** Files that make the agents work out of the box for this seat. */
export function credentialFiles(seat: Seat, model = process.env.SEAT_DEFAULT_MODEL ?? DEFAULT_SEAT_MODEL) {
  return [
    {
      path: ".local/share/opencode/auth.json",
      content: JSON.stringify({ "opencode-go": { type: "api", key: seat.key } }),
    },
    {
      path: ".config/opencode/opencode.json",
      content: JSON.stringify(seatConfig(model)),
    },
  ];
}

/**
 * OpenCode 2.x keeps credentials in its own database under $HOME/.local/share/opencode.
 * It migrates the legacy auth.json above only when it first creates that database, so we
 * make that happen right after injection: `opencode auth list` starts its background
 * service once (migrating the file), and if the key is still not connected (database
 * already existed) we fall back to the official `opencode auth import`, which reads the
 * credential JSON on stdin (never argv) and is idempotent by credential id. The service is
 * stopped again so nothing keeps running. The database lives in the workspace's HOME, so it
 * survives hibernate/wake and container recreation (Docker: the per-workspace home volume;
 * local: the session home) and goes away only with the workspace.
 * Run right after injectCredentials so the terminal `opencode` works first time, without Chat.
 */
export const SEAT_CREDENTIAL_ID = "cred_seat";
// Output goes to a temp file, not a pipe: `opencode` leaves its background service holding
// inherited stdout open, so a captured pipe would never reach EOF and the exec would hang.
const importCmd = (replace: boolean) =>
  'unset XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME XDG_CACHE_HOME; ' +
  'bin="${OPENCODE_BIN:-opencode}"; f=$(mktemp) || exit 1; ' +
  // Local driver only (shared host network): give this workspace's service its own port.
  '[ -z "$OPENCODE_SERVICE_PORT" ] || "$bin" service set port "$OPENCODE_SERVICE_PORT" >/dev/null 2>&1 </dev/null; ' +
  'list() { "$bin" auth list >"$f" 2>/dev/null </dev/null; grep -q "OpenCode Go" "$f"; }; ' +
  (replace
    ? // Rotation: `auth import` skips a credential id that is already stored ("already present"), so the old one is logged out first.
      `"$bin" auth logout opencode-go ${SEAT_CREDENTIAL_ID} >/dev/null 2>&1 </dev/null; ` + '"$bin" auth import >/dev/null 2>&1 && list; ok=$?; '
    : 'list || { "$bin" auth import >/dev/null 2>&1 && list; }; ok=$?; ') +
  // Fill the model-catalog cache while the service is up (the student's first `opencode` otherwise pays for it),
  // then stop the service: a warm one holds ~650 MB per workspace.
  '"$bin" models >/dev/null 2>&1 </dev/null; ' +
  '"$bin" service stop >/dev/null 2>&1 </dev/null; rm -f "$f"; exit $ok';
export async function installSeatKey(
  d: { run(id: string, cmd: string, o?: { timeoutMs?: number; stdin?: string }): Promise<{ exitCode: number; stderr: string }> },
  sessionId: string,
  seat: Pick<Seat, "key">,
  opts: { replace?: boolean } = {},
): Promise<boolean> {
  const cred = [{ id: SEAT_CREDENTIAL_ID, integrationID: "opencode-go", label: "OpenCode Go", active: true, value: { type: "key", key: seat.key } }];
  try {
    const r = await d.run(sessionId, importCmd(!!opts.replace), { stdin: JSON.stringify(cred), timeoutMs: 30_000 });
    if (r.exitCode === 0) return true;
    console.warn(`seat key import failed for ${sessionId} (exit ${r.exitCode})`); // never log stdout/stderr: could echo input
  } catch (err) {
    console.warn(`seat key import failed for ${sessionId}: ${(err as Error).name}`);
  }
  return false;
}

/** Failed-code throttle: 10 misses per IP per minute. Returns true when blocked. */
const misses = new Map<string, number[]>();
export function seatGuessBlocked(ip: string, failed: boolean, now = Date.now()): boolean {
  const recent = (misses.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (failed) recent.push(now);
  misses.set(ip, recent);
  return recent.length >= 10;
}
