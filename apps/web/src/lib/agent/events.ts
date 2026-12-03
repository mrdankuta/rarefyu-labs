// Map OpenCode 2.4.1 events and stored messages to chat UI state. Pure and mutation-based (the Svelte
// controller holds the state in $state; tests hold a plain object). Shapes verified against a live 2.4.1
// server (see docs in the PR): events are `{id, type, data:{sessionID, ...}}`.
import { mapAgentError, isAbort, type StructuredError, type UiError } from "./errors";
import { editPathsOf, normalizeCwd, normPath, rootVariants } from "./edits";
import { permissionFromPayload, type UiPermission } from "./permissions";
import type { FormField } from "./api";

export type ToolStatus = "running" | "done" | "error";
export type UiPart =
  | { type: "text"; key: string; text: string }
  | { type: "tool"; id: string; name: string; status: ToolStatus; label: string; /** files this call writes (edit cards) */ paths?: string[]; /** Command output or the failure reason (shown collapsed when long). */ output?: string };
export interface UiAttachment { name: string; mime?: string; previewUrl?: string; }
export type UiMessage =
  | { kind: "user"; id: string; text: string; attachments?: UiAttachment[]; pending?: boolean }
  | { kind: "assistant"; id: string; parts: UiPart[] }
  | { kind: "stopped"; id: string }
  | { kind: "error"; id: string; error: UiError }
  | { kind: "notice"; id: string; text: string };

export interface UiQuestionItem {
  header?: string;
  question: string;
  options?: { label: string; description?: string }[];
  multiple?: boolean;
}
export interface UiQuestion {
  id: string;
  sessionId?: string;
  items: UiQuestionItem[];
  status: "pending" | "sending";
}
export interface UiForm {
  id: string;
  sessionId: string;
  title: string;
  fields: FormField[];
  status: "pending" | "sending";
}
export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface ChatState {
  messages: UiMessage[];
  /** A turn is in progress (between session.execution.started and succeeded/failed/interrupted). */
  running: boolean;
  /** The server is retrying after a model error (429 / 5xx); cleared when a step makes progress. */
  retry: { error: UiError; attempt: number } | null;
  /** Approvals the agent is waiting on (`permission.asked`). Empty in a normal lab: the workspace is pre-approved. */
  permissions: UiPermission[];
  /** Interactive questions the agent is waiting on (`question.asked`). */
  questions: UiQuestion[];
  /** Interactive forms the agent is waiting on (`form.created` / OpenCode 2.4.1 `question` tool). */
  forms: UiForm[];
  /** Live or restored conversation title (`session.renamed`). */
  title?: string;
  /** The agent server's working directory (the workspace root), once known. Tool-call paths are shown relative to it. */
  roots?: string[];
  /** Active workspace-relative context directory ("" = workspace root). */
  cwd?: string;
  /** Latest token usage reported for the active session, or null until known. */
  usage: TokenUsage | null;
}
export const newChatState = (roots?: string[], cwd?: string): ChatState => ({ messages: [], running: false, retry: null, permissions: [], questions: [], forms: [], usage: null, ...(roots ? { roots } : {}), ...(cwd ? { cwd } : {}) });

export interface AgentEvent { id?: string; type: string; data?: Record<string, any> }

// --- tool call -> one compact line ----------------------------------------------------------------------------
const clip = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Human label for a tool call, e.g. "Editing index.html". Input keys differ per tool; look at the common ones. */
export function toolLabel(name: string, input?: Record<string, unknown>, root?: string | string[] | null, cwd?: string | null): string {
  const i = input ?? {};
  const raw = str(i.path) || str(i.filePath) || str(i.file_path) || str(i.file) || str(i.filename);
  // models pass absolute host paths: show the workspace-relative (or cwd-relative) one (paths outside stay as given)
  let path = raw && rootVariants(root).length ? normPath(raw, root, cwd) || "." : raw;
  const baseCwd = normalizeCwd(cwd);
  if (raw && baseCwd && path && !path.startsWith("/")) {
    if (path === baseCwd) path = ".";
    else if (path.startsWith(`${baseCwd}/`)) path = path.slice(baseCwd.length + 1);
  }
  const n = name.toLowerCase();
  if (n === "read") return path ? `Reading ${clip(path)}` : "Reading a file";
  if (n === "write") return path ? `Writing ${clip(path)}` : "Writing a file";
  if (n === "edit" || n === "patch" || n === "multiedit" || n === "apply_patch") return path ? `Editing ${clip(path)}` : "Editing files";
  if (n === "bash" || n === "shell") { const c = str(i.command) || str(i.cmd); return c ? `Running ${clip(c.replace(/\s+/g, " "))}` : "Running a command"; }
  if (n === "glob" || n === "list" || n === "ls") return `Looking through ${clip(str(i.pattern) || path || "the project")}`;
  if (n === "grep" || n === "search" || n === "codesearch") return `Searching for ${clip(str(i.pattern) || str(i.query) || "text")}`;
  if (n === "webfetch" || n === "fetch") return `Fetching ${clip(str(i.url) || "a page")}`;
  if (n === "todowrite" || n === "todoread") return "Updating its to-do list";
  if (n === "task") return "Working with a helper agent";
  if (n === "question") return "Asking a question";
  return `Using ${name}`;
}

