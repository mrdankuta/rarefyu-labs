import { Hono } from "hono";
import { issueSidCookie, sidFromCookie } from "./session-cookie";
import { DEFAULT_LAYOUT, LayoutSchema, SessionSchema } from "@rarefyu/lab-sdk";
import {
  cookieOfKey,
  createPlayground,
  destroyPlayground,
  type PlaygroundRecord,
  assertCapacity,
  getAllPlaygroundIds,
  getPlayground,
  heartbeat,
  hibernatePlayground,
  identityKey,
  liveSessionForSeat,
  liveSessionForSid,
  retimeSeatWorkspace,
  rotateSeatOwner,
  CAPACITY_RETRY_SEC,
  liveSessionFor,
  nukePlaygrounds,
  sidIsMinted,
  beginProvisioning,
  endProvisioning,
  isCreationPaused,
  setCreationPaused,
  snapshotRetentionUntil,
  sweepPlaygrounds,
  takeWoke,
} from "./playgrounds";
import {
  MAX_SEAT_CODE_TTL_MIN,
  SeatBackendError,
  SeatThrottled,
  addSeats,
  credentialFiles,
  getSeat,
  installSeatKey,
  listSeats,
  redeemSeatCode,
  revokeAllSeats,
  revokeBatch,
  revokeSeat,
  seatState,
  setSeatExpiry,
  type Seat,
} from "./seats";
import { dropConns } from "./conns";
import { driver } from "./drivers";
import { portServing } from "./probe";
import { adminDenied } from "./admin";
import { BadQuery, configureAdminWorkspaces, listAdminWorkspaces } from "./admin-workspaces";
import { ACTOR_TOKEN, DASHBOARD_API_PREFIX, requireAdminSession, requireInstructorSession, testHooksEnabled } from "./admin-guard";
import { mountAuth } from "./auth-routes";
import { clientIp } from "./client-ip";
import { DISK_LOW_RETRY_SEC, diskLowBody, diskQuotaBody, diskView, hostDisk, isOverQuota, listUsage, quotaConfig } from "./disk-quota";
import { RATES, limiter, rateLimitedBody, takeAll } from "./rate-limit";
import { createHash } from "node:crypto";
import { BAD_ORIGIN, isStateChanging, requestOriginAllowed } from "./origin";
import { reconcile, ReconcileAborted, ReconcileBusy } from "./reconcile";
import { adminExtendWorkspace } from "./admin-actions";
import { auditEvent } from "./teach";
import { DEFAULT_AUDIT_LIMIT, auditActorOf, readAdminAudit, recordAdminAction, type AuditActor } from "./admin-audit";
import { mountDashSeats } from "./admin-seats";
import { applySeatKeyToWorkspace } from "./seat-rotate";
import { adminDestroyWorkspace, endSeatWorkspace, enforceSeatLifecycle, lookupSnapshot, retireWorkspace, runLifecycle } from "./lifecycle";
import { flushSessions } from "./session-store";
import { PREVIEW_TTL_SEC, signPreview } from "./preview";
import { AGENT_RULES_FILE, agentRules } from "./agent-rules";
import { ensurePreview } from "./preview-start";
import { resolvePreviewTarget } from "./preview-proxy";
import { previewIsolationOf, previewOriginBootProblem, previewOriginConfig, previewUrlFor, routeByHost } from "./preview-origin";
import { PREVIEW_REFUSED, applyPreviewPolicy, preflightResponse, previewRequestAllowed, previewRequestHeadersOf, proxiedResponse, sanitizeRequestHeaders } from "./preview-guard";
import { AgentServers } from "./agent-server";
import { agentRoutes } from "./agent-proxy";
import { listTracks, loadTrack, trackLayout } from "./tracks";
import { getAttempts, getProgress, runCheck, runSolve } from "./checks";
import {
  countGuided,
  countGuidedToday,
  createGuidedRec,
  destroyGuided,
  getGuided,
  listGuided,
  resolveUser,
} from "./guided";
import { LEARNER_POLICY, checkQuota, requireGuidedAuth } from "@rarefyu/auth";
import {
  announce,
  extendSession,
  getAudit,
  getPresence,
  labStats,
  resetSession,
  takeNotices,
} from "./teach";
import { decideCall, getAudit as getAgentAudit, getPending, redact, submitRun } from "./agent";
import { SandboxInputError, SandboxUnavailableError } from "./drivers/sandbox";
import { GRADING_DISABLED_CODE, GradingBusyError, GradingCancelledError, GradingInProgressError, getGrade, gradingEnabled, getSubmission, gradeWorkspace } from "./grading";
import { buildOverview } from "./admin-overview";
import { dropBootTiming, noteHeartbeat, noteKill, noteProvisionErr, noteProvisionOk, noteProvisionStart, renderMetrics } from "./metrics";
import { adminWorkspaceDetail } from "./admin-workspace-detail";

/** Slice-1 stub store. Slice 2 replaces with Postgres + quota checks. */
const sessions = new Map<string, unknown>();

// A bad PREVIEW_ORIGIN_TEMPLATE stops the API at boot instead of serving previews on the wrong origin.
previewOriginConfig();
const bootProblem = previewOriginBootProblem();
if (bootProblem) throw new Error(bootProblem);

export const app = new Hono();

// Cross-site protection: state-changing requests carrying a foreign browser Origin never reach a route (see origin.ts).
// Separate preview origin (#66, off by default): by Host, the preview host serves only /preview/* and the lab host never does.
app.use("*", async (c, next) => {
  const refused = routeByHost(c.req.raw);
  if (refused) return refused;
  await next();
});

app.use("*", async (c, next) => {
  // /preview/* has its own rule (preview-guard.ts): the sandboxed preview page legitimately sends Origin "null".
  if (!c.req.path.startsWith("/preview/") && isStateChanging(c.req.method) && !requestOriginAllowed(c.req.raw)) return c.json(BAD_ORIGIN, 403);
  await next();
});

// Admin surfaces and sign-in are never cached (shared caches, browsers, Cloudflare): stale admin data or a cached
// session response is worse than a slow page. Headers are set after the route runs, so errors carry them too.
app.use("*", async (c, next) => {
  await next();
  const p = c.req.path;
  if (p.startsWith("/api/admin/") || p.startsWith(DASHBOARD_API_PREFIX) || p.startsWith("/api/auth/") || p.startsWith("/api/teach/")) c.res.headers.set("Cache-Control", "no-store");
});

// Operator-token script routes: a correct token is limited per real IP and as the actor "token". Wrong tokens are throttled
// separately inside adminDeny (they must be strict; a correct token is checked first so a classmate cannot lock the operator out).
app.use("/api/admin/*", async (c, next) => {
  if (adminDenied((h) => c.req.header(h)) === null) {
    const hit = takeAll([
      [`admin-ok:${clientIp(c)}`, RATES.adminOk(), "admin"],
      [`admin-actor:${ACTOR_TOKEN}`, RATES.adminActor(), "admin"],
    ]);
    if (hit) return rateLimited(c, hit);
  }
  await next();
});

// Preview isolation stopgap (#60): cross-site rules in front, lab policy headers on every response (errors included).
app.use("/preview/*", async (c, next) => {
  if (!previewRequestAllowed(previewRequestHeadersOf(c.req.raw))) {
    const r = c.json(PREVIEW_REFUSED, 403);
    applyPreviewPolicy(r.headers);
    return r;
  }
  if (c.req.method === "OPTIONS") return preflightResponse(c.req.raw.headers);
  await next();
  applyPreviewPolicy(c.res.headers);
});

app.get("/healthz", (c) =>
  c.json({ ok: true, service: "api", version: "0.1.0" }),
);

app.post("/api/sessions", async (c) => {
  // Slice 2: require auth session, enforce quotas, create real sandbox.
  const body = await c.req.json().catch(() => ({}));
  const session = {
    id: crypto.randomUUID(),
    courseId: String(body.courseId ?? "demo"),
    labId: String(body.labId ?? "basics"),
    backend: "gvisor",
    status: "creating",
    terminalWs: "ws://localhost:3000/ws/terminal?stub=1",
    previewBase: "http://localhost:3000/preview/stub",
  };
  const parsed = SessionSchema.parse(session);
  sessions.set(parsed.id, parsed);
  return c.json(parsed, 201);
});

app.get("/api/sessions/:id", (c) => {
  const found = sessions.get(c.req.param("id"));
  if (!found) return c.json({ error: "session not found" }, 404);
  return c.json(found);
});

app.delete("/api/sessions/:id", (c) => {
  const deleted = sessions.delete(c.req.param("id"));
  if (!deleted) return c.json({ error: "session not found" }, 404);
  return c.json({ ok: true });
});


/**
 * Anonymous identity: the server-issued rfy_sid cookie. The x-session-key header is a dev/test convenience and is
 * honoured ONLY when ownership is not enforced (ENFORCE_OWNERSHIP=0); in production it is never an identity channel.
 */
function cookieOf(c: { req: { header: (h: string) => string | undefined } }): string {
  const h = c.req.header("x-session-key");
  if (h && process.env.ENFORCE_OWNERSHIP === "0") return h;
  return sidFromCookie(c.req.header("cookie"), c.req.header("x-forwarded-proto"));
}

