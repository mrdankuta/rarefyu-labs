/**
 * The ONE place in the web app that knows OpenCode's HTTP API (pinned 2.4.1, experimental `/api/*` surface).
 * Everything goes through our authenticated proxy:  /api/playgrounds/:id/agent/...  (apps/api/src/agent-proxy.ts).
 * The browser never sees the server password or the model key; cookies stay same-origin.
 * If OpenCode's API shifts, change this file (and events.ts for payload shapes), nothing else.
 */
import { normalizeCwd } from "./edits";
import { AgentApiError } from "./errors";
import type { AgentEvent } from "./events";
import type { PaletteCommand } from "./composer";
export type { PaletteCommand };

export type AgentState = "stopped" | "starting" | "healthy" | "unhealthy";
export interface AgentStatus { state: AgentState; version?: string; /** Server-side: this workspace has a class seat (model key). Never the key itself. */ keyed?: boolean; /** Safe positive integer context window limit of the active model, when known. */ contextLimit?: number }
export interface SessionInfo { id: string; parentID?: string; parentId?: string; title?: string; time?: { created?: number; updated?: number; idle?: number; busy?: number } }
export interface VcsInfo { branch: string; worktree?: string; dirty?: boolean }
export interface FormOption { value: string; label: string; description?: string }
export interface FormWhen { key: string; op: "eq" | "neq"; value: string | number | boolean }
export type FormValue = string | number | boolean | string[];
export interface FormField {
  key: string;
  type: "string" | "number" | "integer" | "boolean" | "multiselect" | "external";
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: FormWhen[];
  format?: "email" | "uri" | "date" | "date-time";
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  placeholder?: string;
  default?: FormValue;
  options?: FormOption[];
  custom?: boolean;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  url?: string;
}
export type FormAnswer = Record<string, FormValue>;
export interface FormInfo {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Record<string, unknown>;
  fields: FormField[];
}

/** Endpoint paths relative to the per-workspace proxy base. */
export const PATHS = {
  agent: "", // POST ensure/start, GET status
  sessions: "/api/session",
  session: (id: string) => `/api/session/${encodeURIComponent(id)}`,
  prompt: (id: string) => `/api/session/${encodeURIComponent(id)}/prompt`,
  interrupt: (id: string) => `/api/session/${encodeURIComponent(id)}/interrupt`,
  revert: (id: string) => `/api/session/${encodeURIComponent(id)}/revert`,
  revertStage: (id: string) => `/api/session/${encodeURIComponent(id)}/revert/stage`,
  revertCommit: (id: string) => `/api/session/${encodeURIComponent(id)}/revert/commit`,
  fork: (id: string) => `/api/session/${encodeURIComponent(id)}/fork`,
  move: (id: string) => `/api/session/${encodeURIComponent(id)}/move`,
  messages: (id: string) => `/api/session/${encodeURIComponent(id)}/message`,
  active: "/api/session/active",
  permissions: (id: string) => `/api/session/${encodeURIComponent(id)}/permission`,
  permissionReply: (id: string, req: string) => `/api/session/${encodeURIComponent(id)}/permission/${encodeURIComponent(req)}/reply`,
  questionReply: (req: string) => `/api/question/${encodeURIComponent(req)}/reply`,
  questionReject: (req: string) => `/api/question/${encodeURIComponent(req)}/reject`,
  forms: (id: string) => `/api/session/${encodeURIComponent(id)}/form`,
  formReply: (id: string, formId: string) => `/api/session/${encodeURIComponent(id)}/form/${encodeURIComponent(formId)}/reply`,
  formCancel: (id: string, formId: string) => `/api/session/${encodeURIComponent(id)}/form/${encodeURIComponent(formId)}`,
  events: "/api/event",
  location: "/api/location",
  vcs: "/api/vcs",
  commands: "/commands",
} as const;

export type ConnState = "connecting" | "live" | "reconnecting";

export interface PromptFileAttachment { uri: string; name?: string; mime?: string; }

