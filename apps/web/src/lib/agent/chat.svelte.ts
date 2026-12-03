// Chat controller (Svelte 5 runes). One per lab page; started lazily the first time the Chat layout is shown and
// kept alive across layout switches (the page owns it, the panel only renders it).
//
// Resilience (#55): a dropped stream reconnects with backoff and re-syncs from history; a dead agent server is
// restarted once automatically and then on request; every state maps to one plain-language status line (status.ts).
import { createAgentClient, type AgentClient, type AgentStatus, type ConnState, type FormAnswer, type PaletteCommand, type PromptFileAttachment, type SessionInfo, type VcsInfo } from "./api";
import { addPendingUser, adoptUserId, applyEvent, failPendingUser, formFromPayload, mergeSnapshot, modelOf, newChatState, pushError, stateFromMessages, type AgentEvent, type UiAttachment } from "./events";
import { AgentApiError, mapRequestError, type UiError } from "./errors";
import { permissionFromPayload } from "./permissions";
import { filterTopLevelSessions } from "./sessions";
import { chatStatus, type AgentHealth } from "./status";
import { readCwd, readSessionId, writeCwd, writeSessionId } from "./storage";
import { changedSince, normalizeCwd, type EditHost } from "./edits";

export type Phase = "idle" | "starting" | "ready" | "failed";

/** The stream must be down this long before the panel says "Reconnecting…" (a blip should stay invisible). */
const RECONNECT_SHOW_MS = 1200;
/** One automatic restart per window; a second crash inside it asks the student instead of looping. */
const AUTO_RESTART_WINDOW_MS = 120_000;

let nid = 0;

export interface ChatHost extends EditHost {
  /** Upload a pasted/picked/dropped file into the active context directory for `POST /api/session/:id/prompt`. */
  uploadAttachment?(file: File, cwd: string): Promise<{ path: string; name: string; mime: string }>;
}

export class ChatController {
  phase = $state<Phase>("idle");
  chat = $state(newChatState());
  conn = $state<ConnState>("connecting");
  /** `conn` debounced: true only once the stream has been down for a moment. */
  reconnecting = $state(false);
  /** Is the agent server itself alive? (A dead stream with a live server is just a network blip.) */
  agent = $state<AgentHealth>("up");
  /** Blocking problem at startup (agent cannot start). Transcript errors live in chat.messages. */
  fatal = $state<UiError | null>(null);
  /** Non-blocking: this workspace has no class seat, so the agent would fall back to a limited free model. */
  noKey = $state(false);
  sessionId = $state<string | null>(null);
  /** The workspace root as the agent server reports it; paths in tool calls are made relative to it. Null = unknown. */
  root = $state<string[] | null>(null);
  loading = $state(false);
  /** Model the active session actually used (from its latest assistant message), e.g. "deepseek-v4.1-flash-free". Null until known. */
  model = $state<string | null>(null);
  /** Top-level conversation sessions persisted by the agent server (newest first). */
  sessions = $state<SessionInfo[]>([]);
  /** Session IDs currently running a turn on the server. */
  activeSessions = $state<Set<string>>(new Set());
  sessionsLoading = $state(false);
  /** Active model's safe integer context window limit, from the agent status endpoint. Null until known. */
  contextLimit = $state<number | null>(null);
  /** Active git branch/worktree for the workspace, refreshed on boot and after turns. Null when unavailable. */
  vcs = $state<VcsInfo | null>(null);
  /** Active workspace-relative context directory (`""` = workspace root). */
  cwd = $state<string>("");
  /** Available `/` commands and installed skills for composer autocomplete. */
  commands = $state<PaletteCommand[]>([]);

  /** The latest turn failed because the provider rejected the key: the header chip must not say "ready". */
  get keyRejected(): boolean {
    for (let i = this.chat.messages.length - 1; i >= 0; i--) {
      const m = this.chat.messages[i];
      if (m.kind === "error") return m.error.kind === "auth";
      if (m.kind === "assistant") return false;
    }
    return false;
  }

  /** The lab page's change tracking + editor (set by the page). Edit cards, editor refresh and save-before-send use it. */
  host: ChatHost | null = null;
  /** Per turn: files the lab saw change while the agent worked (covers shell edits and deletes). */
  turnChanged = $state<Record<number, string[]>>({});
  private snap: Map<string, number> | null = null;
  private turnIdx = -1;
  private sending = false;

  /** The one status line: Working / Reconnecting… / Agent stopped, restarting… / Agent unavailable [Restart]. */
  status = $derived(chatStatus({ phase: this.phase, conn: this.reconnecting ? "reconnecting" : "live", agent: this.agent, running: this.chat.running, pendingPermissions: this.chat.permissions.length, pendingQuestions: this.chat.questions.length }));

  /** Called once when a live turn ends (succeeded, failed or interrupted), never per streamed token. The page refreshes the preview here. */
  onTurnEnd: (() => void) | null = null;

