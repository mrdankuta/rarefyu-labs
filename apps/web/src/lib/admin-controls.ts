/** Pure helpers for the admin actions of #77: extend a workspace, pause/resume creation, reconcile. No DOM, no state. */

export const EXTEND_MIN = 1;
export const EXTEND_MAX = 240;
export const EXTEND_DEFAULT = 30;
export const EXTEND_QUICK = [30, 60, 120] as const;

export type Failure = { ok: false; kind: "signin" | "forbidden" | "limited" | "missing" | "conflict" | "audit" | "server" | "network"; message: string };

/** The text field's value to whole minutes, or the message to show beside the field. */
export function parseMinutes(raw: string): { ok: true; minutes: number } | { ok: false; message: string } {
  const s = raw.trim();
  if (s === "") return { ok: false, message: `Enter a number of minutes from ${EXTEND_MIN} to ${EXTEND_MAX}.` };
  if (!/^[0-9]+$/.test(s)) return { ok: false, message: "Use a whole number of minutes, digits only." };
  const n = Number(s);
  if (n < EXTEND_MIN || n > EXTEND_MAX) return { ok: false, message: `Minutes must be between ${EXTEND_MIN} and ${EXTEND_MAX}.` };
  return { ok: true, minutes: n };
}

const CONFLICT: Record<string, string> = {
  workspace_ended: "This workspace has already ended, so it cannot be extended.",
  seat_ended: "This workspace's class code was revoked or has expired. Extend the code first (seat expiry), then try again.",
  reconcile_running: "A reconcile run is already in progress. Wait for it to finish.",
};

/** One place that turns a failed response into a described outcome, so every action reports the same classes the same way. */
async function failure(res: Response, what: string): Promise<Failure> {
  const code = ((await res.json().catch(() => ({}))) as { code?: string }).code ?? "";
  if (res.status === 401) return { ok: false, kind: "signin", message: "Your session ended. Sign in again." };
  if (res.status === 403) return { ok: false, kind: "forbidden", message: "Refused (403). This account may no longer be an administrator, or the page was opened from another site." };
  if (res.status === 404) return { ok: false, kind: "missing", message: "This server has no record of that workspace (it may have been cleared by an API restart)." };
  if (res.status === 409) return { ok: false, kind: "conflict", message: CONFLICT[code] ?? "The request conflicts with the current state. Refresh and try again." };
  if (res.status === 429) {
    const s = Number(res.headers.get("retry-after"));
    return { ok: false, kind: "limited", message: `Too many requests. ${Number.isFinite(s) && s > 0 ? `Try again in ${Math.ceil(s)} seconds.` : "Wait a moment and try again."}` };
  }
  if (code === "audit_unavailable") return { ok: false, kind: "audit", message: `The audit log could not be written, so ${what} was not done. Check disk space on the data volume.` };
  return { ok: false, kind: "server", message: `The server answered ${res.status}. ${what[0]!.toUpperCase()}${what.slice(1)} may not have happened; check and try again.` };
}
const NETWORK = (what: string): Failure => ({ ok: false, kind: "network", message: `Could not reach the server. ${what[0]!.toUpperCase()}${what.slice(1)} did not happen that we know of; try again.` });

async function call(f: typeof fetch, url: string, method: "GET" | "POST", body: unknown, what: string): Promise<Response | Failure> {
  try {
    return await f(url, { method, headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  } catch {
    return NETWORK(what);
  }
}
const isFailure = (r: Response | Failure): r is Failure => !(r instanceof Response);

export interface ExtendDone { ok: true; minutes: number; expiresAt: string; clamped: boolean; seatExpiresAt: string | null }
export async function extendWorkspace(id: string, minutes: number, f: typeof fetch = fetch): Promise<ExtendDone | Failure> {
  const r = await call(f, `/api/dash/workspaces/${encodeURIComponent(id)}/extend`, "POST", { minutes }, "the extension");
  if (isFailure(r)) return r;
  if (!r.ok) return failure(r, "the extension");
  const b = (await r.json().catch(() => ({}))) as Partial<ExtendDone>;
  return { ok: true, minutes: b.minutes ?? minutes, expiresAt: String(b.expiresAt ?? ""), clamped: b.clamped === true, seatExpiresAt: b.seatExpiresAt ?? null };
}

export async function getCreationPaused(f: typeof fetch = fetch): Promise<{ ok: true; paused: boolean } | Failure> {
  const r = await call(f, "/api/dash/creation", "GET", undefined, "reading the state");
  if (isFailure(r)) return r;
  if (!r.ok) return failure(r, "reading the state");
  const b = (await r.json().catch(() => ({}))) as { paused?: unknown };
  return typeof b.paused === "boolean" ? { ok: true, paused: b.paused } : { ok: false, kind: "server", message: "The server's answer was not understood." };
}
export async function setCreationPaused(paused: boolean, f: typeof fetch = fetch): Promise<{ ok: true; paused: boolean } | Failure> {
  const r = await call(f, "/api/dash/creation", "POST", { paused }, paused ? "pausing" : "resuming");
  if (isFailure(r)) return r;
  if (!r.ok) return failure(r, paused ? "pausing" : "resuming");
  const b = (await r.json().catch(() => ({}))) as { paused?: unknown };
  return { ok: true, paused: typeof b.paused === "boolean" ? b.paused : paused };
}

export interface ReconcilePreview { ok: true; dryRun: true; counts: { orphans: number; lost: number }; orphans: string[]; lost: string[] }
export interface ReconcileDone { ok: true; dryRun: false; removed: number; lost: number; errors: number; timedOut: boolean; durationMs: number }
export async function reconcilePreview(f: typeof fetch = fetch): Promise<ReconcilePreview | Failure> {
  const r = await call(f, "/api/dash/reconcile", "POST", { dryRun: true }, "the preview");
  if (isFailure(r)) return r;
  if (!r.ok) return failure(r, "the preview");
  const b = (await r.json().catch(() => ({}))) as Partial<ReconcilePreview>;
  const orphans = Array.isArray(b.orphans) ? b.orphans.map(String) : [];
  const lost = Array.isArray(b.lost) ? b.lost.map(String) : [];
  return { ok: true, dryRun: true, counts: { orphans: b.counts?.orphans ?? orphans.length, lost: b.counts?.lost ?? lost.length }, orphans, lost };
}
export async function reconcileRun(f: typeof fetch = fetch): Promise<ReconcileDone | Failure> {
  const r = await call(f, "/api/dash/reconcile", "POST", { confirm: true }, "the reconcile");
  if (isFailure(r)) return r;
  if (!r.ok) return failure(r, "the reconcile");
  const b = (await r.json().catch(() => ({}))) as Partial<ReconcileDone>;
  return { ok: true, dryRun: false, removed: Number(b.removed ?? 0), lost: Number(b.lost ?? 0), errors: Number(b.errors ?? 0), timedOut: b.timedOut === true, durationMs: Number(b.durationMs ?? 0) };
}

/** "in 1 h 5 min" style clock for the new expiry shown after an extension. */
export function expiryLabel(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "unknown";
  const min = Math.max(0, Math.round((t - now) / 60_000));
  const when = new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `${when} (in ${min >= 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min} min`})`;
}