export interface AgentClient {
  ensure(): Promise<AgentStatus>;
  status(): Promise<AgentStatus>;
  createSession(): Promise<SessionInfo>;
  listSessions(limit?: number): Promise<SessionInfo[]>;
  getSession(id: string): Promise<SessionInfo | null>;
  renameSession(id: string, title: string): Promise<void>;
  deleteSession(id: string): Promise<void>;
  /** Returns the id OpenCode gave the user message. */
  sendPrompt(sessionId: string, text: string, files?: PromptFileAttachment[]): Promise<string>;
  interrupt(sessionId: string): Promise<void>;
  /** Revert conversation history and workspace file edits to before `messageId`. */
  revertSession(sessionId: string, messageId: string): Promise<void>;
  /** Branch a new session from `messageId` without altering the original session. */
  forkSession(sessionId: string, messageId: string): Promise<SessionInfo>;
  /** The latest (up to 200) messages, oldest first. */
  listMessages(sessionId: string): Promise<any[]>;
  /** Session ids with a turn running right now. */
  activeSessionIds(): Promise<Set<string>>;
  /**
   * The agent server's working directory = the workspace root as the server spells it (host path for the local driver,
   * the container's workspace dir for Docker), plus its realpath if that differs. Fetched once per client and cached;
   * null if it could not be read (not cached, so a later call retries).
   */
  location(): Promise<string[] | null>;
  /** Active git branch/worktree for the workspace, or null if not a git repo or unavailable. */
  vcs(): Promise<VcsInfo | null>;
  /** Installed skills and OpenCode/built-in commands available for `/` palette autocomplete. */
  listCommands?(): Promise<PaletteCommand[]>;
  /** Set the active workspace-relative context directory (`""` = workspace root). */
  setDirectory?(dir: string): void;
  /** Get the active workspace-relative context directory (`""` = workspace root). */
  getDirectory?(): string;
  /** Move an existing session to a workspace-relative context directory (`""` = workspace root). */
  moveSession?(sessionId: string, directory?: string): Promise<void>;
  /** Permission requests the agent is waiting on for this session (empty when none). */
  listPermissions(sessionId: string): Promise<any[]>;
  /** Answer a permission request: once = allow this time, reject = deny. */
  replyPermission(sessionId: string, requestId: string, decision: "once" | "reject"): Promise<void>;
  /** Answer an interactive question (`question.asked`). */
  replyQuestion?(requestId: string, answers: string[][]): Promise<void>;
  /** Dismiss/reject an interactive question (`question.asked`). */
  rejectQuestion?(requestId: string): Promise<void>;
  /** Pending interactive forms (`form.created` / OpenCode 2.4.1 `question` tool). */
  listForms?(sessionId: string): Promise<FormInfo[]>;
  /** Submit an answer to a pending form. */
  replyForm?(sessionId: string, formId: string, answer: FormAnswer): Promise<void>;
  /** Cancel a pending form. */
  cancelForm?(sessionId: string, formId: string, message?: string): Promise<void>;
  /**
   * Subscribe to the server-wide event stream; reconnects with backoff. Returns an unsubscribe function
   * (with `.nudge()` to cut the current backoff wait, e.g. right after the agent was restarted).
   * `onConnect` runs on initial connection; `onReconnect` runs on subsequent reconnections.
   * `onFail` runs for every failed connection attempt, with the HTTP status (0 = network).
   */
  subscribe(h: { onEvent(e: AgentEvent): void; onState(s: ConnState): void; onConnect?(): void; onReconnect(): void; onFail?(status: number): void }): (() => void) & { nudge(): void };
}

/** Incremental SSE parser: feed text chunks, get complete `data:` payloads (comments/heartbeats are skipped). */
export function createSseParser(onData: (json: string) => void) {
  let buf = "";
  return (chunk: string) => {
    buf += chunk.replace(/\r\n/g, "\n");
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (data) onData(data);
    }
  };
}

/**
 * `GET /api/location` on 2.4.1 answers `{directory, project:{directory, canonical}}` (`canonical` is the realpath, which
 * can differ from `directory` through symlinks). Older/fake servers answer a bare JSON string. Returns every distinct
 * absolute spelling, or null if there is none.
 */
export function locationOf(body: unknown): string[] | null {
  const out = new Set<string>();
  const add = (v: unknown) => { if (typeof v === "string" && v.startsWith("/")) out.add(v.replace(/\/+$/, "") || "/"); };
  if (typeof body === "string") add(body);
  else if (body && typeof body === "object") {
    const b = body as any;
    for (const v of [b.directory, b.path, b.cwd, b.worktree, b.project?.directory, b.project?.canonical, b.project?.worktree]) add(v);
  }
  return out.size ? [...out] : null;
}