  private client: AgentClient;
  private reconcileMs: number;
  private stopReconcileMs: number;
  private resyncBackoffMs: number;
  private maxResyncRetries: number;
  private unsub: (ReturnType<AgentClient["subscribe"]>) | null = null;
  private starting: Promise<void> | null = null;
  private syncing = false;
  private dirty = false;
  private needsFinalSync = false;
  private disposed = false;
  private reconnTimer: ReturnType<typeof setTimeout> | undefined;
  private reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  private reconciling = false;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  private resyncRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private resyncAttempts = 0;
  private childSessionIds = new Set<string>();
  private checking = false;
  private recovering: Promise<void> | null = null;
  private lastAutoRestart = 0;
  private onlineHandler = () => this.unsub?.nudge();

  constructor(private workspaceId: string, client?: AgentClient, opts?: { reconcileMs?: number; stopReconcileMs?: number; resyncBackoffMs?: number; maxResyncRetries?: number }) {
    this.client = client ?? createAgentClient({ base: `/api/playgrounds/${workspaceId}/agent` });
    this.reconcileMs = opts?.reconcileMs ?? 12_000;
    this.stopReconcileMs = opts?.stopReconcileMs ?? 1_500;
    this.resyncBackoffMs = opts?.resyncBackoffMs ?? 1_000;
    this.maxResyncRetries = opts?.maxResyncRetries ?? 5;
    this.cwd = readCwd(workspaceId);
    this.client.setDirectory?.(this.cwd);
    this.chat.cwd = this.cwd;
  }

  /** Idempotent. Safe to call on every layout switch. */
  start(): Promise<void> {
    if (this.phase === "ready") return Promise.resolve();
    return (this.starting ??= this.boot().finally(() => { this.starting = null; }));
  }

  private applyStatus(st: AgentStatus) {
    if (typeof st.contextLimit === "number" && Number.isSafeInteger(st.contextLimit) && st.contextLimit > 0) {
      this.contextLimit = st.contextLimit;
    }
  }

  private async boot() {
    this.phase = "starting"; this.fatal = null;
    try {
      const st = await this.client.ensure();
      // OpenCode silently falls back to a limited free model when no key is installed, so "no key" is not an
      // error event: the API tells us whether this workspace has a class seat.
      this.noKey = st.keyed === false;
      this.applyStatus(st);
    } catch (e) {
      this.fatal = mapRequestError(e, "start");
      this.phase = "failed";
      return;
    }
    this.agent = "up";
    await Promise.all([this.loadRoot(), this.refreshVcs()]); // before any event or history is mapped, so paths are normalized from the start
    this.unsub ??= this.client.subscribe({
      onEvent: (ev) => this.onEvent(ev),
      onState: (s) => this.onConnState(s),
      onConnect: () => { if (this.sessionId) { this.needsFinalSync = this.chat.running; void this.resync(); } },
      onReconnect: () => { this.needsFinalSync = this.chat.running; void this.resync(); },
      onFail: () => { void this.checkAgent(); },
    });
    if (typeof window !== "undefined") window.addEventListener("online", this.onlineHandler);
    await this.restore();
    await this.loadSessions();
    void this.loadCommands();
    this.phase = "ready";
  }

  private rootsOf = () => (this.root ? [...this.root] : undefined);
  private rootLoad: Promise<void> | null = null;
  /** Ask the server for the workspace root (cached by the client). A failure leaves it unknown; callers retry later. */
  private loadRoot(): Promise<void> {
    if (this.root) return Promise.resolve();
    return (this.rootLoad ??= (async () => {
      const r = await Promise.race([this.client.location(), new Promise<null>((res) => setTimeout(() => res(null), 4000))]).catch(() => null);
      if (r) { this.root = r; this.chat.roots = [...r]; }
    })().finally(() => { this.rootLoad = null; }));
  }

  private onConnState(s: ConnState) {
    this.conn = s;
    clearTimeout(this.reconnTimer);
    if (s === "reconnecting") {
      if (!this.reconnecting) this.reconnTimer = setTimeout(() => { if (this.conn === "reconnecting") this.reconnecting = true; }, RECONNECT_SHOW_MS);
    } else {
      this.reconnecting = false;
      if (s === "live" && this.agent === "unavailable") this.agent = "up"; // a live stream means the server is back
    }
  }

  /** Reload the stored conversation (if any) after a page load. */
  private async restore() {
    const id = readSessionId(this.workspaceId);
    if (!id) return;
    this.loading = true;
    try {
      const s = await this.client.getSession(id);
      if (!s) { writeSessionId(this.workspaceId, null); return; }
      this.sessionId = id;
      if (s.title) this.chat.title = s.title;
      await this.resync();
    } catch (e) {
      this.fatal = mapRequestError(e);
    } finally { this.loading = false; }
  }

  /** Fetch top-level conversation sessions and active running IDs from the server. */
  async loadSessions(limit = 50): Promise<SessionInfo[]> {
    if (this.disposed) return this.sessions;
    this.sessionsLoading = true;
    try {
      const [raw, active] = await Promise.all([
        this.client.listSessions(limit),
        this.client.activeSessionIds().catch(() => new Set<string>()),
      ]);
      if (this.disposed) return this.sessions;
      const list = filterTopLevelSessions(raw);
      this.sessions = list;
      this.activeSessions = new Set(active);
      if (this.sessionId && !this.chat.title) {
        const cur = list.find((s) => s.id === this.sessionId);
        if (cur?.title) this.chat.title = cur.title;
      }
      return list;
    } catch {
      return this.sessions;
    } finally {
      this.sessionsLoading = false;
    }
  }