/** Text of a tool result (`content: [{type:"text", text}]`), minus OpenCode's internal <tool-repair> notes. Empty if none. */
export function toolOutput(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c && typeof c === "object" && (c as any).type === "text" && typeof (c as any).text === "string" ? (c as any).text : ""))
    .join("\n")
    .replace(/<tool-repair>[\s\S]*?<\/tool-repair>\s*/g, "")
    .trim();
}
/** Tools whose result text is just a confirmation ("Created file successfully"): not worth showing. */
const QUIET_TOOLS = new Set(["read", "write", "edit", "patch", "multiedit", "apply_patch", "glob", "list", "ls", "grep", "todowrite", "todoread"]);
const keepOutput = (name: string, status: ToolStatus) => status === "error" || !QUIET_TOOLS.has(name.toLowerCase());

// --- helpers --------------------------------------------------------------------------------------------------
function assistant(st: ChatState, id: string) {
  let m = st.messages.find((x) => x.kind === "assistant" && x.id === id) as Extract<UiMessage, { kind: "assistant" }> | undefined;
  if (!m) { m = { kind: "assistant", id, parts: [] }; st.messages.push(m); }
  return m;
}
function textPart(m: Extract<UiMessage, { kind: "assistant" }>, ordinal: number) {
  const key = `text-${ordinal}`;
  let p = m.parts.find((x) => x.type === "text" && x.key === key) as Extract<UiPart, { type: "text" }> | undefined;
  if (!p) { p = { type: "text", key, text: "" }; m.parts.push(p); }
  return p;
}
function toolPart(m: Extract<UiMessage, { kind: "assistant" }>, id: string, name?: string) {
  let p = m.parts.find((x) => x.type === "tool" && x.id === id) as Extract<UiPart, { type: "tool" }> | undefined;
  if (!p) { p = { type: "tool", id, name: name ?? "tool", status: "running", label: toolLabel(name ?? "tool") }; m.parts.push(p); }
  return p;
}
const nonNeg = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : undefined);
const firstNum = (...vals: unknown[]): number | undefined => {
  for (const v of vals) { const n = nonNeg(v); if (n !== undefined) return n; }
  return undefined;
};

/** Parse token usage from `session.usage.updated` or assistant message metadata. Returns `null` if no numeric token fields exist. */
export function parseTokenUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const cache = r.cache && typeof r.cache === "object" ? (r.cache as Record<string, unknown>) : undefined;
  const input = firstNum(r.input, r.inputTokens, r.input_tokens, r.promptTokens, r.prompt_tokens);
  const baseOutput = firstNum(r.output, r.outputTokens, r.output_tokens, r.completionTokens, r.completion_tokens);
  const reasoning = firstNum(r.reasoning, r.reasoningTokens, r.reasoning_tokens);
  const output = baseOutput !== undefined || reasoning !== undefined ? (baseOutput ?? 0) + (reasoning ?? 0) : undefined;
  const cacheRead = firstNum(cache?.read, r.cacheRead, r.cache_read, r.cacheReadTokens, r.cachedInputTokens, r.cached_input_tokens);
  const cacheWrite = firstNum(cache?.write, r.cacheWrite, r.cache_write, r.cacheWriteTokens, r.cacheCreationInputTokens, r.cache_creation_input_tokens);
  const explicitTotal = firstNum(r.total, r.totalTokens, r.total_tokens);
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined && explicitTotal === undefined) {
    return null;
  }
  const i = input ?? 0;
  const o = output ?? 0;
  const cr = cacheRead ?? 0;
  const cw = cacheWrite ?? 0;
  const total = Math.max(explicitTotal ?? 0, i + o + cr + cw);
  return { input: i, output: o, cacheRead: cr, cacheWrite: cw, total };
}
let seq = 0;
const localId = (p: string) => `${p}-${Date.now().toString(36)}-${seq++}`;