/** Session ids are minted by the server: when ownership is enforced, an id no workspace was created under is not an identity. */
function mintedCookieOf(c: Parameters<typeof cookieOf>[0]): string {
  const k = cookieOf(c);
  return process.env.ENFORCE_OWNERSHIP === "0" || sidIsMinted(k) ? k : "";
}

/** Who is calling: signed-in users own by user id, everyone else by IP + server-issued cookie. */
async function callerOf(c: Parameters<typeof cookieOf>[0]) {
  const userId = await resolveUser(c);
  const cookie = mintedCookieOf(c);
  const ownerKey = userId ? `user:${userId}` : identityKey(clientIp(c), cookie);
  return { userId, cookie, ownerKey };
}

/**
 * Workspace access rule. Set ENFORCE_OWNERSHIP=0 only in dev/tests. Fails CLOSED: no record, or a record
 * with no owner on it, is never accessible.
 * User-owned workspaces need that user; anonymous ones need the cookie they were created with.
 */
async function canAccess(headers: Headers, rec: { userId?: string; ownerKey: string } | undefined): Promise<boolean> {
  if (!rec) return false;
  if (process.env.ENFORCE_OWNERSHIP === "0") return true;
  const c = { req: { header: (n: string) => headers.get(n) ?? undefined } };
  if (rec.userId) return (await resolveUser(c)) === rec.userId;
  const recCookie = cookieOfKey(rec.ownerKey);
  if (!rec.ownerKey || recCookie === "anon") return false; // no owner recorded: nobody can prove they are it
  return cookieOf(c) === recCookie;
}
export { canAccess };

/** Per-workspace OpenCode servers (spec #50), started on demand through the driver. */
export const agentServers = new AgentServers(driver);

export type GateResult =
  | { ok: true; rec: PlaygroundRecord }
  | { ok: false; status: 403 | 404 | 503; error: string; code?: "seat_moved" | "seat_expired" | "seat_revoked" };

const SEAT_ENDED = {
  expired: { status: 404 as const, error: "this class has ended", code: "seat_expired" as const },
  revoked: { status: 404 as const, error: "this class seat was ended by the instructor", code: "seat_revoked" as const },
};

/**
 * The one door to an existing workspace. RESUME-ONLY: the record must exist, not be destroyed, belong to the
 * caller, and (for class workspaces) its seat must still be active (not revoked, not expired); nothing here ever
 * creates a workspace. A seat that stopped being active ends its workspace right here, on the request, without waiting
 * for the sweep. A caller whose session was rotated away (the seat was reclaimed elsewhere) is told so with code
 * `seat_moved`; anyone else who is not the owner just gets 403.
 * `resume` is for anything that starts or reattaches a process (terminal, agent, preview): it also honours
 * the admin pause, but only for a hibernated ("sleeping") workspace: pausing stops new work starting, it never
 * cuts off a student who is already running. `lenient` skips the destroyed/seat/pause checks for reading the record, its snapshot and
 * stopping it.
 */
export async function workspaceGate(
  headers: Headers,
  id: string,
  opts: { resume?: boolean; lenient?: boolean } = {},
): Promise<GateResult> {
  const rec = getPlayground(id);
  if (!rec) return { ok: false, status: 404, error: "playground not found" };
  if (!(await canAccess(headers, rec))) {
    const sid = cookieOf({ req: { header: (n: string) => headers.get(n) ?? undefined } });
    if (sid && rec.movedSids?.includes(sid)) return { ok: false, status: 403, error: "this seat was opened on another device", code: "seat_moved" };
    return { ok: false, status: 403, error: "not your workspace" };
  }
  if (opts.lenient) return { ok: true, rec };
  if (rec.status === "destroyed") {
    const ended = rec.endedReason && SEAT_ENDED[rec.endedReason];
    return ended ? { ok: false, ...ended } : { ok: false, status: 404, error: "playground not found" };
  }
  if (rec.seatId) {
    let state: Awaited<ReturnType<typeof seatState>>;
    try {
      state = await seatState(rec.seatId);
    } catch {
      return { ok: false, status: 503, error: "the class service is unreachable right now — try again in a moment" };
    }
    if (state !== "active") {
      // Seat revoked or expired: end the workspace now (its key lives in it) and close what is still connected.
      const reason = state === "expired" ? "expired" : "revoked";
      void endSeatWorkspace(rec.id, reason);
      return { ok: false, ...SEAT_ENDED[reason] };
    }
  }
  if (opts.resume && isCreationPaused() && rec.status === "sleeping") return { ok: false, status: 503, error: "workspaces are paused right now" };
  return { ok: true, rec };
}

/** Agent-route flavour of the gate (see agent-proxy.ts `Access`). */
export async function agentAccess(headers: Headers, id: string): Promise<"ok" | "denied" | "missing" | "paused" | "unavailable"> {
  const g = await workspaceGate(headers, id, { resume: true });
  if (g.ok) return "ok";
  if (g.status === 403) return "denied";
  if (g.status === 404) return "missing";
  return g.error.includes("paused") ? "paused" : "unavailable";
}

/** Routes that still make sense for a destroyed workspace: read the record/snapshot, see attempts, stop it. */
const LENIENT = /^\/api\/playgrounds\/[^/]+(\/snapshot(\.tar)?|\/attempts)?$/;
const RESUMING = /\/(preview\/ensure|agent\/run|heartbeat)$/;

async function authz(c: any, next: () => Promise<void>) {
  const path = c.req.path as string;
  const lenient = LENIENT.test(path) && (c.req.method === "GET" || c.req.method === "DELETE");
  const g = await workspaceGate(c.req.raw.headers, c.req.param("id"), { lenient, resume: RESUMING.test(path) });
  if (!g.ok) return c.json({ error: g.error, ...(g.code ? { code: g.code } : {}) }, g.status);
  await next();
}
app.use("/api/playgrounds/:id", authz);
app.use("/api/playgrounds/:id/*", authz);

// Anonymous playground loop — no auth (workspace-spec §5).
// ownerKey never leaves the server: public() strips it from responses.
function publicRec(rec: Record<string, unknown>) {
  const { ownerKey: _dropped, seatId: _seat, movedSids: _moved, gen: _gen, keyStale: _stale, ...pub } = rec;
  const disk = diskView(String(pub.id));
  return { ...pub, isSeat: Boolean(_seat), ...(disk ? { disk } : {}) };
}