  private async refreshChildSessions(parentId: string) {
    const sessions = await this.client.listSessions(50).catch(() => []);
    if (this.disposed || this.sessionId !== parentId) return;
    let added = true;
    while (added) {
      added = false;
      for (const s of sessions) {
        const pid = s.parentID ?? s.parentId;
        if (s.id && s.id !== parentId && !this.childSessionIds.has(s.id) && (pid === parentId || (pid && this.childSessionIds.has(pid)))) {
          this.childSessionIds.add(s.id);
          added = true;
        }
      }
    }
  }

  private async listAllPermissions(parentId: string): Promise<any[]> {
    await this.refreshChildSessions(parentId);
    const sids = [parentId, ...this.childSessionIds];
    const lists = await Promise.all(
      sids.map((sid) => this.client.listPermissions(sid).then((items) => items.map((p) => ({ ...p, sessionID: p?.sessionID ?? p?.sessionId ?? sid }))).catch(() => [] as any[])),
    );
    const seen = new Set<string>();
    const out: any[] = [];
    for (const items of lists) {
      for (const p of items) {
        if (!p?.id || seen.has(p.id)) continue;
        seen.add(p.id);
        out.push(p);
      }
    }
    return out;
  }

  private async listAllForms(parentId: string): Promise<any[]> {
    if (typeof this.client.listForms !== "function") return [];
    await this.refreshChildSessions(parentId);
    const sids = [parentId, ...this.childSessionIds];
    const lists = await Promise.all(
      sids.map((sid) => this.client.listForms!(sid).then((items) => items.map((f) => ({ ...f, sessionID: f?.sessionID ?? sid }))).catch(() => [] as any[])),
    );
    const seen = new Set<string>();
    const out: any[] = [];
    for (const items of lists) {
      for (const f of items) {
        if (!f?.id || seen.has(f.id)) continue;
        seen.add(f.id);
        out.push(f);
      }
    }
    return out;
  }

