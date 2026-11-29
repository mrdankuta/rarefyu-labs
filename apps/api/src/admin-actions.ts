import { getPlayground } from "./playgrounds";
import { getSeat } from "./seats";
import { noticeFor } from "./teach";

/**
 * Dashboard extend (#77). The owner-facing extend (teach.ts, 1-240 minutes added to the expiry) is the model; this one is
 * stricter about its input (whole numbers only) and answers the questions an admin has:
 *
 *  - Adds `minutes` to the current expiry, or to NOW when the expiry already lapsed but the sweep has not run yet
 *    (extending a lapsed workspace never leaves it in the past). Not idempotent: each call extends again.
 *  - SEAT CLAMP (#63): a class workspace never outlives its seat's code. The extension is clamped to the seat's expiry and
 *    the answer says so (`clamped: true`, the effective `expiresAt`, `seatExpiresAt`). It is NOT overridden: the seat
 *    expiry is the instructor's/operator's statement of when the class ends, enforceSeatLifecycle() would end the
 *    workspace at that moment anyway, and an override would silently contradict the code the student was given. To give a
 *    seat's workspace more time, extend the seat (POST /api/admin/seats/:id/expiry); its workspace follows.
 *  - A destroyed/ended workspace is 409 (it exists, it cannot be extended); an unknown id is 404.
 *  - A sleeping workspace is extended but not woken (waking is the student's activity, and paused creation forbids it).
 *  - Audit FIRST: `audit` is called with the detail after all checks and before the change; if it returns false nothing
 *    changes. There is no await between the audit and the change.
 */
export const EXTEND_MIN_MINUTES = 1;
export const EXTEND_MAX_MINUTES = 240;

export const validExtendMinutes = (m: unknown): m is number =>
  typeof m === "number" && Number.isInteger(m) && m >= EXTEND_MIN_MINUTES && m <= EXTEND_MAX_MINUTES;

/** Computes the new expiry epoch ms, extending from `now` when the current expiry has already lapsed. */
export function computeExtendedExpiry(currentExpiresAt: string | undefined, minutes: number, now: number): number {
  const current = currentExpiresAt ? Date.parse(currentExpiresAt) : NaN;
  return Math.max(Number.isFinite(current) ? current : now, now) + minutes * 60_000;
}

export type ExtendResult =
  | { ok: true; minutes: number; expiresAt: string; clamped: boolean; seatExpiresAt: string | null }
  | { ok: false; status: 400 | 404 | 409 | 500 | 503; code: string; error: string };

export async function adminExtendWorkspace(
  id: string,
  minutes: unknown,
  audit: (detail: { minutes: number; newExpiresAt: string; clamped: boolean }, seatId: string | undefined) => boolean,
  now = () => Date.now(),
): Promise<ExtendResult> {
  if (!validExtendMinutes(minutes)) return { ok: false, status: 400, code: "bad_minutes", error: `minutes must be a whole number from ${EXTEND_MIN_MINUTES} to ${EXTEND_MAX_MINUTES}` };
  const first = getPlayground(id);
  if (!first) return { ok: false, status: 404, code: "not_found", error: "no such workspace" };
  if (first.status === "destroyed") return { ok: false, status: 409, code: "workspace_ended", error: "this workspace has ended and cannot be extended" };
  let seat: Awaited<ReturnType<typeof getSeat>>;
  if (first.seatId) {
    try { seat = await getSeat(first.seatId); } catch { return { ok: false, status: 503, code: "seat_backend_unavailable", error: "the seat store did not answer, so the seat's expiry cannot be checked; try again" }; }
    if (!seat || seat.revokedAt) return { ok: false, status: 409, code: "seat_ended", error: "this workspace's class seat was revoked or removed" };
  }
  // Synchronous from here: re-read the record (it may have ended while the seat lookup was awaited).
  const rec = getPlayground(id);
  if (!rec || rec.status === "destroyed") return { ok: false, status: 409, code: "workspace_ended", error: "this workspace has ended and cannot be extended" };
  const t = now();
  const current = Date.parse(rec.expiresAt!);
  const requested = computeExtendedExpiry(rec.expiresAt, minutes, t);
  const seatEnd = seat ? Date.parse(seat.expiresAt) : NaN;
  if (seat && Number.isFinite(seatEnd) && seatEnd <= t) return { ok: false, status: 409, code: "seat_ended", error: "this workspace's class seat has expired: extend the seat first" };
  const clamped = Number.isFinite(seatEnd) && requested > seatEnd;
  const next = new Date(clamped ? Math.max(seatEnd, Number.isFinite(current) ? current : seatEnd) : requested).toISOString();
  if (!audit({ minutes, newExpiresAt: next, clamped }, rec.seatId)) return { ok: false, status: 500, code: "audit_unavailable", error: "the audit log could not be written, so nothing was extended" };
  rec.expiresAt = next;
  rec.warned = false; // the 15-minute warning fires again before the new end
  noticeFor(id, clamped ? "Your session was extended, up to the end of your class code." : `Your session was extended by ${minutes} minutes.`);
  return { ok: true, minutes, expiresAt: next, clamped, seatExpiresAt: seat ? seat.expiresAt : null };
}