/** Wake a sleeping workspace (container + seat key refresh if stale) on activity or seat reclaim. */
async function wakeIfSleeping(rec: PlaygroundRecord): Promise<void> {
  heartbeat(rec.id);
  if (takeWoke(rec.id)) {
    await driver.wake(rec.id).catch(() => {});
    auditEvent("student", "wake", rec.id);
    if (rec.keyStale && rec.seatId) {
      // The key was rotated while this workspace slept: put the current one in before the student's next agent call.
      const seat = await getSeat(rec.seatId).catch(() => undefined);
      if (seat && !seat.revokedAt) await applySeatKeyToWorkspace(driver, rec, seat, (id) => agentServers.forget(id));
    }
  }
}
app.post("/api/playgrounds", async (c) => {
  const requestedAt = Date.now(); // boot latency (admin overview) runs from here to ready
  const body = await c.req.json().catch(() => ({}));
  const who = await callerOf(c);
  // Rate limit by real client IP (+ session/user where there is one). The operator's admin token is exempt.
  if (adminDenied((h) => c.req.header(h)) !== null) {
    const ip = clientIp(c);
    const session = who.userId ? `user:${who.userId}` : who.cookie ? `sid:${who.cookie}` : "";
    const hit = takeAll([
      [`create-ip:${ip}`, RATES.createIp(), "create"],
      ...(session ? [[`create-session:${session}`, RATES.createSession(), "create"] as [string, ReturnType<typeof RATES.createSession>, string]] : []),
    ]);
    if (hit) return rateLimited(c, hit);
  }
  const mode = body.mode === "guided" ? "guided" : "playground";
  if (mode === "guided" && !who.userId)
    return c.json({ error: "sign in to start a guided lab", remedy: "log in, then retry with your session token" }, 401);
  // A lab can declare its starting tabs; resolve before creating anything.
  let layout: ReturnType<typeof trackLayout>;
  if (body.track !== undefined) {
    try {
      layout = trackLayout(await loadTrack(String(body.track)));
    } catch (err) {
      return c.json({ error: (err as Error).message }, 404);
    }
  }
  // Class code: identifies a seat (and its model key). Redeeming again resumes the seat's workspace.
  let seat: Seat | undefined;
  if (body.seatCode !== undefined && body.seatCode !== "") {
    const ip = clientIp(c);
    // Class-code attempts: a high per-IP ceiling (a whole class shares one NAT), a per-(IP, code) cap, and a separate
    // budget for WRONG codes per IP so guessing is slow. See rate-limit.ts for the numbers.
    const codeKey = createHash("sha256").update(String(body.seatCode).toUpperCase().replace(/[^A-Z0-9]/g, "")).digest("hex").slice(0, 16);
    const claimHit = takeAll([
      [`claim-ip:${ip}`, RATES.claimIp(), "claim"],
      [`claim-code:${ip}:${codeKey}`, RATES.claimCode(), "claim"],
    ]);
    if (claimHit) return rateLimited(c, claimHit);
    // Reserve a wrong-guess token BEFORE the (async) lookup so a parallel burst cannot all pass a peek; it is handed back
    // below unless the code turned out to be unknown.
    const missCfg = RATES.claimMiss(), missKey = `claim-miss:${ip}`;
    const missHit = limiter.take(missKey, missCfg);
    if (!missHit.ok) return rateLimited(c, { retryAfterSec: missHit.retryAfterSec, scope: "claim" });
    let redeemed: Awaited<ReturnType<typeof redeemSeatCode>>;
    try {
      redeemed = await redeemSeatCode(String(body.seatCode));
    } catch (e) {
      limiter.refund(missKey, missCfg);
      if (e instanceof SeatThrottled) return rateLimited(c, { retryAfterSec: 60, scope: "claim" });
      if (e instanceof SeatBackendError) return c.json({ error: "the class service is unreachable right now — try again in a moment" }, 503);
      throw e;
    }
    if (redeemed.ok || redeemed.reason !== "unknown") limiter.refund(missKey, missCfg); // a real code is not a guess
    if (!redeemed.ok) {
      if (redeemed.reason === "expired") return c.json({ error: "this class code has expired — ask your instructor for a new one", code: "seat_expired" }, 403);
      if (redeemed.reason === "revoked") return c.json({ error: "this class code is no longer valid — ask your instructor", code: "seat_revoked" }, 403);
      return c.json({ error: "unknown class code — check it and try again" }, 403);
    }
    seat = redeemed.seat;
    const live = liveSessionForSeat(seat.id);
    if (live) {
      if (live.status === "sleeping" && isCreationPaused()) {
        return c.json({ error: "workspaces are paused right now", code: "paused" }, 503);
      }
      // Reclaim. The same browser (it already holds this workspace's cookie: a second tab) just resumes. Any other
      // browser or device takes the seat over: a fresh session id replaces the old one, so the previous device's
      // cookie, sockets and preview links stop working. Same workspace, same files.
      let sid = cookieOfKey(live.ownerKey);
      if (!who.cookie || who.cookie !== sid) {
        sid = crypto.randomUUID();
        rotateSeatOwner(live, sid);
        dropConns(live.id, sid);
        auditEvent("student", "seat-rotate", live.id, `seat=${seat.id}`);
      }
      await wakeIfSleeping(live);
      issueSidCookie(c, sid);
      return c.json({ ...publicRec(live as unknown as Record<string, unknown>), resumed: true }, 200);
    }
  } else if (process.env.SEATS_REQUIRED === "1" && !who.userId) {
    return c.json({ error: "a class code is required to start a workspace" }, 403);
  }
  let { ownerKey } = who;
  if (seat) {
    const sid = crypto.randomUUID();
    issueSidCookie(c, sid);
    ownerKey = `seat:${seat.id}::${sid}`;
  } else if (!who.userId && !who.cookie) {
    // First visit: issue the identity cookie that will own this anonymous workspace.
    const sid = crypto.randomUUID();
    issueSidCookie(c, sid);
    ownerKey = identityKey(clientIp(c), sid);
  }
  if (hostDisk().low) {
    c.header("Retry-After", String(DISK_LOW_RETRY_SEC));
    return c.json(diskLowBody(), 503);
  }
  let rec;
  try {
    rec = createPlayground({
      ownerKey,
      userId: who.userId ?? undefined,
      seatId: seat?.id,
      track: body.track !== undefined ? String(body.track) : undefined,
      mode,
      labId: body.labId ? String(body.labId) : undefined,
      // Class seats live for a class day (SEAT_TTL_MIN, default 8h) instead of the 2h playground default.
      // Never past the seat's own expiry.
      ...(seat
        ? { ttlMin: seatWorkspaceTtlMin(seat), maxTtlMin: seatTtlMin() }
        : { ttlMin: body.ttlMin ? Number(body.ttlMin) : undefined }),
    });
    if (layout) rec.layout = layout;
  } catch (err) {
    const { status = 500, code } = err as { status?: number; code?: string };
    if (code === "quota_owner") {
      // Same owner only: expose their own live session id so the UI can offer "resume".
      const live = liveSessionFor(ownerKey);
      return c.json({ error: (err as Error).message, code, existingId: live?.id }, 429);
    }
    if (code === "quota_ip") return c.json({ error: (err as Error).message, code }, 429);
    if (code === "paused") return c.json({ error: (err as Error).message, code }, 503);
    if (code === "at_capacity") {
      c.header("Retry-After", String(CAPACITY_RETRY_SEC));
      return c.json({ error: (err as Error).message, code, retryAfterSec: CAPACITY_RETRY_SEC }, 503);
    }
    return c.json({ error: (err as Error).message }, 500);
  }
  beginProvisioning(rec.id); // the reconciler leaves a workspace under construction alone, however slow the cold start (#77)
  flushSessions();
  try {
    // Provision exec workspace (warm-claim path lands here in the gVisor driver).
    noteProvisionStart(rec.id);
    // Every new workspace starts with the agent instruction file (never overwriting an existing one).
    await driver.create(rec.id, {
      seatId: seat?.id,
      seedFiles: [{ path: AGENT_RULES_FILE, content: agentRules(await driver.previewPort(rec.id)) }],
    });
    if (seat) {
      await driver.injectCredentials(rec.id, credentialFiles(seat));
      await installSeatKey(driver, rec.id, seat); // OpenCode 2.x credential store (best effort)
    }
  } catch (err) {
    dropBootTiming(rec.id);
    // No orphan records: failed provisioning releases the quota slot.
    const removed = rec.status === "destroyed";
    if (!rec.endedReason && !removed) noteProvisionErr(); // a failure between "create started" and "ready" (driver or seat credentials); a seat revoked or admin destroy mid-build is not a fault
    destroyPlayground(rec.id);
    flushSessions();
    // The seat was revoked/expired while this workspace was being built (which tore it down under us): say so.
    if (rec.endedReason) return seatEndedOnClaim(c, rec.endedReason);
    if (removed) {
      await driver.destroy(rec.id, { deleteVolume: true, seatId: rec.seatId }).catch(() => {});
      return c.json({ error: "this workspace was removed by an administrator while it was starting; start a new one", code: "workspace_removed" }, 409);
    }
    return c.json({ error: `exec provisioning failed: ${(err as Error).message}` }, 500 as 500);
  } finally {
    endProvisioning(rec.id);
  }
  if (rec.status === "destroyed" && rec.endedReason) {
    dropBootTiming(rec.id);
    // Revoked/expired right as provisioning finished: the key may have landed after the teardown. Remove it again.
    await driver.destroy(rec.id, { deleteVolume: true, seatId: rec.seatId }).catch(() => {});
    flushSessions();
    return seatEndedOnClaim(c, rec.endedReason);
  }
  if (rec.status === "destroyed") {
    dropBootTiming(rec.id);
    // An administrator destroyed it while it was being built: the container that just finished must not outlive the record.
    await driver.destroy(rec.id, { deleteVolume: true, seatId: rec.seatId }).catch(() => {});
    flushSessions();
    return c.json({ error: "this workspace was removed by an administrator while it was starting; start a new one", code: "workspace_removed" }, 409);
  }
  flushSessions();
  noteProvisionOk(Date.now() - requestedAt);
  auditEvent(who.userId ? `user:${who.userId}` : "student", "create", rec.id, rec.mode);
  void runLifecycle(); // opportunistic lifecycle pass on each create
  return c.json(publicRec(rec as unknown as Record<string, unknown>), 201);
});

// Reattach: the caller's own live (active or sleeping) workspace, if any (landing page offers "resume").
app.get("/api/workspaces/current", async (c) => {
  const who = await callerOf(c);
  const rec = liveSessionFor(who.ownerKey) ?? (who.cookie ? liveSessionForSid(who.cookie) : undefined);
  if (!rec) return c.json({ error: "no live workspace" }, 404);
  if (rec.seatId) {
    try {
      if ((await seatState(rec.seatId)) !== "active") return c.json({ error: "no live workspace" }, 404);
    } catch {
      /* seat backend unreachable: let the workspace gate decide on open */
    }
  }
  return c.json(publicRec(rec as unknown as Record<string, unknown>));
});

app.get("/api/playgrounds/:id", (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec) return c.json({ error: "playground not found" }, 404);
  return c.json(publicRec(rec as unknown as Record<string, unknown>));
});

// Is this workspace's coding agent ready to use? Reports only readiness and model name, never the key.
app.get("/api/playgrounds/:id/agent-status", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec) return c.json({ error: "playground not found" }, 404);
  try {
    const r = await driver.run(
      rec.id,
      `[ -s "$HOME/.local/share/opencode/auth.json" ] && echo READY && cat "$HOME/.config/opencode/opencode.json" 2>/dev/null`,
      { timeoutMs: 8_000 },
    );
    if (!r.stdout.startsWith("READY")) return c.json({ ready: false, reason: "no model key installed" });
    let model: string | null = null;
    try { model = JSON.parse(r.stdout.slice(5)).model ?? null; } catch { /* no config */ }
    return c.json({ ready: true, model });
  } catch {
    return c.json({ ready: false, reason: "workspace not reachable" });
  }
});

app.post("/api/playgrounds/:id/heartbeat", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec) return c.json({ error: "playground not found" }, 404);
  await wakeIfSleeping(rec);
  noteHeartbeat(c.req.param("id"));
  return c.json(publicRec(rec as unknown as Record<string, unknown>));
});

app.get("/metrics", (c) =>
  new Response(renderMetrics(), { headers: { "content-type": "text/plain; version=0.0.4" } }),
);