  private syncReconcileTimer() {
    if (this.disposed || !this.chat.running || !this.sessionId) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = undefined;
      return;
    }
    if (this.reconcileTimer) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = undefined;
      void this.reconcileRunning();
    }, this.reconcileMs);
  }

  private async reconcileRunning() {
    if (this.disposed || !this.chat.running || !this.sessionId || this.sending || this.syncing || this.reconciling) {
      this.syncReconcileTimer();
      return;
    }
    this.reconciling = true;
    const id = this.sessionId;
    try {
      const [active, perms, forms] = await Promise.all([
        this.client.activeSessionIds(),
        this.listAllPermissions(id).catch(() => null),
        this.listAllForms(id).catch(() => null),
      ]);
      if (this.disposed || this.sessionId !== id || !this.chat.running) return;
      if (perms !== null) {
        const sendingIds = new Set(this.chat.permissions.filter((p) => p.status === "sending").map((p) => p.id));
        this.chat.permissions = perms
          .map((p) => permissionFromPayload(p))
          .filter((p): p is NonNullable<typeof p> => !!p)
          .map((p) => (sendingIds.has(p.id) ? { ...p, status: "sending" as const } : p));
      }
      if (forms !== null) {
        const sendingFormIds = new Set(this.chat.forms.filter((f) => f.status === "sending").map((f) => f.id));
        this.chat.forms = forms
          .map((f) => formFromPayload(f))
          .filter((f): f is NonNullable<typeof f> => !!f)
          .map((f) => (sendingFormIds.has(f.id) ? { ...f, status: "sending" as const } : f));
      }
      if (!active.has(id)) await this.resync();
    } catch { /* transient poll failure: next tick retries */ }
    finally {
      this.reconciling = false;
      this.syncReconcileTimer();
    }
  }

  /**
   * Rebuild the transcript from the server (history + whether a turn is still running + pending approvals).
   * Idempotent: replaces, never appends, so no message is duplicated. Events that arrive while a fetch is in flight
   * may be missing from its snapshot, so the fetch repeats (a few times at most) until a round saw none.
   */
  async resync() {
    const id = this.sessionId;
    if (!id || this.disposed) return;
    if (this.syncing) { this.dirty = true; return; }
    this.syncing = true;
    try {
      for (let round = 0; round < 3; round++) {
        this.dirty = false;
        const [msgs, active, perms, forms] = await Promise.all([
          this.client.listMessages(id),
          this.client.activeSessionIds(),
          this.listAllPermissions(id).catch(() => [] as any[]),
          this.listAllForms(id).catch(() => [] as any[]),
        ]);
        if (this.disposed || this.sessionId !== id) return;
        const wasRunning = this.chat.running;
        if (!this.root) await this.loadRoot(); // an earlier attempt failed: try again now
        this.model = modelOf(msgs) ?? this.model;
        this.activeSessions = new Set(active);
        const next = mergeSnapshot(stateFromMessages(msgs, active.has(id), this.rootsOf(), this.cwd), this.chat);
        next.permissions = perms.map((p) => permissionFromPayload(p)).filter((p): p is NonNullable<typeof p> => !!p);
        next.forms = forms.map((f) => formFromPayload(f)).filter((f): f is NonNullable<typeof f> => !!f);
        this.chat = next;
        this.resyncAttempts = 0;
        clearTimeout(this.resyncRetryTimer);
        this.resyncRetryTimer = undefined;
        // a turn that ended while we were away (its end event was missed): close it out so the edit cards appear
        if (wasRunning && !next.running) {
          clearTimeout(this.stopTimer);
          this.stopTimer = undefined;
          void this.finishTurn();
          this.onTurnEnd?.();
        }
        if (!this.dirty) break;
      }
    } catch (e) {
      const nonRetryable = e instanceof AgentApiError && (e.status === 404 || e.status === 400);
      if (!nonRetryable && !this.disposed && this.sessionId === id && this.resyncAttempts < this.maxResyncRetries) {
        const delay = Math.min(16_000, this.resyncBackoffMs * 2 ** this.resyncAttempts++);
        clearTimeout(this.resyncRetryTimer);
        this.resyncRetryTimer = setTimeout(() => {
          this.resyncRetryTimer = undefined;
          if (!this.disposed && this.sessionId === id) void this.resync();
        }, delay);
      }
    }
    finally {
      this.syncing = false;
      this.syncReconcileTimer();
    }
  }

  private userCount() { return this.chat.messages.filter((m) => m.kind === "user").length; }
  private beginTurn() {
    this.turnIdx = Math.max(0, this.userCount() - 1);
    this.snap = this.host?.versions() ?? null;
  }
  /** Turn over: re-read the workspace now (not at the next 5s poll) and remember which files moved. */
  /** Fetch installed skills & commands for `/` autocomplete (never throws). */
  async loadCommands(): Promise<void> {
    if (this.disposed || !this.client.listCommands) return;
    try {
      const list = await this.client.listCommands();
      if (!this.disposed && Array.isArray(list)) this.commands = list;
    } catch {
      // keep previous or fallback commands
    }
  }

  /** Switch the active context directory (`""` = workspace root), updating client calls, path normalization, and git badge. */
  async setCwd(rawDir: string): Promise<void> {
    const next = normalizeCwd(rawDir);
    if (next === this.cwd || this.disposed) return;
    this.cwd = next;
    this.chat.cwd = next;
    writeCwd(this.workspaceId, next);
    this.client.setDirectory?.(next);
    if (this.sessionId && this.client.moveSession) {
      await this.client.moveSession(this.sessionId, next).catch(() => {});
    }
    await this.refreshVcs();
    void this.loadSessions();
    void this.loadCommands();
    if (this.sessionId) void this.resync();
  }
  private vcsLoad: Promise<void> | null = null;
  /** Refresh the workspace's active git branch/worktree via `GET /api/vcs`. Best-effort; never throws. */
  refreshVcs(): Promise<void> {
    if (typeof this.client.vcs !== "function") return Promise.resolve();
    return (this.vcsLoad ??= (async () => {
      const v = await Promise.race([this.client.vcs(), new Promise<null>((res) => setTimeout(() => res(null), 4000))]).catch(() => null);
      this.vcs = v;
    })().finally(() => { this.vcsLoad = null; }));
  }

  private async finishTurn() {
    const idx = this.turnIdx, snap = this.snap, host = this.host;
    this.snap = null;
    void this.refreshVcs();
    if (!host || !snap) return;
    void this.refreshModel();
    await host.syncNow();
    this.turnChanged = { ...this.turnChanged, [idx]: changedSince(snap, host.versions()) };
  }

  private async refreshModel() {
    const id = this.sessionId;
    if (!id) return;
    try { const m = modelOf(await this.client.listMessages(id)); if (m && this.sessionId === id) this.model = m; } catch { /* keep the seat model */ }
  }

  private onEvent(ev: AgentEvent) {
    if (this.disposed) return;
    const evSid = typeof ev.data?.sessionID === "string"
      ? ev.data.sessionID
      : typeof ev.data?.sessionId === "string"
        ? ev.data.sessionId
        : typeof ev.data?.form?.sessionID === "string"
          ? ev.data.form.sessionID
          : typeof ev.data?.form?.sessionId === "string"
            ? ev.data.form.sessionId
            : "";

    // Global session lifecycle updates (apply across all sessions, even when no session is active)
    if (ev.type === "session.created") {
      const s = ev.data?.session ?? ev.data;
      const cid = typeof s?.id === "string" ? s.id : evSid;
      const pid = typeof s?.parentID === "string" ? s.parentID : typeof s?.parentId === "string" ? s.parentId : "";
      if (!pid && cid && !this.sessions.some((x) => x.id === cid)) {
        const info: SessionInfo = {
          id: cid,
          ...(typeof s?.title === "string" ? { title: s.title } : {}),
          time: s?.time ?? { created: Date.now(), updated: Date.now() },
        };
        this.sessions = [info, ...this.sessions];
      }
    } else if (ev.type === "session.renamed") {
      const title = typeof ev.data?.title === "string" ? ev.data.title.trim() : "";
      if (evSid && title) {
        this.sessions = this.sessions.map((s) =>
          s.id === evSid ? { ...s, title, time: { ...s.time, updated: Date.now() } } : s,
        );
      }
    } else if (ev.type === "session.deleted") {
      if (evSid) {
        this.sessions = this.sessions.filter((s) => s.id !== evSid);
        if (this.activeSessions.has(evSid)) {
          const next = new Set(this.activeSessions);
          next.delete(evSid);
          this.activeSessions = next;
        }
      }
    } else if (ev.type === "session.execution.started") {
      if (evSid && !this.activeSessions.has(evSid)) {
        const next = new Set(this.activeSessions);
        next.add(evSid);
        this.activeSessions = next;
      }
    } else if (ev.type === "session.execution.succeeded" || ev.type === "session.execution.failed" || ev.type === "session.execution.interrupted") {
      if (evSid && this.activeSessions.has(evSid)) {
        const next = new Set(this.activeSessions);
        next.delete(evSid);
        this.activeSessions = next;
      }
    }

    if (!this.sessionId) return;
    if (ev.type === "session.created" || ev.type === "session.updated") {
      const s = ev.data?.session ?? ev.data;
      const cid = typeof s?.id === "string" ? s.id : evSid;
      const pid = typeof s?.parentID === "string" ? s.parentID : typeof s?.parentId === "string" ? s.parentId : "";
      if (cid && cid !== this.sessionId && (pid === this.sessionId || (pid && this.childSessionIds.has(pid)))) {
        this.childSessionIds.add(cid);
      }
    }
    const isInteractiveAsk = ev.type === "permission.asked" || ev.type === "question.asked" || ev.type === "form.created";
    const isInteractiveReply = ev.type === "permission.replied" || ev.type === "permission.rejected" || ev.type === "question.replied" || ev.type === "question.rejected" || ev.type === "question.answered" || ev.type === "form.replied" || ev.type === "form.cancelled";
    if (evSid !== this.sessionId) {
      if (isInteractiveAsk) {
        const pid = typeof ev.data?.parentID === "string" ? ev.data.parentID : typeof ev.data?.parentId === "string" ? ev.data.parentId : "";
        const isKnownChild = (evSid && this.childSessionIds.has(evSid)) || pid === this.sessionId || (pid && this.childSessionIds.has(pid));
        if (!isKnownChild) {
          if (evSid && this.chat.running) {
            const curSession = this.sessionId;
            void this.client.getSession(evSid).then((s) => {
              if (this.disposed || this.sessionId !== curSession || !s) return;
              const spid = s.parentID ?? s.parentId;
              if (spid === curSession || (spid && this.childSessionIds.has(spid))) {
                this.childSessionIds.add(evSid);
                applyEvent(this.chat, ev);
              }
            }).catch(() => {});
          }
          return;
        }
      } else if (isInteractiveReply) {
        const reqId = typeof ev.data?.requestID === "string" ? ev.data.requestID : typeof ev.data?.id === "string" ? ev.data.id : "";
        const matchesPending = !!reqId && (this.chat.permissions.some((p) => p.id === reqId) || this.chat.questions.some((q) => q.id === reqId) || this.chat.forms.some((f) => f.id === reqId));
        if (!matchesPending && (!evSid || !this.childSessionIds.has(evSid))) return;
      } else {
        return;
      }
    }
    if (ev.type === "session.execution.started" && !this.snap) this.beginTurn();
    if (this.syncing) this.dirty = true;
    const was = this.chat.running;
    if (!this.root && ev.type === "session.tool.called") void this.loadRoot().then(() => { if (this.root) void this.resync(); });
    applyEvent(this.chat, ev);
    if (ev.type === "session.tool.success") void this.host?.syncNow(); // open editors follow the agent while it works
    if (ev.type === "session.execution.succeeded" || ev.type === "session.execution.failed" || ev.type === "session.execution.interrupted") void this.finishTurn();
    if (was && !this.chat.running) {
      clearTimeout(this.stopTimer);
      this.stopTimer = undefined;
      void this.finishTurn();
      this.onTurnEnd?.();
    }
    this.syncReconcileTimer();
    // a turn that straddled a reconnect: settle the final text from history, which is authoritative
    if (this.needsFinalSync && /^session\.execution\.(succeeded|failed|interrupted)$/.test(ev.type)) {
      this.needsFinalSync = false;
      void this.resync();
    }
  }

  // --- agent crash / restart -----------------------------------------------------------------------------------
  /** Called when the stream or a request failed: is the agent server still there? If not, restart it once on our own. */
  private async checkAgent() {
    if (this.checking || this.agent !== "up" || this.phase === "idle") return;
    this.checking = true;
    try {
      const st = await this.client.status();
      this.applyStatus(st);
      if (st.state === "healthy") return; // server is fine: just a network blip, the stream will come back
      const recent = Date.now() - this.lastAutoRestart < AUTO_RESTART_WINDOW_MS;
      if (recent) { this.agent = "unavailable"; return; } // crashed again right after a restart: ask the student
      this.lastAutoRestart = Date.now();
      await this.recover();
    } catch { /* the lab itself is unreachable (offline): "Reconnecting…" covers it */ }
    finally { this.checking = false; }
  }

  /** Start the agent server again, then reattach the stream and the conversation. Single-flight. */
  private recover(): Promise<void> {
    return (this.recovering ??= (async () => {
      const wasRunning = this.chat.running;
      this.agent = "restarting";
      try {
        this.applyStatus(await this.client.ensure());
      } catch {
        this.agent = "unavailable";
        return;
      }
      this.agent = "up";
      this.unsub?.nudge();
      await this.resync();
      void this.refreshVcs();
      if (wasRunning) {
        this.chat.running = false;
        this.syncReconcileTimer();
        void this.finishTurn(); // files the agent changed before it died still get their cards
        this.chat.messages.push({ kind: "notice", id: `note-${Date.now().toString(36)}-${nid++}`, text: "The agent restarted, so its last reply may be unfinished. Send your message again if you need to." });
      }
    })().finally(() => { this.recovering = null; }));
  }

  /** The "Restart" button. Also the way out of a failed first start. */
  async restart() {
    if (this.phase === "failed" || this.phase === "idle") {
      this.phase = "idle"; this.agent = "up";
      await this.start();
      return;
    }
    this.lastAutoRestart = Date.now();
    await this.recover();
  }

  // --- user actions ------------------------------------------------------------------------------------------
  private handleActionError(e: unknown, pendingMsg = false) {
    if (e instanceof AgentApiError && (e.status === 502 || e.status === 503)) {
      // the agent went away under us: say so plainly and let the recovery path take over
      const text = pendingMsg
        ? "That message was not sent because the agent had stopped. Send it again once it is back."
        : "That action could not complete because the agent had stopped. Try again once it is back.";
      this.chat.messages.push({ kind: "notice", id: `note-${Date.now().toString(36)}-${nid++}`, text });
      void this.checkAgent();
    } else pushError(this.chat, mapRequestError(e));
  }

  private async dispatchPrompt(text: string, attachments?: File[]): Promise<boolean> {
    let local: string | null = null;
    try {
      let promptFiles: PromptFileAttachment[] | undefined;
      let uiAttachments: UiAttachment[] | undefined;
      if (attachments?.length) {
        if (!this.host?.uploadAttachment) {
          pushError(this.chat, { kind: "unknown", title: "Uploads are unavailable", hint: "Try again after reloading the workspace." });
          return false;
        }
        const uploaded = await Promise.all(attachments.map((f) => this.host!.uploadAttachment!(f, this.cwd)));
        promptFiles = uploaded.map((u) => ({ uri: u.path, name: u.name, mime: u.mime }));
        uiAttachments = uploaded.map((u) => ({ name: u.name, mime: u.mime }));
      }
      if (!this.sessionId) {
        const s = await this.client.createSession();
        this.sessionId = s.id;
        writeSessionId(this.workspaceId, s.id);
        this.sessions = [s, ...this.sessions.filter((x) => x.id !== s.id)];
      }
      const promptText = text || "Please inspect the attached file(s).";
      local = addPendingUser(this.chat, promptText, uiAttachments);
      this.beginTurn();
      this.chat.running = true; // optimistic: the "working" indicator shows at once
      if (!this.activeSessions.has(this.sessionId)) {
        const next = new Set(this.activeSessions);
        next.add(this.sessionId);
        this.activeSessions = next;
      }
      this.syncReconcileTimer();
      const serverId = await this.client.sendPrompt(this.sessionId, promptText, promptFiles);
      adoptUserId(this.chat, local, serverId);
      return true;
    } catch (e) {
      if (local) failPendingUser(this.chat, local);
      this.snap = null;
      this.chat.running = false;
      if (this.sessionId && this.activeSessions.has(this.sessionId)) {
        const next = new Set(this.activeSessions);
        next.delete(this.sessionId);
        this.activeSessions = next;
      }
      this.syncReconcileTimer();
      this.handleActionError(e, true);
      return false;
    }
  }

  async send(raw: string, attachments?: File[]) {
    const text = raw.trim();
    const hasFiles = Boolean(attachments && attachments.length > 0);
    if ((!text && !hasFiles) || this.chat.running || this.sending || this.phase !== "ready" || this.agent !== "up") return;
    this.sending = true;
    this.chat.retry = null;
    try {
      // the agent must see what the student typed: get unsaved editor edits onto disk first
      try { await this.host?.flushSaves(); } catch { /* the lab reports a failed save itself */ }
      await this.dispatchPrompt(text, attachments);
    } finally { this.sending = false; }
  }

  /** Revert conversation + workspace file state to before `messageId`, refresh the file tree, and send the edited prompt. */
  async rewindAndResend(messageId: string, raw: string): Promise<boolean> {
    const text = raw.trim();
    if (!text || !messageId || !this.sessionId || this.sending || this.phase !== "ready" || this.agent !== "up") return false;
    this.sending = true;
    this.chat.retry = null;
    try {
      if (this.chat.running) {
        await this.client.interrupt(this.sessionId);
        this.chat.running = false;
      }
      try { await this.host?.flushSaves(); } catch { /* the lab reports a failed save itself */ }
      const userMsgs = this.chat.messages.filter((m) => m.kind === "user");
      const targetTurnIdx = userMsgs.findIndex((m) => m.id === messageId);
      await this.client.revertSession(this.sessionId, messageId);
      if (targetTurnIdx >= 0) {
        const kept: Record<number, string[]> = {};
        for (const [k, v] of Object.entries(this.turnChanged)) {
          if (Number(k) < targetTurnIdx) kept[Number(k)] = v;
        }
        this.turnChanged = kept;
      } else {
        this.turnChanged = {};
      }
      this.snap = null;
      this.chat.permissions = [];
      await this.resync();
      try { await this.host?.syncNow(); } catch { /* ignore */ }
      return await this.dispatchPrompt(text);
    } catch (e) {
      this.handleActionError(e);
      return false;
    } finally { this.sending = false; }
  }

  /** Branch a new session from `messageId` without altering the original, and send the edited prompt there. */
  async forkAndResend(messageId: string, raw: string): Promise<boolean> {
    const text = raw.trim();
    if (!text || !messageId || !this.sessionId || this.sending || this.phase !== "ready" || this.agent !== "up") return false;
    this.sending = true;
    this.chat.retry = null;
    try {
      if (this.chat.running) {
        await this.client.interrupt(this.sessionId);
        this.chat.running = false;
      }
      try { await this.host?.flushSaves(); } catch { /* the lab reports a failed save itself */ }
      const forked = await this.client.forkSession(this.sessionId, messageId);
      this.sessionId = forked.id;
      writeSessionId(this.workspaceId, forked.id);
      this.sessions = [forked, ...this.sessions.filter((x) => x.id !== forked.id)];
      this.chat = newChatState(this.rootsOf());
      this.turnChanged = {};
      this.snap = null;
      this.model = null;
      await this.resync();
      return await this.dispatchPrompt(text);
    } catch (e) {
      this.handleActionError(e);
      return false;
    } finally { this.sending = false; }
  }

  async stop() {
    const id = this.sessionId;
    if (!id || !this.chat.running) return;
    let err = false;
    try { await this.client.interrupt(id); }
    catch (e) { err = true; pushError(this.chat, mapRequestError(e)); }
    if (this.conn !== "live" || err) {
      await this.resync();
      return;
    }
    // Even with a live stream, the server may already be idle and emit no interrupt event: reconcile shortly if still running.
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => {
      this.stopTimer = undefined;
      if (!this.disposed && this.sessionId === id && this.chat.running) void this.resync();
    }, this.stopReconcileMs);
  }

  /** Answer an approval card. */
  async answerPermission(requestId: string, decision: "once" | "reject") {
    const id = this.sessionId;
    const p = this.chat.permissions.find((x) => x.id === requestId);
    if (!id || !p || p.status === "sending") return;
    p.status = "sending";
    const targetSessionId = p.sessionId || id;
    try {
      await this.client.replyPermission(targetSessionId, requestId, decision);
      this.chat.permissions = this.chat.permissions.filter((x) => x.id !== requestId);
    } catch (e) {
      if (e instanceof AgentApiError && e.status >= 400 && e.status < 500) {
        // already answered elsewhere (or the turn ended): drop the card and show the truth
        this.chat.permissions = this.chat.permissions.filter((x) => x.id !== requestId);
        void this.resync();
      } else {
        p.status = "pending";
        pushError(this.chat, mapRequestError(e));
      }
    }
  }

  /** Answer an interactive question card. */
  async answerQuestion(requestId: string, answers: string[][]) {
    const id = this.sessionId;
    const q = this.chat.questions.find((x) => x.id === requestId);
    if (!id || !q || q.status === "sending" || !this.client.replyQuestion) return;
    q.status = "sending";
    try {
      await this.client.replyQuestion(requestId, answers);
      this.chat.questions = this.chat.questions.filter((x) => x.id !== requestId);
    } catch (e) {
      if (e instanceof AgentApiError && e.status >= 400 && e.status < 500) {
        this.chat.questions = this.chat.questions.filter((x) => x.id !== requestId);
        void this.resync();
      } else {
        q.status = "pending";
        pushError(this.chat, mapRequestError(e));
      }
    }
  }

  /** Submit an answer to an interactive form (`form.created` / OpenCode 2.4.1 `question` tool). */
  async answerForm(formId: string, answer: FormAnswer) {
    const f = this.chat.forms.find((x) => x.id === formId);
    const sid = f?.sessionId || this.sessionId;
    if (!sid || !f || f.status === "sending" || !this.client.replyForm) return;
    f.status = "sending";
    try {
      await this.client.replyForm(sid, formId, answer);
      this.chat.forms = this.chat.forms.filter((x) => x.id !== formId);
    } catch (e) {
      if (e instanceof AgentApiError && e.status >= 400 && e.status < 500) {
        this.chat.forms = this.chat.forms.filter((x) => x.id !== formId);
        void this.resync();
      } else {
        f.status = "pending";
        pushError(this.chat, mapRequestError(e));
      }
    }
  }

  /** Cancel/dismiss an interactive form. */
  async cancelForm(formId: string, message?: string) {
    const f = this.chat.forms.find((x) => x.id === formId);
    const sid = f?.sessionId || this.sessionId;
    if (!sid || !f || f.status === "sending" || !this.client.cancelForm) return;
    f.status = "sending";
    try {
      await this.client.cancelForm(sid, formId, message);
      this.chat.forms = this.chat.forms.filter((x) => x.id !== formId);
    } catch (e) {
      if (e instanceof AgentApiError && e.status >= 400 && e.status < 500) {
        this.chat.forms = this.chat.forms.filter((x) => x.id !== formId);
        void this.resync();
      } else {
        f.status = "pending";
        pushError(this.chat, mapRequestError(e));
      }
    }
  }

  /** Dismiss an interactive question card. */
  async dismissQuestion(requestId: string) {
    const id = this.sessionId;
    const q = this.chat.questions.find((x) => x.id === requestId);
    if (!id || !q || q.status === "sending" || !this.client.rejectQuestion) return;
    q.status = "sending";
    try {
      await this.client.rejectQuestion(requestId);
      this.chat.questions = this.chat.questions.filter((x) => x.id !== requestId);
    } catch (e) {
      if (e instanceof AgentApiError && e.status >= 400 && e.status < 500) {
        this.chat.questions = this.chat.questions.filter((x) => x.id !== requestId);
        void this.resync();
      } else {
        q.status = "pending";
        pushError(this.chat, mapRequestError(e));
      }
    }
  }

  /** Switch to an existing conversation, persist it as active, and reload its full transcript. */
  async selectSession(id: string): Promise<void> {
    if (!id || this.disposed) return;
    if (id === this.sessionId) {
      await this.resync();
      return;
    }
    clearTimeout(this.reconcileTimer); this.reconcileTimer = undefined;
    clearTimeout(this.stopTimer); this.stopTimer = undefined;
    clearTimeout(this.resyncRetryTimer); this.resyncRetryTimer = undefined;
    this.resyncAttempts = 0;
    this.childSessionIds.clear();
    this.turnChanged = {};
    this.snap = null;
    this.model = null;
    this.sessionId = id;
    writeSessionId(this.workspaceId, id);
    const known = this.sessions.find((s) => s.id === id);
    const next = newChatState(this.rootsOf(), this.cwd);
    if (known?.title) next.title = known.title;
    this.chat = next;
    this.loading = true;
    try {
      await this.resync();
    } finally {
      this.loading = false;
    }
  }

  /** Rename a conversation inline. */
  async renameSession(id: string, rawTitle: string): Promise<boolean> {
    const title = rawTitle.trim();
    if (!id || !title || this.disposed) return false;
    try {
      await this.client.renameSession(id, title);
      const now = Date.now();
      this.sessions = this.sessions.map((s) =>
        s.id === id ? { ...s, title, time: { ...s.time, updated: now } } : s,
      );
      if (this.sessionId === id) this.chat.title = title;
      return true;
    } catch (e) {
      pushError(this.chat, mapRequestError(e));
      return false;
    }
  }

  /** Delete a conversation; if it was active, reset the transcript to a clean state. */
  async deleteSession(id: string): Promise<boolean> {
    if (!id || this.disposed) return false;
    try {
      try {
        await this.client.deleteSession(id);
      } catch (e) {
        if (!(e instanceof AgentApiError && e.status === 404)) throw e;
      }
      this.sessions = this.sessions.filter((s) => s.id !== id);
      if (this.activeSessions.has(id)) {
        const next = new Set(this.activeSessions);
        next.delete(id);
        this.activeSessions = next;
      }
      if (this.sessionId === id) {
        this.sessionId = null;
        this.chat = newChatState(this.rootsOf(), this.cwd);
        this.turnChanged = {}; this.snap = null; this.model = null;
        this.childSessionIds.clear();
        this.resyncAttempts = 0;
        clearTimeout(this.reconcileTimer); this.reconcileTimer = undefined;
        clearTimeout(this.stopTimer); this.stopTimer = undefined;
        clearTimeout(this.resyncRetryTimer); this.resyncRetryTimer = undefined;
        writeSessionId(this.workspaceId, null);
      }
      return true;
    } catch (e) {
      pushError(this.chat, mapRequestError(e));
      return false;
    }
  }

  /** Fresh conversation: stop anything running, forget the stored session, empty transcript (keeps older sessions in list). */
  async newConversation() {
    const old = this.sessionId;
    this.sessionId = null;
    this.chat = newChatState(this.rootsOf(), this.cwd);
    this.turnChanged = {}; this.snap = null; this.model = null;
    this.childSessionIds.clear();
    this.resyncAttempts = 0;
    clearTimeout(this.reconcileTimer); this.reconcileTimer = undefined;
    clearTimeout(this.stopTimer); this.stopTimer = undefined;
    clearTimeout(this.resyncRetryTimer); this.resyncRetryTimer = undefined;
    writeSessionId(this.workspaceId, null);
    if (old && this.activeSessions.has(old)) {
      const next = new Set(this.activeSessions);
      next.delete(old);
      this.activeSessions = next;
    }
    if (old) { try { await this.client.interrupt(old); } catch { /* idle already */ } }
  }

  dispose() {
    this.disposed = true;
    this.unsub?.(); this.unsub = null;
    clearTimeout(this.reconnTimer);
    clearTimeout(this.reconcileTimer);
    clearTimeout(this.stopTimer);
    clearTimeout(this.resyncRetryTimer);
    if (typeof window !== "undefined") window.removeEventListener("online", this.onlineHandler);
  }
}