/** Optimistic user bubble; `adoptUserId` swaps in the server id once the prompt is accepted. */
export function addPendingUser(st: ChatState, text: string, attachments?: UiAttachment[]): string {
  const id = localId("local");
  st.messages.push({ kind: "user", id, text, ...(attachments?.length ? { attachments } : {}), pending: true });
  return id;
}

function attachmentsOf(raw: unknown): UiAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: UiAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const uri = str(rec.uri) || str(rec.path);
    const leaf = uri ? decodeURIComponent(uri.split("/").pop() ?? "").replace(/^[a-z0-9]+-/, "") : "";
    const name = str(rec.name) || leaf || "attachment";
    const mime = str(rec.mime) || undefined;
    out.push({ name, ...(mime ? { mime } : {}) });
  }
  return out.length ? out : undefined;
}
export function adoptUserId(st: ChatState, localIdv: string, serverId: string) {
  const m = st.messages.find((x) => x.kind === "user" && x.id === localIdv);
  if (!m) return;
  // the SSE echo may already have added the server's copy: drop ours then
  if (st.messages.some((x) => x.kind === "user" && x.id === serverId)) { st.messages.splice(st.messages.indexOf(m), 1); return; }
  m.id = serverId; (m as any).pending = false;
}
export function failPendingUser(st: ChatState, localIdv: string) {
  const i = st.messages.findIndex((x) => x.kind === "user" && x.id === localIdv);
  if (i >= 0) st.messages.splice(i, 1);
}
export function pushError(st: ChatState, error: UiError) {
  st.messages.push({ kind: "error", id: localId("err"), error });
}

export function questionFromPayload(d: Record<string, any> | undefined): UiQuestion | null {
  if (!d) return null;
  const id = str(d.id) || str(d.requestID);
  if (!id) return null;
  const sessionId = str(d.sessionID) || str(d.sessionId) || undefined;
  const parseOpts = (raw: unknown) => Array.isArray(raw)
    ? raw.map((o: any) => (typeof o === "string" ? { label: o } : o && typeof o === "object" && typeof o.label === "string" ? { label: o.label, ...(typeof o.description === "string" && o.description ? { description: o.description } : {}) } : null))
      .filter((x): x is { label: string; description?: string } => !!x)
    : undefined;
  const items: UiQuestionItem[] = Array.isArray(d.questions) && d.questions.length
    ? d.questions.map((q: any) => {
      const options = parseOpts(q?.options);
      return {
        ...(str(q?.header) ? { header: str(q.header) } : {}),
        question: str(q?.question) || str(q?.prompt) || str(q?.text) || "The agent is waiting for your input.",
        ...(options?.length ? { options } : {}),
        ...(q?.multiple ? { multiple: true } : {}),
      };
    })
    : (() => {
      const options = parseOpts(d.options);
      return [{
        ...(str(d.header) ? { header: str(d.header) } : {}),
        question: str(d.question) || str(d.prompt) || str(d.text) || "The agent is waiting for your input.",
        ...(options?.length ? { options } : {}),
        ...(d.multiple ? { multiple: true } : {}),
      }];
    })();
  return { id, ...(sessionId ? { sessionId } : {}), items, status: "pending" };
}

export function formFromPayload(d: Record<string, any> | undefined): UiForm | null {
  if (!d) return null;
  const f = d.form && typeof d.form === "object" ? (d.form as Record<string, any>) : d;
  const id = str(f.id);
  const sessionId = str(f.sessionID) || str(f.sessionId);
  if (!id || !sessionId || !Array.isArray(f.fields)) return null;
  const fields: FormField[] = f.fields.filter(
    (x: any): x is FormField => !!x && typeof x === "object" && typeof x.key === "string" && typeof x.type === "string",
  );
  return {
    id,
    sessionId,
    title: str(f.title) || "Input required",
    fields,
    status: "pending",
  };
}

function finalizeRunningTools(st: ChatState, messageId?: string) {
  for (const m of st.messages) {
    if (m.kind !== "assistant") continue;
    if (messageId && m.id !== messageId) continue;
    for (const p of m.parts) if (p.type === "tool" && p.status === "running") p.status = "error";
  }
}

function pushDedupedError(st: ChatState, e: UiError | null) {
  if (!e) return;
  const last = st.messages.at(-1);
  if (last?.kind === "error" && last.error.kind === e.kind) return;
  pushError(st, e);
}