app.get("/api/playgrounds/:id/snapshot", (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec) return c.json({ error: "playground not found" }, 404);
  if (!rec.snapshotAt || rec.endedReason === "revoked")
    return c.json({ error: "no snapshot yet — taken on expiry" }, 404);
  // Metadata; bytes stream from /snapshot.tar (workspace-t tarball).
  return c.json({
    id: rec.id,
    snapshotAt: rec.snapshotAt,
    retainedUntil: snapshotRetentionUntil(rec),
    download: `/api/playgrounds/${rec.id}/snapshot.tar`,
  });
});

// Safe Leave / Hibernate: pauses the container while preserving the home volume and all learner files.
app.post("/api/playgrounds/:id/hibernate", async (c) => {
  const id = c.req.param("id");
  const rec = getPlayground(id);
  if (!rec || rec.status === "destroyed") return c.json({ error: "playground not found" }, 404);
  dropConns(id);
  agentServers.forget(id);
  hibernatePlayground(id);
  await driver.hibernate(id).catch(() => {});
  auditEvent("student", "hibernate", id, "manual");
  return c.json({ ok: true, ...publicRec(rec as unknown as Record<string, unknown>) });
});

app.delete("/api/playgrounds/:id", async (c) => {
  const id = c.req.param("id");
  const rec = getPlayground(id);
  if (!rec) return c.json({ error: "playground not found" }, 404);
  if (rec.status === "destroyed") return c.json({ ok: true });
  const ok = destroyPlayground(id);
  if (!ok) return c.json({ error: "playground not found" }, 404);
  flushSessions();
  dropConns(id);
  agentServers.forget(id);
  await retireWorkspace(id, rec.seatId ? { deleteVolume: true, seatId: rec.seatId } : undefined);
  auditEvent("student", "stop", id);
  return c.json({ ok: true });
});

// --- Tab layout (spec #30): persisted per workspace, terminals follow tabs ---
app.get("/api/playgrounds/:id/layout", (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec || rec.status === "destroyed") return c.json({ error: "playground not found" }, 404);
  return c.json(rec.layout ?? DEFAULT_LAYOUT);
});

app.put("/api/playgrounds/:id/layout", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec || rec.status === "destroyed") return c.json({ error: "playground not found" }, 404);
  const parsed = LayoutSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success)
    return c.json({ error: parsed.error.issues.map((i) => i.message).join("; ") }, 400);
  const next = parsed.data;
  // Closing a terminal tab ends its shell; the layout is the source of truth.
  const keep = new Set(next.tabs.filter((t) => t.type === "terminal").map((t) => t.id));
  for (const t of (rec.layout ?? DEFAULT_LAYOUT).tabs) {
    if (t.type === "terminal" && !keep.has(t.id)) await driver.closeTerminal(rec.id, t.id);
  }
  rec.layout = next;
  return c.json(next);
});

// Real tarball download (workspace-t). Metadata lives at /snapshot.
app.get("/api/playgrounds/:id/snapshot.tar", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec) return c.json({ error: "playground not found" }, 404);
  const snap = await lookupSnapshot(rec.id);
  if (snap.kind === "expired") return c.json({ error: "snapshot expired" }, 410);
  if (snap.kind === "none") return c.json({ error: "no snapshot available" }, 404);
  const stream = snap.kind === "file" ? Bun.file(snap.path).stream() : await driver.snapshotTar(rec.id);
  return new Response(stream, {
    headers: {
      "content-type": "application/gzip",
      "content-disposition": `attachment; filename="workspace-${rec.id}.tar.gz"`,
    },
  });
});

// --- File transfer: laptop <-> workspace ---
const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "workspace";

// Download the whole project or one folder as a zip, or one file as-is (decided server-side).
// ?path=<workspace-relative> (default: whole workspace)  &heavy=1 to include node_modules etc.
async function entryType(id: string, path: string): Promise<"file" | "dir" | null> {
  if (!path) return "dir";
  const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
  const list = await driver.listFiles(id, parent).catch(() => []);
  return list.find((f) => f.path === path)?.type ?? null;
}
app.get("/api/playgrounds/:id/download", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec || rec.status === "destroyed") return c.json({ error: "playground not found" }, 404);
  const path = (c.req.query("path") ?? "").replace(/^\/+|\/+$/g, "");
  if (path.split("/").includes("..")) return c.json({ error: "bad path" }, 400);
  try {
    const kind = await entryType(rec.id, path);
    if (!kind) return c.json({ error: "no such file or folder" }, 404);
    if (kind === "file") {
      return new Response(await driver.readBytes(rec.id, path), {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${safeName(path.split("/").pop() ?? "file")}"`,
        },
      });
    }
    const stream = await driver.archiveZip(rec.id, path, { heavy: c.req.query("heavy") === "1" });
    const base = path ? safeName(path.split("/").pop() ?? "folder") : `workspace-${rec.id.slice(0, 8)}`;
    return new Response(stream, {
      headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${base}.zip"` },
    });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

// Upload files / a folder / a zip into the workspace.
// multipart: repeated `files` (File) with a parallel repeated `paths` (relative path per file); ?dest=<folder>; ?extract=1 unzips a single .zip.
app.post("/api/playgrounds/:id/upload", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec || rec.status === "destroyed") return c.json({ error: "playground not found" }, 404);
  if (isOverQuota(rec.id)) return c.json(diskQuotaBody(rec.id), 413);
  const len = Number(c.req.header("content-length") ?? 0);
  if (len > UPLOAD_MAX_BYTES + 1024 * 1024)
    return c.json({ error: `upload is larger than ${UPLOAD_MAX_BYTES / (1024 * 1024)} MB — leave out node_modules and build folders` }, 413);
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    return c.json({ error: "send multipart/form-data with `files`" }, 400);
  }
  const files = form.getAll("files").filter((f): f is File => typeof f !== "string");
  const paths = form.getAll("paths").map(String);
  if (!files.length) return c.json({ error: "no files in upload" }, 400);
  const dest = (c.req.query("dest") ?? "").replace(/^\/+/, "");
  try {
    let result;
    if (c.req.query("extract") === "1") {
      if (files.length !== 1) return c.json({ error: "send exactly one zip to extract" }, 400);
      result = await driver.importUpload(rec.id, dest, { kind: "zip", data: new Uint8Array(await files[0].arrayBuffer()) });
    } else {
      const items = await Promise.all(
        files.map(async (f, i) => ({ path: paths[i] || f.name, data: new Uint8Array(await f.arrayBuffer()) })),
      );
      result = await driver.importUpload(rec.id, dest, { kind: "files", files: items });
    }
    void runLifecycle();
    return c.json(result, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

// --- Session filesystem (issue #5): explorer, read, save, diff, reset ---
// All paths are workspace-relative; driver rejects traversal outside the root.
app.get("/api/playgrounds/:id/files", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  try {
    return c.json({ files: await driver.listFiles(c.req.param("id"), c.req.query("path") ?? "") });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/playgrounds/:id/tree", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  try {
    return c.json(await driver.walkFiles(c.req.param("id")));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/playgrounds/:id/files/content", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const path = c.req.query("path");
  if (!path) return c.json({ error: "missing ?path=" }, 400);
  try {
    return c.json({ path, ...(await driver.readFile(c.req.param("id"), path)) });
  } catch (err) {
    const msg = (err as Error).message;
    const status = msg.includes("not found") ? 404 : 400;
    return c.json({ error: msg }, status as 404 | 400);
  }
});

app.put("/api/playgrounds/:id/files/content", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  if (isOverQuota(c.req.param("id"))) return c.json(diskQuotaBody(c.req.param("id")), 413);
  const body = await c.req.json().catch(() => ({}));
  if (!body.path || typeof body.content !== "string")
    return c.json({ error: "need {path, content}" }, 400);
  try {
    const r = await driver.writeFile(c.req.param("id"), String(body.path), body.content);
    void runLifecycle();
    return c.json({ path: String(body.path), ...r });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.delete("/api/playgrounds/:id/files", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const path = c.req.query("path") ?? "";
  try {
    await driver.deletePath(c.req.param("id"), path);
    return c.json({ ok: true });
  } catch (err) {
    const msg = (err as Error).message;
    return c.json({ error: msg }, msg.includes("not found") ? 404 : 400);
  }
});

// Real empty folder (no .gitkeep). Same gates as a write: known workspace, disk quota; path strictly validated in the driver layer.
app.post("/api/playgrounds/:id/files/mkdir", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  if (isOverQuota(c.req.param("id"))) return c.json(diskQuotaBody(c.req.param("id")), 413);
  const body = await c.req.json().catch(() => ({}));
  if (typeof body?.path !== "string" || !body.path) return c.json({ error: "need {path}" }, 400);
  try {
    const r = await driver.makeDir(c.req.param("id"), body.path);
    if (r.created) void runLifecycle();
    return c.json({ ok: true, path: body.path, created: r.created }, r.created ? 201 : 200);
  } catch (err) {
    const msg = (err as Error).message;
    return c.json({ error: msg }, msg.includes("exists") ? 409 : 400);
  }
});

app.post("/api/playgrounds/:id/files/rename", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.from !== "string" || typeof body.to !== "string" || !body.from || !body.to)
    return c.json({ error: "need {from, to}" }, 400);
  try {
    await driver.renamePath(c.req.param("id"), body.from, body.to);
    return c.json({ ok: true });
  } catch (err) {
    const msg = (err as Error).message;
    return c.json({ error: msg }, msg.includes("not found") ? 404 : msg.includes("exists") ? 409 : 400);
  }
});