/** Parse `GET /api/vcs` (`{ data: { branch, worktree?, dirty? } }` or bare object) into `VcsInfo`, or `null` if unavailable. */
export function vcsOf(body: unknown): VcsInfo | null {
  if (!body || typeof body !== "object") return null;
  const raw = (body as any).data && typeof (body as any).data === "object" ? (body as any).data : (body as any);
  if (!raw || typeof raw !== "object") return null;
  const rawBranch = typeof raw.branch === "string" ? raw.branch.trim() : "";
  const worktree = typeof raw.worktree === "string" ? raw.worktree.trim() : "";
  const branch = rawBranch || (worktree ? worktree.split("/").filter(Boolean).pop() ?? "" : "");
  if (!branch) return null;
  const dirty = typeof raw.dirty === "boolean" ? raw.dirty : undefined;
  return { branch, ...(worktree ? { worktree } : {}), ...(dirty !== undefined ? { dirty } : {}) };
}

export function createAgentClient(opts: { base: string; fetch?: typeof fetch }): AgentClient {
  const f = (...a: Parameters<typeof fetch>) => (opts.fetch ?? fetch)(...a);
  let cwd = "";
  const url = (p: string, q?: Record<string, string | number>) => {
    const qs = q ? `?${new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)]))}` : "";
    return `${opts.base}${p}${qs}`;
  };

  async function call<T>(path: string, init?: RequestInit & { q?: Record<string, string | number> }): Promise<T> {
    const scoped = Boolean(cwd) && path !== PATHS.agent && path !== PATHS.location;
    const q = scoped ? { directory: cwd, ...(init?.q ?? {}) } : init?.q;
    let nextInit = init;
    if (scoped) {
      const headers = new Headers(init?.headers);
      if (!headers.has("x-opencode-directory")) headers.set("x-opencode-directory", cwd);
      nextInit = { ...init, headers };
    }
    let res: Response;
    try {
      res = await f(url(path, q), nextInit);
    } catch {
      throw new AgentApiError(0, undefined, "network"); // fetch rejected: offline / server unreachable
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new AgentApiError(res.status, typeof body?.state === "string" ? body.state : undefined);
    }
    return (await res.json().catch(() => ({}))) as T;
  }
  const json = (method: string, body?: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  let loc: Promise<string[] | null> | null = null;
  return {
    async ensure() { const st = await call<AgentStatus>(PATHS.agent, { method: "POST" }); loc = null; return st; }, // a (re)started server: ask again
    location() {
      return (loc ??= (async () => {
        try { return locationOf(await call<unknown>(PATHS.location)); } catch { return null; }
      })().then((v) => { if (v === null) loc = null; return v; }));
    },
    async vcs() {
      try { return vcsOf(await call<unknown>(PATHS.vcs)); } catch { return null; }
    },
    async listCommands() {
      try {
        const r = await call<{ commands?: PaletteCommand[] }>(PATHS.commands);
        return Array.isArray(r.commands) ? r.commands : [];
      } catch {
        return [];
      }
    },
    setDirectory(dir: string) { cwd = normalizeCwd(dir); },
    getDirectory() { return cwd; },
    status: () => call<AgentStatus>(PATHS.agent),
    async createSession() { return (await call<{ data: SessionInfo }>(PATHS.sessions, json("POST", {}))).data; },
    async listSessions(limit = 20) { return (await call<{ data: SessionInfo[] }>(PATHS.sessions, { q: { limit, order: "desc" } })).data ?? []; },
    async getSession(id) {
      try { return (await call<{ data: SessionInfo }>(PATHS.session(id))).data; }
      catch (e) { if (e instanceof AgentApiError && (e.status === 404 || e.status === 400)) return null; throw e; }
    },
    async renameSession(id, title) { await call(PATHS.session(id), json("PATCH", { title })); },
    async deleteSession(id) { await call(PATHS.session(id), { method: "DELETE" }); },
    async sendPrompt(sessionId, text, files) {
      const payload: Record<string, unknown> = { text };
      if (files?.length) {
        payload.files = files.map((file) => ({ uri: file.uri, ...(file.name ? { name: file.name } : {}) }));
      }
      const r = await call<{ data: { id: string } }>(PATHS.prompt(sessionId), json("POST", payload));
      return r.data.id;
    },
    async moveSession(sessionId, directory) {
      const target = normalizeCwd(directory ?? cwd);
      await call(PATHS.move(sessionId), {
        ...json("POST", { directory: target }),
        q: { directory: target },
        headers: { "content-type": "application/json", "x-opencode-directory": target },
      });
    },
    async interrupt(sessionId) { await call(PATHS.interrupt(sessionId), json("POST", {})); },
    async revertSession(sessionId, messageId) {
      await call(PATHS.revertStage(sessionId), json("POST", { messageID: messageId }));
      try {
        await call(PATHS.revertCommit(sessionId), { method: "POST" });
      } catch (e) {
        await call(PATHS.revert(sessionId), { method: "DELETE" }).catch(() => {});
        throw e;
      }
    },
    async forkSession(sessionId, messageId) {
      const r = await call<{ data?: SessionInfo } & Partial<SessionInfo>>(PATHS.fork(sessionId), json("POST", { before: messageId }));
      const s = r.data ?? r;
      if (!s?.id) throw new AgentApiError(500, undefined, "invalid fork session response");
      return s as SessionInfo;
    },
    // The server caps `limit` at 200 (400 above that). Take the newest page and return it oldest-first.
    async listMessages(sessionId) { return ((await call<{ data: any[] }>(PATHS.messages(sessionId), { q: { order: "desc", limit: 200 } })).data ?? []).reverse(); },
    async activeSessionIds() {
      const r = await call<{ data: Record<string, { type: string }> }>(PATHS.active);
      return new Set(Object.entries(r.data ?? {}).filter(([, v]) => v?.type === "running").map(([k]) => k));
    },
    async listPermissions(sessionId) { return (await call<{ data: any[] }>(PATHS.permissions(sessionId))).data ?? []; },
    async replyPermission(sessionId, requestId, decision) { await call(PATHS.permissionReply(sessionId, requestId), json("POST", { decision })); },
    async replyQuestion(requestId, answers) { await call(PATHS.questionReply(requestId), json("POST", { answers })); },
    async rejectQuestion(requestId) { await call(PATHS.questionReject(requestId), json("POST", {})); },
    async listForms(sessionId) { return (await call<{ data?: FormInfo[] }>(PATHS.forms(sessionId))).data ?? []; },
    async replyForm(sessionId, formId, answer) { await call(PATHS.formReply(sessionId, formId), json("POST", { answer })); },
    async cancelForm(sessionId, formId, message) {
      await call(PATHS.formCancel(sessionId, formId), { method: "DELETE", ...(message ? { q: { message } } : {}) });
    },
    subscribe(h) {
      let stopped = false;
      let wake: (() => void) | null = null;
      let ctl: AbortController | null = null;
      let attempt = 0;
      let first = true;
      const SILENCE_MS = 60_000; // heartbeats arrive well inside this; silence means a dead socket
      async function run() {
        while (!stopped) {
          ctl = new AbortController();
          let watchdog: ReturnType<typeof setTimeout> | undefined;
          const arm = () => { clearTimeout(watchdog); watchdog = setTimeout(() => ctl?.abort(), SILENCE_MS); };
          try {
            h.onState(first ? "connecting" : "reconnecting");
            const res = await f(url(PATHS.events), { headers: { accept: "text/event-stream" }, signal: ctl.signal });
            if (!res.ok || !res.body) throw new AgentApiError(res.status);
            attempt = 0;
            h.onState("live");
            if (first) h.onConnect?.();
            else h.onReconnect(); // events may have been missed while away: caller re-syncs history
            first = false;
            arm();
            const dec = new TextDecoder();
            const parse = createSseParser((data) => { try { h.onEvent(JSON.parse(data)); } catch { /* ignore a malformed frame */ } });
            const reader = res.body.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              arm();
              parse(dec.decode(value, { stream: true }));
            }
          } catch (e) {
            // dropped or aborted: reconnect below. A refused/aborted fetch has no status (0).
            h.onFail?.(e instanceof AgentApiError ? e.status : 0);
          }
          clearTimeout(watchdog);
          if (stopped) return;
          h.onState("reconnecting");
          first = false;
          // exponential backoff, capped; `nudge()` ends the wait early
          await new Promise<void>((r) => { const t = setTimeout(r, Math.min(8000, 400 * 2 ** attempt++)); wake = () => { clearTimeout(t); r(); }; });
          wake = null;
        }
      }
      void run();
      return Object.assign(() => { stopped = true; ctl?.abort(); wake?.(); }, { nudge: () => { attempt = 0; wake?.(); } });
    },
  };
}