// --- live events ----------------------------------------------------------------------------------------------
/** Apply one live event for the CURRENT session (caller filters by data.sessionID). Unknown events are ignored. */
export function applyEvent(st: ChatState, ev: AgentEvent): void {
  const d = ev.data ?? {};
  switch (ev.type) {
    case "session.inbox.enqueued": {
      // a user prompt (from this panel or another surface). Ours is already shown optimistically.
      const item = d.item;
      if (item?.type !== "user") return;
      const text = str(item.payload?.text);
      const attachments = attachmentsOf(item.payload?.files);
      const id = str(d.inboxID);
      if (!id || st.messages.some((x) => x.kind === "user" && x.id === id)) return;
      const pending = st.messages.find((x) => x.kind === "user" && x.pending && x.text === text);
      if (pending) {
        pending.id = id;
        (pending as any).pending = false;
        if (pending.kind === "user" && !pending.attachments && attachments) pending.attachments = attachments;
        return;
      }
      st.messages.push({ kind: "user", id, text, ...(attachments ? { attachments } : {}) });
      return;
    }
    case "session.execution.started":
      st.running = true; st.retry = null; return;
    case "session.execution.succeeded":
      st.running = false; st.retry = null; st.permissions = []; st.questions = []; st.forms = []; finalizeRunningTools(st); return;
    case "session.execution.interrupted":
      st.running = false; st.retry = null; st.permissions = []; st.questions = []; st.forms = []; finalizeRunningTools(st);
      st.messages.push({ kind: "stopped", id: localId("stop") });
      return;
    case "session.execution.failed": {
      st.running = false; st.retry = null; st.permissions = []; st.questions = []; st.forms = []; finalizeRunningTools(st);
      if (isAbort(d.error)) { st.messages.push({ kind: "stopped", id: localId("stop") }); return; }
      pushDedupedError(st, mapAgentError(d.error));
      return;
    }
    case "session.step.started":
      st.running = true; assistant(st, str(d.assistantMessageID)); return;
    case "session.step.failed": {
      if (isAbort(d.error)) return;
      finalizeRunningTools(st, str(d.assistantMessageID) || undefined);
      st.running = false; st.retry = null;
      pushDedupedError(st, mapAgentError(d.error));
      return;
    }
    case "session.step.first-token":
      st.retry = null; return;
    case "session.retry.scheduled": {
      st.running = true;
      const e = mapAgentError(d.error);
      if (e) st.retry = { error: e, attempt: Number(d.attempt) || 0 };
      return;
    }
    case "session.text.started":
      textPart(assistant(st, str(d.assistantMessageID)), Number(d.ordinal) || 0); return;
    case "session.text.delta":
      textPart(assistant(st, str(d.assistantMessageID)), Number(d.ordinal) || 0).text += str(d.delta); return;
    case "session.text.ended": {
      const p = textPart(assistant(st, str(d.assistantMessageID)), Number(d.ordinal) || 0);
      if (typeof d.text === "string") p.text = d.text; // authoritative final text
      return;
    }
    case "session.tool.input.started": {
      const p = toolPart(assistant(st, str(d.assistantMessageID)), str(d.id), str(d.name));
      p.name = str(d.name) || p.name; p.label = toolLabel(p.name); return;
    }
    case "session.tool.called": {
      const p = toolPart(assistant(st, str(d.assistantMessageID)), str(d.id));
      p.label = toolLabel(p.name, d.input, st.roots, st.cwd); p.paths = editPathsOf(p.name, d.input, st.roots, st.cwd); return;
    }
    case "session.tool.success": {
      const p = toolPart(assistant(st, str(d.assistantMessageID)), str(d.id));
      p.status = "done";
      const out = toolOutput(d.content);
      if (out && keepOutput(p.name, "done")) p.output = out;
      return;
    }
    case "session.tool.failed": {
      const p = toolPart(assistant(st, str(d.assistantMessageID)), str(d.id));
      p.status = "error";
      const out = toolOutput(d.content) || str(d.error?.message);
      if (out) p.output = out;
      return;
    }
    case "permission.asked": {
      const perm = permissionFromPayload(d);
      if (perm && !st.permissions.some((x) => x.id === perm.id)) st.permissions.push(perm);
      return;
    }
    case "permission.replied":
    case "permission.rejected":
      st.permissions = st.permissions.filter((x) => x.id !== str(d.requestID));
      return;
    case "question.asked": {
      const q = questionFromPayload(d);
      if (q && !st.questions.some((x) => x.id === q.id)) st.questions.push(q);
      return;
    }
    case "question.replied":
    case "question.rejected":
    case "question.answered": {
      const qid = str(d.requestID) || str(d.id);
      if (qid) st.questions = st.questions.filter((x) => x.id !== qid);
      return;
    }
    case "form.created": {
      const f = formFromPayload(d);
      if (f && !st.forms.some((x) => x.id === f.id)) st.forms.push(f);
      return;
    }
    case "form.replied":
    case "form.cancelled": {
      const fid = str(d.id) || str(d.formID);
      if (fid) st.forms = st.forms.filter((x) => x.id !== fid);
      return;
    }
    case "session.renamed": {
      const title = str(d.title).trim();
      if (title) st.title = title;
      return;
    }
    case "session.usage.updated": {
      const u = parseTokenUsage(d.usage ?? d.tokens ?? d);
      if (u && u.total > 0) st.usage = u;
      return;
    }
    default:
      return;
  }
}