app.get("/api/playgrounds/:id/files/diff", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const path = c.req.query("path");
  if (!path) return c.json({ error: "missing ?path=" }, 400);
  try {
    const diff = await driver.diffFile(c.req.param("id"), path);
    return c.json({ path, changed: diff.length > 0, diff });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.post("/api/playgrounds/:id/files/reset", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  try {
    if (body.path) {
      await driver.resetFile(c.req.param("id"), String(body.path));
      return c.json({ ok: true, path: String(body.path) });
    }
    await driver.resetProject(c.req.param("id"));
    return c.json({ ok: true, project: true });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

// --- Signed preview (issue #6): readiness probe + short-TTL signed URL + proxy ---
app.get("/api/playgrounds/:id/preview", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec || rec.status === "destroyed") return c.json({ error: "playground not found" }, 404);
  const port = Number(c.req.query("port") ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    return c.json({ error: "invalid port" }, 400);
  // Readiness: does anything accept connections on that port inside the workspace?
  let ready = false;
  try {
    const a = await driver.address(rec.id, port);
    ready = await portServing(a.host, a.port);
  } catch {
    ready = false;
  }
  if (!ready) return c.json({ ready: false, port, hint: `waiting for :${port} — start your app, this pane goes live` });
  const token = signPreview(rec.id, port, undefined, rec.gen ?? 0);
  return c.json({ ready: true, port, url: previewUrlFor(rec.id, token), isolation: previewIsolationOf(), expiresInSec: PREVIEW_TTL_SEC });
});

// Chat layout: make sure a web project is being served (starts it through the driver's terminal when it is
// not and the project is a web project). Non-web workspaces get {state:"not-web"} and nothing is started.
app.post("/api/playgrounds/:id/preview/ensure", async (c) => {
  const rec = getPlayground(c.req.param("id"));
  if (!rec || rec.status === "destroyed") return c.json({ error: "playground not found" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { retry?: unknown };
  try {
    const st = await ensurePreview(rec.id, { retry: body.retry === true });
    if (st.state !== "ready") return c.json(st);
    const token = signPreview(rec.id, st.port, undefined, rec.gen ?? 0);
    return c.json({ ...st, url: previewUrlFor(rec.id, token), isolation: previewIsolationOf(), expiresInSec: PREVIEW_TTL_SEC });
  } catch (err) {
    return c.json({ error: `could not check the preview: ${(err as Error).message}` }, 502);
  }
});

// Proxied app bytes. Token in path so iframes need no headers. (WebSocket upgrades: see server.ts.)
app.all("/preview/:token/*", async (c) => {
  const reqUrl = new URL(c.req.url);
  // Everything after /preview/<token>/ (Hono's wildcard param is not reliable across versions).
  const tail = reqUrl.pathname.split("/").slice(3).join("/");
  const qs = reqUrl.search;
  const t = await resolvePreviewTarget(c.req.param("token"), c.req.header("host") ?? reqUrl.host);
  if ("error" in t) return c.json({ error: t.error }, t.status);
  const target = `http://${t.host}:${t.port}/${tail}${qs}`;
  const headers = sanitizeRequestHeaders(c.req.raw.headers, new URL(target).host); // never leak the platform session into learner apps
  const init: RequestInit = { method: c.req.method, headers };
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    init.body = await c.req.raw.arrayBuffer();
    (init as Record<string, unknown>).duplex = "half";
  }
  try {
    const upstream = await fetch(target, { ...init, signal: AbortSignal.timeout(30_000), redirect: "manual" });
    return await proxiedResponse(upstream, c.req.method, { token: c.req.param("token"), target: new URL(target), labHost: c.req.header("host") ?? reqUrl.host });
  } catch {
    return c.json({ error: `app on :${t.port} stopped responding — restart it and refresh` }, 502);
  }
});

// --- Tracks + in-session checks (issue #6) ---
// Public, non-secret deployment settings the landing page adapts to.
app.get("/api/config", (c) => {
  const seatsRequired = process.env.SEATS_REQUIRED === "1";
  return c.json({
    seatsRequired,
    className: process.env.CLASS_NAME || null,
    // A live class has no prepared lessons by default; SHOW_LESSONS=1 brings them back.
    showLessons: process.env.SHOW_LESSONS === "1" || !seatsRequired,
    // Account sign-up is closed unless the operator sets ENABLE_SIGNUP=1; the sign-in page hides "Create one" otherwise.
    signupOpen: process.env.ENABLE_SIGNUP === "1",
  });
});

app.get("/api/tracks", async (c) => c.json({ tracks: await listTracks() }));

app.get("/api/tracks/:slug", async (c) => {
  try {
    return c.json(await loadTrack(c.req.param("slug")));
  } catch (err) {
    return c.json({ error: (err as Error).message }, 404);
  }
});

app.post("/api/playgrounds/:id/check", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const gradeHit = takeAll([
    [`grade-ip:${clientIp(c)}`, RATES.gradeIp(), "grade"],
    [`grade-ws:${c.req.param("id")}`, RATES.gradeWs(), "grade"],
  ]);
  if (gradeHit) return rateLimited(c, gradeHit);
  const body = await c.req.json().catch(() => ({}));
  if (!body.track || !body.step) return c.json({ error: "need {track, step}" }, 400);
  try {
    const r = await runCheck(c.req.param("id"), String(body.track), String(body.step));
    return c.json({ ...r, progress: getProgress(c.req.param("id"), String(body.track)) });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

// Solution unlock: explicit POST only; the solve source never ships in hints.
app.post("/api/playgrounds/:id/solve", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  if (!body.track || !body.step || body.confirm !== true)
    return c.json({ error: "need {track, step, confirm:true}" }, 400);
  try {
    const r = await runSolve(c.req.param("id"), String(body.track), String(body.step));
    return c.json({ ...r, progress: getProgress(c.req.param("id"), String(body.track)) });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/playgrounds/:id/attempts", (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const track = c.req.query("track");
  const atts = getAttempts(c.req.param("id")).filter((a) => !track || a.track === track);
  return c.json({
    attempts: atts,
    progress: track ? getProgress(c.req.param("id"), track) : undefined,
  });
});

// --- Guided cohort gate (issue #3): auth required, quotas enforced ---
// Anonymous playgrounds stay open (above). Guided sessions need a user.
app.post("/api/guided-sessions", async (c) => {
  const userId = await resolveUser(c);
  const gate = requireGuidedAuth(userId);
  if (!gate.ok) return c.json({ error: gate.error, remedy: gate.remedy }, 401);
  if (adminDenied((h) => c.req.header(h)) !== null) {
    const hit = takeAll([
      [`create-ip:${clientIp(c)}`, RATES.createIp(), "create"],
      [`create-session:user:${gate.userId}`, RATES.createSession(), "create"],
    ]);
    if (hit) return rateLimited(c, hit);
  }
  const body = await c.req.json().catch(() => ({}));
  if (!body.track) return c.json({ error: "need {track}" }, 400);
  const q = checkQuota(
    { live: listGuided(gate.userId).length, createdLast24h: countGuidedToday(gate.userId) },
    LEARNER_POLICY,
  );
  if (!q.ok)
    return c.json(
      { error: q.error, remedy: q.remedy, retryAfterSec: q.retryAfterSec },
      429,
    );
  if (hostDisk().low) {
    c.header("Retry-After", String(DISK_LOW_RETRY_SEC));
    return c.json(diskLowBody(), 503);
  }
  // Same pause + global/per-IP caps as the main creation route (guided sessions hold a container too).
  try {
    assertCapacity(`${clientIp(c)}::guided`, countGuided());
  } catch (err) {
    const { status = 500, code } = err as { status?: number; code?: string };
    if (code === "at_capacity") c.header("Retry-After", String(CAPACITY_RETRY_SEC));
    return c.json({ error: (err as Error).message, code }, status as 429 | 503 | 500);
  }
  const rec = createGuidedRec({
    userId: gate.userId,
    organizationId: body.orgId ? String(body.orgId) : undefined,
    track: String(body.track),
  });
  beginProvisioning(rec.id);
  try {
    await driver.create(rec.id);
  } finally {
    endProvisioning(rec.id);
  }
  return c.json({ ...rec, mode: "guided", backend: "gvisor" }, 201);
});

app.get("/api/guided-sessions", async (c) => {
  const userId = await resolveUser(c);
  const gate = requireGuidedAuth(userId);
  if (!gate.ok) return c.json({ error: gate.error, remedy: gate.remedy }, 401);
  return c.json({ sessions: listGuided(gate.userId) });
});

app.delete("/api/guided-sessions/:id", async (c) => {
  const userId = await resolveUser(c);
  const gate = requireGuidedAuth(userId);
  if (!gate.ok) return c.json({ error: gate.error, remedy: gate.remedy }, 401);
  if (!destroyGuided(c.req.param("id"), gate.userId))
    return c.json({ error: "guided session not found" }, 404);
  await driver.destroy(c.req.param("id"));
  return c.json({ ok: true });
});

// --- Sign-in (better-auth) and the admin dashboard API (spec #70/#71) ---
// /api/auth/*: email + password sign-in, rate limited per IP, never cached (auth-routes.ts). Needs POSTGRES_URL and the
// migration (packages/auth/src/migrate.ts); without a database it answers 503 instead of crashing.
mountAuth(app, () => async (req) => {
  if (!process.env.POSTGRES_URL) return Response.json({ error: "sign-in is not configured on this server", code: "auth_unavailable" }, { status: 503 });
  try {
    const { auth } = await import("@rarefyu/auth");
    return await auth.handler(req);
  } catch (e) {
    console.error("[auth]", (e as Error).message);
    return Response.json({ error: "sign-in is unavailable right now", code: "auth_unavailable" }, { status: 503 });
  }
});

// Test-only seam (E2E_TEST_HOOKS=1, never set in production): stands in for the operator's SQL so a browser test can
// verify an email / assign a role. Requires the legacy token, so even with the hook on it is not open to the public.
if (testHooksEnabled()) {
  app.post("/api/_test/user-flags", async (c) => {
    const deny = adminDeny(c);
    if (deny) return denied(c, deny);
    const b = await c.req.json().catch(() => ({}));
    if (typeof b.email !== "string") return c.json({ error: "need {email}" }, 400);
    const { auth } = await import("@rarefyu/auth");
    const ctx = await auth.$context;
    const found = await ctx.internalAdapter.findUserByEmail(b.email.toLowerCase());
    if (!found) return c.json({ error: "no such user" }, 404);
    await ctx.internalAdapter.updateUser(found.user.id, {
      ...(typeof b.emailVerified === "boolean" ? { emailVerified: b.emailVerified } : {}),
      ...(b.role === "admin" || b.role === "user" ? { role: b.role } : {}),
    });
    return c.json({ ok: true });
  });
}

// Dashboard routes live under /api/dash/* and accept ONLY a signed-in admin session: the legacy ADMIN_TOKEN is not read
// here, and the Origin check gives the token no exemption on this prefix (origin.ts). Later tickets add their routes below.
app.use(`${DASHBOARD_API_PREFIX}*`, async (c, next) => {
  const g = await requireAdminSession(c.req.raw.headers);
  const ip = clientIp(c);
  if (!g.ok) {
    // Refusals (no session, not an admin) spend a small per-IP budget: probing the admin API is slow, a signed-in admin is never throttled by it.
    const miss = limiter.take(`dash-fail:${ip}`, RATES.dashFail());
    if (!miss.ok) return rateLimited(c, { retryAfterSec: miss.retryAfterSec, scope: "dash" });
    return c.json(g.body, g.status);
  }
  // Generous for a person and a 5 s poll; keyed by real IP and by account (rate-limit.ts). The edge cannot do this (stock Caddy has no rate limit).
  const hit = takeAll([
    [`dash-ip:${ip}`, RATES.dashIp(), "dash"],
    [`dash-acct:${g.user.id}`, RATES.dashAccount(), "dash"],
  ]);
  if (hit) return rateLimited(c, hit);
  c.set("admin" as never, g as never);
  await next();
});
configureAdminWorkspaces({ agentActive: (id) => agentServers.hasServer(id) });
/** The workspace table (#72): explicit field allowlist, filters, search, sort, bounded pages. Metadata only. */
app.get(`${DASHBOARD_API_PREFIX}workspaces`, async (c) => {
  try {
    return c.json(await listAdminWorkspaces(new URL(c.req.url).searchParams));
  } catch (e) {
    if (e instanceof BadQuery) return c.json({ error: e.message, code: "bad_query" }, 400);
    throw e;
  }
});
/** One workspace in detail (#75): the row, live container stats (on demand, optional), checks, redacted agent audit tail. Metadata only. */
app.get(`${DASHBOARD_API_PREFIX}workspaces/:id`, async (c) => {
  const d = await adminWorkspaceDetail(c.req.param("id"));
  return d ? c.json(d) : c.json({ error: "no such workspace", code: "not_found" }, 404);
});
/** Host overview bar (#73): counts and numbers only, cheap enough for a 5 s poll (admin-overview.ts). */
app.get(`${DASHBOARD_API_PREFIX}overview`, async (c) => c.json(await buildOverview()));
/** Who am I: the admin shell shows this identity. Safe fields only. */
app.get(`${DASHBOARD_API_PREFIX}me`, (c) => {
  const g = c.get("admin" as never) as unknown as Awaited<ReturnType<typeof requireAdminSession>> & { ok: true };
  return c.json({ id: g.user.id, email: g.user.email, role: g.user.role, via: g.via });
});

const adminOf = (c: { get: (k: never) => unknown }) => c.get("admin" as never) as unknown as Awaited<ReturnType<typeof requireAdminSession>> & { ok: true };
export { auditActorOf };

/**
 * Destroy a workspace (#76). Session-admin only (the /api/dash guard above; the token is refused), state-changing so the
 * Origin/CSRF rule applies with no exemption. Idempotent: an already ended workspace answers 200 {already:true}. An id
 * this API never held answers 404 (admins can list every id, so that reveals nothing). Every real or repeated destroy is
 * audited with the admin's identity BEFORE it takes effect (audit failure = 500, nothing destroyed); a 404 is not audited.
 */
app.post(`${DASHBOARD_API_PREFIX}workspaces/:id/destroy`, async (c) => {
  const g = adminOf(c);
  const id = c.req.param("id");
  // Audit FIRST, then act, with no await in between (so two admins racing see exactly one "destroyed" and one "already"):
  // for a destructive admin action the record must exist before the effect. If the audit cannot be written (disk full,
  // volume gone) nothing is destroyed and the admin is told; the operator-token kill switch does not take this path and is
  // never blocked by the audit volume.
  const rec = getPlayground(id);
  if (!rec) return c.json({ error: "no such workspace", code: "not_found" }, 404);
  const result = rec.status === "destroyed" ? "already" : "destroyed";
  if (!recordAdminAction(auditActorOf(g), "destroy", { workspaceId: id, seatId: rec.seatId }, { result }))
    return c.json({ error: "the audit log could not be written, so nothing was destroyed", code: "audit_unavailable" }, 500);
  await adminDestroyWorkspace(id);
  return c.json({ ok: true, already: result === "already", audited: true });
});

/**
 * Extend a workspace (#77): see admin-actions.ts for the rules (1-240 whole minutes, seat-expiry clamp, 404/409, audit-first).
 * Not idempotent: every call adds the minutes again.
 */
app.post(`${DASHBOARD_API_PREFIX}workspaces/:id/extend`, async (c) => {
  const g = adminOf(c);
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const r = await adminExtendWorkspace(id, body && typeof body === "object" ? (body as { minutes?: unknown }).minutes : undefined, (detail, seatId) =>
    recordAdminAction(auditActorOf(g), "extend", { workspaceId: id, seatId }, detail));
  if (!r.ok) return c.json({ error: r.error, code: r.code }, r.status);
  return c.json({ ok: true, minutes: r.minutes, expiresAt: r.expiresAt, clamped: r.clamped, seatExpiresAt: r.seatExpiresAt, audited: true });
});

mountDashSeats(app, { prefix: DASHBOARD_API_PREFIX, seatTtlMin: () => seatTtlMin() });

/** The creation kill-switch state: the ONE flag /api/admin/creation and the kill switch's ?pause=1 also use. */
app.get(`${DASHBOARD_API_PREFIX}creation`, (c) => c.json({ paused: isCreationPaused() }));
/**
 * Pause or resume creation of new workspaces (and waking hibernated ones); running workspaces are not touched.
 * Audit-first, like every dashboard action: if the audit cannot be written the state does not change.
 */
app.post(`${DASHBOARD_API_PREFIX}creation`, async (c) => {
  const g = adminOf(c);
  const body = await c.req.json().catch(() => null);
  const paused = body && typeof body === "object" ? (body as { paused?: unknown }).paused : undefined;
  if (typeof paused !== "boolean") return c.json({ error: "need {paused: boolean}", code: "bad_body" }, 400);
  if (!recordAdminAction(auditActorOf(g), paused ? "pause-creation" : "resume-creation", {}, { paused, result: paused === isCreationPaused() ? "unchanged" : "changed" }))
    return c.json({ error: "the audit log could not be written, so nothing was changed", code: "audit_unavailable" }, 500);
  setCreationPaused(paused);
  return c.json({ ok: true, paused: isCreationPaused() });
});

const IDS_IN_RESPONSE = 200;
/**
 * Reconcile (#77): destructive, so it is two-step. {dryRun:true} (or ?dryRun=1) only reports what WOULD be removed: counts
 * and workspace ids. A real run needs {confirm:true}, is audit-first (an entry with the planned count is written before
 * anything is touched, a second with the outcome after), one at a time (409 reconcile_running) and time-bounded.
 */
app.post(`${DASHBOARD_API_PREFIX}reconcile`, async (c) => {
  const g = adminOf(c);
  const body = (await c.req.json().catch(() => null)) as { dryRun?: unknown; confirm?: unknown } | null;
  const dryRun = c.req.query("dryRun") === "1" || body?.dryRun === true;
  if (!dryRun && body?.confirm !== true) return c.json({ error: "reconcile destroys orphaned workspaces: send {confirm:true} (or {dryRun:true} to preview)", code: "confirm_required" }, 400);
  const actor = auditActorOf(g);
  try {
    const r = await reconcile({ dryRun, onPlan: (p) => recordAdminAction(actor, "reconcile", {}, { count: p.orphans.length + p.lost.length, status: "started" }) });
    const counts = { orphans: r.orphans.length, lost: r.lost.length };
    const ids = (a: string[]) => a.slice(0, IDS_IN_RESPONSE);
    if (dryRun) return c.json({ ok: true, dryRun: true, counts, orphans: ids(r.orphans), lost: ids(r.lost), durationMs: r.durationMs });
    recordAdminAction(actor, "reconcile-done", {}, { count: r.removed, status: `errors=${r.errors}${r.timedOut ? " timed-out" : ""}` });
    return c.json({ ok: true, dryRun: false, removed: r.removed, lost: r.lost.length, errors: r.errors, timedOut: r.timedOut, durationMs: r.durationMs, orphans: ids(r.orphansDestroyed) });
  } catch (e) {
    if (e instanceof ReconcileBusy) return c.json({ error: "a reconcile run is already in progress", code: "reconcile_running" }, 409);
    if (e instanceof ReconcileAborted) return c.json({ error: "the audit log could not be written, so nothing was removed", code: "audit_unavailable" }, 500);
    return c.json({ error: "the workspace backend could not be read", code: "backend_unavailable" }, 502);
  }
});

/** The admin audit log, newest first, allowlisted fields, bounded pages (?limit=1-200&before=<next>). */
app.get(`${DASHBOARD_API_PREFIX}audit`, (c) => {
  const q = new URL(c.req.url).searchParams;
  const raw = q.get("limit");
  const limit = raw === null || raw === "" ? DEFAULT_AUDIT_LIMIT : Number(raw);
  if (!Number.isInteger(limit) || limit < 1) return c.json({ error: "limit must be an integer >= 1", code: "bad_query" }, 400);
  const before = q.get("before");
  if (before !== null && !/^[0-9]{13}-[0-9]{6}$/.test(before)) return c.json({ error: "before must be a cursor from a previous page", code: "bad_query" }, 400);
  return c.json(readAdminAudit({ limit, before }));
});

// --- Teach console (issue #8): presence, assist, stats, notices ---
// Owner-or-admin rule: an org owner (instructor) or an admin session. 401 when not signed in, 403 for a plain member.
async function requireInstructor(c: { req: { raw: Request } }) {
  return requireInstructorSession(c.req.raw.headers);
}

app.get("/api/teach/presence", async (c) => {
  const gate = await requireInstructor(c);
  if (!gate.ok) return c.json(gate.body, gate.status);
  return c.json({ presence: getPresence() });
});

app.post("/api/teach/reset", async (c) => {
  const gate = await requireInstructor(c);
  if (!gate.ok) return c.json(gate.body, gate.status);
  const actor = gate.actor;
  const body = await c.req.json().catch(() => ({}));
  if (!body.sessionId) return c.json({ error: "need {sessionId}" }, 400);
  const ok = await resetSession(actor, String(body.sessionId));
  if (!ok) return c.json({ error: "session not found or destroyed" }, 404);
  return c.json({ ok: true });
});

app.post("/api/teach/extend", async (c) => {
  const gate = await requireInstructor(c);
  if (!gate.ok) return c.json(gate.body, gate.status);
  const actor = gate.actor;
  const body = await c.req.json().catch(() => ({}));
  if (!body.sessionId || body.minutes === undefined)
    return c.json({ error: "need {sessionId, minutes}" }, 400);
  const next = await extendSession(actor, String(body.sessionId), Number(body.minutes));
  if (!next) return c.json({ error: "bad session or minutes (1–240)" }, 400);
  return c.json({ ok: true, expiresAt: next });
});

app.post("/api/teach/announce", async (c) => {
  const gate = await requireInstructor(c);
  if (!gate.ok) return c.json(gate.body, gate.status);
  const actor = gate.actor;
  const body = await c.req.json().catch(() => ({}));
  if (!body.message) return c.json({ error: "need {message}" }, 400);
  return c.json({ ok: true, notice: announce(actor, String(body.message)) });
});

app.get("/api/teach/stats", async (c) => {
  const gate = await requireInstructor(c);
  if (!gate.ok) return c.json(gate.body, gate.status);
  const track = c.req.query("track") ?? "demo-agent";
  return c.json({ track, ...labStats(track) });
});

app.get("/api/teach/audit", async (c) => {
  const gate = await requireInstructor(c);
  if (!gate.ok) return c.json(gate.body, gate.status);
  return c.json({ audit: getAudit() });
});

// --- Agent broker (issue #9): policy tiers, approvals, redacted audit ---
app.post("/api/playgrounds/:id/agent/run", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  if (!Array.isArray(body.plan)) return c.json({ error: "need {plan:[{tool,args}]}" }, 400);
  try {
    const run = await submitRun(c.req.param("id"), body.plan);
    return c.json(run, 201);
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/playgrounds/:id/agent/pending", (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  return c.json({ pending: getPending(c.req.param("id")) });
});

app.post("/api/playgrounds/:id/agent/decide", async (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const body = await c.req.json().catch(() => ({}));
  if (!body.callId || typeof body.approve !== "boolean")
    return c.json({ error: "need {callId, approve:boolean}" }, 400);
  const run = await decideCall(String(body.callId), body.approve);
  if (!run) return c.json({ error: "no such pending call" }, 404);
  return c.json(run);
});

// Audit export: full replay, secrets redacted, args hashed.
app.get("/api/playgrounds/:id/agent/audit", (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  return c.json({ audit: getAgentAudit(c.req.param("id")) });
});

// --- Agent server (issue #50): start/status + authenticated reverse proxy (see agent-proxy.ts) ---
app.route("/", agentRoutes({
  servers: agentServers,
  access: agentAccess,
  keyed: (id) => !!getPlayground(id)?.seatId,
  testHooks: testHooksEnabled(),
  workspaceRoot: (id) => driver.workspaceDir!(id),
  listSkills: (id) => (driver.listSkills ? driver.listSkills(id) : Promise.resolve([])),
}));

// --- Isolated grading (issue #10): submit → grade in fresh env, immutable ---
app.post("/api/playgrounds/:id/grade", async (c) => {
  // Checked first: when disabled nothing is read, written or executed.
  if (!gradingEnabled())
    return c.json({ error: "grading is unavailable", code: GRADING_DISABLED_CODE }, 503);
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  const gradeHit = takeAll([
    [`grade-ip:${clientIp(c)}`, RATES.gradeIp(), "grade"],
    [`grade-ws:${c.req.param("id")}`, RATES.gradeWs(), "grade"],
  ]);
  if (gradeHit) return rateLimited(c, gradeHit);
  const body = await c.req.json().catch(() => ({}));
  if (!body.track || !body.step) return c.json({ error: "need {track, step}" }, 400);
  try {
    const { submission, grade } = await gradeWorkspace(c.req.param("id"), String(body.track), String(body.step), c.req.raw.signal);
    return c.json({ submission, grade }, 201);
  } catch (err) {
    if (err instanceof SandboxUnavailableError) {
      console.error("[grading] sandbox unavailable:", err.message);
      return c.json({ error: "grading is unavailable", code: "grading_sandbox_unavailable" }, 503);
    }
    if (err instanceof SandboxInputError) return c.json({ error: err.message, code: "grading_input_too_large" }, 400);
    if (err instanceof GradingInProgressError) return c.json({ error: err.message, code: "grading_in_progress" }, 429);
    if (err instanceof GradingBusyError) return c.json({ error: err.message, code: "grading_busy" }, 429, { "retry-after": "10" });
    if (err instanceof GradingCancelledError) return c.json({ error: err.message, code: "grading_cancelled" }, 499 as any);
    return c.json({ error: (err as Error).message }, 400);
  }
});

app.get("/api/submissions/:sid", (c) => {
  const sub = getSubmission(c.req.param("sid"));
  if (!sub) return c.json({ error: "submission not found" }, 404);
  return c.json({ submission: sub, grade: getGrade(sub.id) ?? null });
});

// Learner polls this for reset/extend/announce toasts (consumed on read).
app.get("/api/playgrounds/:id/notices", (c) => {
  if (!getPlayground(c.req.param("id"))) return c.json({ error: "playground not found" }, 404);
  return c.json({ notices: takeNotices(c.req.param("id")) });
});

// --- Operator controls (kill switch, pause, reconcile). A strong ADMIN_TOKEN is required; without one these routes are disabled (503). ---
function adminDeny(c: Parameters<typeof clientIp>[0]) {
  const ip = clientIp(c);
    const d = adminDenied((h) => c.req.header(h));
  if (d?.status !== 401) return d; // correct token (null) or admin disabled (503): never counted, never throttled
  // Wrong token: counted per real IP; over budget answers 429. The correct token is checked FIRST, so a classmate on the
  // same NAT IP spraying wrong tokens can never lock the operator out of the kill switch.
  const hit = limiter.take(`admin:${ip}`, RATES.adminFail());
  if (!hit.ok) return { status: 429 as const, body: rateLimitedBody(hit.retryAfterSec, "admin"), retryAfterSec: hit.retryAfterSec };
  return d;
}
function denied(c: any, d: NonNullable<ReturnType<typeof adminDeny>>) {
  if ("retryAfterSec" in d) c.header("Retry-After", String(d.retryAfterSec));
  return c.json(d.body, d.status);
}
function rateLimited(c: any, hit: { retryAfterSec: number; scope: string }) {
  c.header("Retry-After", String(hit.retryAfterSec));
  return c.json(rateLimitedBody(hit.retryAfterSec, hit.scope), 429);
}

function seatTtlMin() {
  const n = Number(process.env.SEAT_TTL_MIN ?? 480);
  return Number.isFinite(n) && n >= 1 ? n : 480;
}

function seatEndedOnClaim(c: { json: (b: unknown, s: 403) => Response }, reason: "expired" | "revoked") {
  return reason === "expired"
    ? c.json({ error: "this class code has expired — ask your instructor for a new one", code: "seat_expired" }, 403)
    : c.json({ error: "this class code is no longer valid — ask your instructor", code: "seat_revoked" }, 403);
}

function seatWorkspaceTtlMin(seat: Seat) {
  const left = Math.floor((Date.parse(seat.expiresAt) - Date.now()) / 60_000);
  return Math.max(1, Math.min(seatTtlMin(), left));
}

/** Masked for listings: a class code is a bearer secret, shown in full only when it is issued. */
const maskCode = (code: string) => `${code.slice(0, 2)}••-••••`;

// --- Class seats (admin only; these hold model keys) ---
// Operator view of capacity: host free disk, the per-workspace quota and every live workspace's measured usage (no owner/seat data).
app.get("/api/admin/workspaces", (c) => {
  const deny = adminDeny(c);
  if (deny) return denied(c, deny);
  const q = quotaConfig();
  return c.json({
    disk: hostDisk(),
    quota: { softMb: Math.round(q.softBytes / 1048576), hardMb: Math.round(q.hardBytes / 1048576), intervalSec: q.intervalSec },
    workspaces: listUsage(),
  });
});

app.post("/api/admin/seats", async (c) => {
  const deny = adminDeny(c);
  if (deny) return denied(c, deny);
  const body = await c.req.json().catch(() => ({}));
  const items = Array.isArray(body.seats) ? body.seats : [];
  if (!items.length || items.length > 500) return c.json({ error: "send {seats:[{label,key}]} with 1-500 entries" }, 400);
  if (items.some((s: any) => typeof s?.key !== "string" || s.key.length < 8 || typeof s?.label !== "string" || !s.label.trim()))
    return c.json({ error: "every seat needs a label and a key" }, 400);
  if (body.expiresInMin !== undefined && !(Number.isInteger(body.expiresInMin) && body.expiresInMin >= 1 && body.expiresInMin <= MAX_SEAT_CODE_TTL_MIN))
    return c.json({ error: `expiresInMin must be a whole number of minutes, 1-${MAX_SEAT_CODE_TTL_MIN}` }, 400);
  const made = await addSeats(items.map((s: any) => ({ label: s.label.trim(), key: s.key.trim() })), { expiresInMin: body.expiresInMin });
  recordAdminAction({ id: ACTOR_TOKEN }, "seats-add", {}, { count: made.length });
  return c.json({ seats: made.map(({ id, code, label, expiresAt, batch }) => ({ id, code, label, expiresAt, batch })) }, 201);
});
app.get("/api/admin/seats", async (c) => {
  const deny = adminDeny(c);
  if (deny) return denied(c, deny);
  return c.json({
    seats: (await listSeats()).map(({ id, code, label, createdAt, expiresAt, revokedAt, status, batch }) => ({
      id, code: maskCode(code), label, createdAt, expiresAt, revokedAt, status, batch, workspaceId: liveSessionForSeat(id)?.id ?? null,
    })),
  });
});

/** End the live workspace of each revoked seat and say so in the audit trail (ids and workspace ids only: no code, no key). */
async function endRevoked(seatIds: string[]) {
  for (const id of seatIds) {
    const live = liveSessionForSeat(id);
    if (live) await endSeatWorkspace(live.id, "revoked");
    else await driver.destroySeatVolume(id).catch(() => {});
    recordAdminAction({ id: ACTOR_TOKEN }, "seat-revoke", { workspaceId: live?.id, seatId: id }, { result: live ? "destroyed" : "no live workspace" });
  }
}

// Revoke one seat: immediate (cache dropped, sockets closed, workspace destroyed), idempotent, record kept as "revoked".
app.delete("/api/admin/seats/:id", async (c) => {
  const deny = adminDeny(c);
  if (deny) return denied(c, deny);
  const id = c.req.param("id");
  const r = await revokeSeat(id);
  if (r === "unknown") return c.json({ error: "no such seat" }, 404);
  if (r === "revoked") await endRevoked([id]);
  else if (liveSessionForSeat(id)) await endRevoked([id]); // retry a half-finished revoke
  return c.json({ ok: true, already: r === "already" });
});

// Revoke a whole batch (what one add call issued) or every seat.
app.post("/api/admin/seats/revoke", async (c) => {
  const deny = adminDeny(c);
  if (deny) return c.json(deny.body, deny.status);
  const body = await c.req.json().catch(() => ({}));
  let ids: string[];
  if (typeof body.batch === "string" && body.batch) ids = await revokeBatch(body.batch);
  else if (body.all === true) ids = await revokeAllSeats();
  else return c.json({ error: "send {batch} or {all:true}" }, 400);
  await endRevoked(ids);
  return c.json({ ok: true, revoked: ids.length });
});

// End a class early or extend it: sets the seat's absolute expiry to now + expiresInMin (0 = expire now).
app.post("/api/admin/seats/:id/expiry", async (c) => {
  const deny = adminDeny(c);
  if (deny) return c.json(deny.body, deny.status);
  const id = c.req.param("id");
  const body = await c.req.json().catch(() => ({}));
  const m = body.expiresInMin;
  if (!(Number.isInteger(m) && m >= 0 && m <= MAX_SEAT_CODE_TTL_MIN)) return c.json({ error: `expiresInMin must be a whole number of minutes, 0-${MAX_SEAT_CODE_TTL_MIN}` }, 400);
  const seat = await getSeat(id);
  if (!seat) return c.json({ error: "no such seat" }, 404);
  if (seat.revokedAt) return c.json({ error: "seat is revoked" }, 409);
  const at = Date.now() + m * 60_000;
  await setSeatExpiry(id, at);
  // The live workspace follows: it never outlives the code, and an extension lifts a workspace that was clamped to the old expiry.
  const live = liveSessionForSeat(id);
  if (live) retimeSeatWorkspace(live, at, seatTtlMin());
  recordAdminAction({ id: ACTOR_TOKEN }, "seat-expiry", { workspaceId: live?.id, seatId: id }, { minutes: m });
  await enforceSeatLifecycle();
  return c.json({ ok: true, expiresAt: new Date(at).toISOString() });
});

// Kill switch: one-button nuke of every workspace; ?pause=1 also stops new creation.
app.delete("/api/playgrounds", async (c) => {
  const deny = adminDeny(c);
  if (deny) return denied(c, deny);
  if (c.req.query("pause") === "1") setCreationPaused(true);
  const seatIds = new Set<string>();
  for (const id of getAllPlaygroundIds()) {
    const s = getPlayground(id)?.seatId;
    if (s) seatIds.add(s);
  }
  const result = nukePlaygrounds();
  flushSessions();
  // Destroy everything the backend holds (not just known records), in parallel.
  const held = new Set([...getAllPlaygroundIds(), ...(await driver.list().catch(() => []))]);
  await Promise.all([
    ...[...held].map((id) => driver.destroy(id, { deleteVolume: true, seatId: getPlayground(id)?.seatId }).catch(() => {})),
    ...[...seatIds].map((seatId) => driver.destroySeatVolume(seatId).catch(() => {})),
  ]);
  noteKill(result.destroyed);
  recordAdminAction({ id: ACTOR_TOKEN }, "kill-switch", {}, { count: result.destroyed, paused: isCreationPaused() });
  return c.json({ ok: true, ...result, paused: isCreationPaused() });
});

app.post("/api/admin/creation", async (c) => {
  const deny = adminDeny(c);
  if (deny) return denied(c, deny);
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.paused !== "boolean") return c.json({ error: "need {paused: boolean}" }, 400);
  setCreationPaused(body.paused);
  recordAdminAction({ id: ACTOR_TOKEN }, body.paused ? "pause-creation" : "resume-creation", {}, { paused: body.paused });
  return c.json({ paused: isCreationPaused() });
});

app.post("/api/admin/reconcile", async (c) => {
  const deny = adminDeny(c);
  if (deny) return denied(c, deny);
  // Shares the implementation (and its one-at-a-time lock and runtime bound) with the dashboard route; audited as "token".
  // The audit write is best effort here: a full disk must not stop the operator.
  try {
    const r = await reconcile({ onPlan: (p) => { recordAdminAction({ id: ACTOR_TOKEN }, "reconcile", {}, { count: p.orphans.length + p.lost.length, status: "started" }); return true; } });
    recordAdminAction({ id: ACTOR_TOKEN }, "reconcile-done", {}, { count: r.removed, status: `errors=${r.errors}${r.timedOut ? " timed-out" : ""}` });
    return c.json(r);
  } catch (e) {
    if (e instanceof ReconcileBusy) return c.json({ error: "a reconcile run is already in progress", code: "reconcile_running" }, 409);
    return c.json({ error: "the workspace backend could not be read", code: "backend_unavailable" }, 502);
  }
});