// --- history --------------------------------------------------------------------------------------------------
/** Rebuild UI state from `GET /api/session/:id/message?order=desc` (oldest first). */
export function stateFromMessages(msgs: any[], running = false, roots?: string[], cwd?: string): ChatState {
  const st = newChatState(roots, cwd);
  st.running = running;
  for (const m of msgs) {
    if (m.type === "user") {
      const attachments = attachmentsOf(m.files ?? m.payload?.files);
      st.messages.push({ kind: "user", id: m.id, text: str(m.text), ...(attachments ? { attachments } : {}) });
    } else if (m.type === "assistant") {
      const parts: UiPart[] = [];
      let ord = 0;
      for (const c of m.content ?? []) {
        if (c.type === "text" && c.text) parts.push({ type: "text", key: `text-${ord++}`, text: c.text });
        else if (c.type === "tool") {
          const s = c.state?.status;
          const status: ToolStatus = s === "completed" ? "done" : s === "error" ? "error" : "running";
          const out = toolOutput(c.state?.content) || (status === "error" ? str(c.state?.error?.message) : "");
          parts.push({ type: "tool", id: c.id, name: c.name, status, label: toolLabel(c.name, c.state?.input, roots, cwd), paths: editPathsOf(c.name, c.state?.input, roots, cwd), ...(out && keepOutput(c.name, status) ? { output: out } : {}) });
        }
      }
      // a tool that never finished in a stored turn is not running any more
      if (!running) for (const p of parts) if (p.type === "tool" && p.status === "running") p.status = "error";
      if (parts.length) st.messages.push({ kind: "assistant", id: m.id, parts });
      if (m.retry && running) { const e = mapAgentError(m.retry.error); if (e) st.retry = { error: e, attempt: Number(m.retry.attempt) || 0 }; }
      const u = parseTokenUsage(m.usage ?? m.tokens ?? m.metadata?.usage ?? m.metadata?.tokens);
      if (u && u.total > 0) st.usage = u;
    } else if (m.type === "idle") {
      if (m.outcome === "interrupted") st.messages.push({ kind: "stopped", id: m.id });
      else if (m.outcome === "failed") {
        if (isAbort(m.error as StructuredError)) st.messages.push({ kind: "stopped", id: m.id });
        else { const e = mapAgentError(m.error); if (e) st.messages.push({ kind: "error", id: m.id, error: e }); }
      }
    }
  }
  return st;
}

/**
 * Rebuild the transcript from a server snapshot while keeping what only exists locally: notices, local errors and a
 * prompt that is still being sent. Pure (tested).
 */
export function mergeSnapshot(snapshot: ChatState, old: ChatState): ChatState {
  const st = snapshot;
  if (!st.title && old.title) st.title = old.title;
  if (st.running && old.questions.length > 0 && st.questions.length === 0) {
    st.questions = old.questions;
  }
  if (st.running && old.forms.length > 0 && st.forms.length === 0) {
    st.forms = old.forms;
  }
  if (st.usage === null && old.usage !== null && st.messages.length > 0) {
    st.usage = old.usage;
  }
  for (const m of old.messages) {
    if (m.kind === "notice" || (m.kind === "error" && m.id.startsWith("err-"))) st.messages.push(m);
    else if (m.kind === "user" && m.pending && !st.messages.some((x) => x.kind === "user" && x.text === m.text && !old.messages.some((o) => o.id === x.id))) {
      st.messages.push(m); st.running = true; // the prompt is on its way: keep the optimistic bubble and the working state
    }
  }
  return st;
}

/** Model id of the newest assistant message that names one (`model: {id, providerID}` on 2.4.1). */
export function modelOf(msgs: any[]): string | null {
  for (let i = msgs.length - 1; i >= 0; i--) { const m = msgs[i]; if (m?.type === "assistant" && typeof m.model?.id === "string" && m.model.id) return m.model.id; }
  return null;
}
