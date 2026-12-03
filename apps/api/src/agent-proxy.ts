/**
 * Authenticated reverse proxy to a workspace's agent server (spec #50).
 *
 *   POST /api/playgrounds/:id/agent        start on demand (idempotent), returns status
 *   GET  /api/playgrounds/:id/agent        status (read-only)
 *   ANY  /api/playgrounds/:id/agent/api/*  proxied to the workspace's own  /api/*
 *
 * Deliberate surface choice: the WHOLE upstream /api/* surface is forwarded for
 * now (sessions, prompt, message, diff, revert, event, fs, vcs, pty, ...), since
 * the chat panel (#51) needs most of it and the experimental API is churning.
 * Narrow it to an allow-list once the panel's needs settle. What bounds it:
 *  - ownership: same rule as every /api/playgrounds/:id/* route (injected `access`);
 *  - the upstream origin comes from the driver, never from the client, and only
 *    paths under /api/ are forwarded (no other host, no static UI, no /openapi.json);
 *  - the server runs in the workspace dir as the learner, so it can see exactly
 *    what the learner's own terminal can see inside their container, nothing more;
 *  - client Authorization/Cookie never reach it and the server password never reaches the client.
 */
import { sidFromHeaders } from "./session-cookie";
import { Hono } from "hono";
import type { AgentServers, AgentTarget } from "./agent-server";
import { createSseRedactor, redactJsonText } from "./agent-redact";
import { mergeCommands, parseUpstreamCommands, type PaletteCommand } from "./agent-skills";
import { trackConn } from "./conns";
import { resolveInside } from "./drivers/paths";

export type Access = "ok" | "denied" | "missing" | "paused" | "unavailable";

export interface AgentRouteDeps {
  servers: AgentServers;
  /** Ownership check, the same rule as the other workspace routes. */
  access(headers: Headers, id: string): Promise<Access>;
  /** Does this workspace have a class seat (model key)? Reported in the status so the chat can warn when not. */
  keyed?(id: string): boolean;
  /** Test-only (E2E_TEST_HOOKS=1): lets a browser test crash the workspace's agent server. Never set in production. */
  testHooks?: boolean;
  /** Interval for SSE `: keepalive\n\n` comments when upstream is silent (default 25000ms). */
  keepaliveMs?: number;
  /** Workspace root path for clamping `?directory=` and `x-opencode-directory` (fail-closed when omitted). */
  workspaceRoot?: (id: string) => string | Promise<string>;
  /** Installed skills visible to the workspace's agent (name + description). */
  listSkills?: (id: string) => Promise<{ name: string; description: string }[]>;
}

const HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"];

/**
 * Map a request path under `/api/playgrounds/:id/agent` to the upstream path, or null if it
 * is not allowed (outside /api/, traversal, encoded separators, control chars).
 */
/**
 * Upstream surfaces a browser must never reach: they hand back or change the model key
 * (GET /api/credential returns the key in plaintext, verified on 2.4.1; /api/config and /api/model*
 * echo provider settings; /api/integration/* connects keys). The chat panel needs none of them
 * and the API itself talks to the server directly when it installs the seat key.
 */
const BLOCKED = /^\/api\/(credential|integration|config|provider|model|experimental\/config)(\/|$)/i;

export function upstreamPath(id: string, pathname: string): string | null {
  const prefix = `/api/playgrounds/${id}/agent`;
  if (!pathname.startsWith(`${prefix}/api/`)) return null;
  const rest = pathname.slice(prefix.length); // "/api/..."
  if (/%(2f|5c|00)/i.test(rest) || /[\\\u0000-\u001f]/.test(rest)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(rest); } catch { return null; }
  if (decoded.includes("\\") || decoded.split("/").some((s) => s === ".." || s === ".")) return null;
  if (rest.includes("//")) return null;
  if (BLOCKED.test(decoded)) return null;
  return rest;
}

/**
 * Clamp a requested OpenCode context directory strictly inside `workspaceRoot`.
 * Accepts either a relative path (e.g. "src/app") or an absolute path inside `workspaceRoot`.
 * Rejects traversal, backslashes, encoded separators/dots, control chars, or external paths.
 */
export function clampAgentDirectory(workspaceRoot: string, raw: string): string | null {
  if (typeof workspaceRoot !== "string" || typeof raw !== "string") return null;
  const root = workspaceRoot.trim().replace(/\/+$/, "");
  if (!root.startsWith("/") || root === "/") return null;
  if (/[\u0000-\u001f\u007f\\]/.test(raw) || /%(2f|5c|00|2e)/i.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === ".") return root;
  if (trimmed.startsWith("/")) {
    const c = trimmed.replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
    if (c.split("/").some((s) => s === ".." || s === ".")) return null;
    if (c !== root && !c.startsWith(`${root}/`)) return null;
    return c;
  }
  if (trimmed.split("/").some((s) => s === "..")) return null;
  try {
    return resolveInside(root, trimmed);
  } catch {
    return null;
  }
}

/**
 * Clamp a prompt attachment path or `file://` URI strictly inside `workspaceRoot`.
 * Rejects traversal, control chars, non-`file:` schemes, and the workspace root itself.
 */
export function clampPromptFileUri(workspaceRoot: string, raw: string): string | null {
  if (typeof workspaceRoot !== "string" || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    if (!/^file:\/\//i.test(trimmed)) return null;
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "file:" || u.hostname) return null;
      candidate = decodeURIComponent(u.pathname);
    } catch {
      return null;
    }
  }
  const root = workspaceRoot.trim().replace(/\/+$/, "");
  const clamped = clampAgentDirectory(root, candidate);
  if (!clamped || clamped === root) return null;
  return `file://${encodeURI(clamped)}`;
}

export function sanitizeAgentDirectory(
  url: URL,
  headers: Headers,
  workspaceRoot?: string,
): { ok: true; search: string; directory?: string } | { ok: false; error: string } {
  const qVals = url.searchParams.getAll("directory");
  const hVal = headers.get("x-opencode-directory");
  if (qVals.length > 1) return { ok: false, error: "multiple directory parameters are not allowed" };
  if (qVals.length === 0 && hVal === null) return { ok: true, search: url.search };
  if (!workspaceRoot) return { ok: false, error: "context directory is not available for this workspace" };
  const qClamped = qVals.length === 1 ? clampAgentDirectory(workspaceRoot, qVals[0]!) : null;
  if (qVals.length === 1 && qClamped === null) return { ok: false, error: "invalid context directory" };
  const hClamped = hVal !== null ? clampAgentDirectory(workspaceRoot, hVal) : null;
  if (hVal !== null && hClamped === null) return { ok: false, error: "invalid context directory" };
  if (qClamped !== null && hClamped !== null && qClamped !== hClamped) {
    return { ok: false, error: "conflicting context directory" };
  }
  const clamped = (qClamped ?? hClamped)!;
  const params = new URLSearchParams(url.searchParams);
  params.set("directory", clamped);
  return { ok: true, search: `?${params.toString()}`, directory: clamped };
}

/** Headers for the upstream request: client credentials dropped, server credentials injected. */
export function upstreamHeaders(incoming: Headers, t: AgentTarget, directory?: string): Headers {
  const h = new Headers(incoming);
  for (const k of HOP) h.delete(k);
  h.delete("authorization");
  h.delete("cookie");
  h.delete("x-opencode-directory");
  h.set("authorization", t.authorization);
  h.set("accept-encoding", "identity"); // relay bytes untouched (SSE frames must not be re-chunked by a decompressor)
  if (directory) h.set("x-opencode-directory", directory);
  return h;
}

const SSE_KEEPALIVE_MS = 25_000;
const KEEPALIVE_FRAME = new TextEncoder().encode(": keepalive\n\n");

async function stream(res: Response, opts?: { onClose?: () => void; keepaliveMs?: number }): Promise<Response> {
  const h = new Headers(res.headers);
  h.delete("set-cookie"); // upstream must never set cookies on our origin
  h.delete("content-encoding");
  if ((h.get("content-type") ?? "").includes("text/event-stream")) {
    h.set("cache-control", "no-cache, no-transform");
    h.set("x-accel-buffering", "no");
  }
  let body: BodyInit | null = res.body;
  // JSON (sessions, messages, errors): scrub provider-error detail before it reaches the browser (agent-redact.ts)
  if (res.body && (h.get("content-type") ?? "").includes("application/json")) {
    h.delete("content-length");
    return new Response(redactJsonText(await res.text()), { status: res.status, statusText: res.statusText, headers: h });
  }
  if (res.body && (h.get("content-type") ?? "").includes("text/event-stream")) {
    const redact = createSseRedactor();
    const keepaliveMs = opts?.keepaliveMs ?? SSE_KEEPALIVE_MS;
    // When the agent server dies mid-stream the upstream body errors. End OUR response cleanly instead of aborting
    // it: an abrupt close can be swallowed by an intermediate proxy (the dev proxy keeps the socket open), leaving the
    // browser's stream silently dead. A clean end makes the client reconnect, learn the server is gone and recover.
    const reader = res.body.getReader();
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      opts?.onClose?.();
    };
    body = new ReadableStream({
      start(c) {
        const arm = () => {
          clearTimeout(timer);
          if (closed || keepaliveMs <= 0) return;
          timer = setTimeout(() => {
            if (closed) return;
            try { c.enqueue(KEEPALIVE_FRAME); arm(); } catch { cleanup(); }
          }, keepaliveMs);
        };
        arm();
        void (async () => {
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done || closed) break;
              const out = redact.push(value);
              if (out && !closed) { c.enqueue(out); arm(); }
            }
          } catch { /* upstream died mid-stream: close cleanly so client reconnects */ }
          finally {
            const wasClosed = closed;
            cleanup();
            if (!wasClosed) { try { c.close(); } catch { /* already closed */ } }
          }
        })();
      },
      cancel(reason) {
        cleanup();
        return reader.cancel(reason).catch(() => {});
      },
    });
  }
  return new Response(body, { status: res.status, statusText: res.statusText, headers: h });
}

export function agentRoutes(deps: AgentRouteDeps) {
  const r = new Hono();
  const gate = async (c: any) => {
    const a = await deps.access(c.req.raw.headers, c.req.param("id"));
    if (a === "missing") return c.json({ error: "playground not found" }, 404);
    if (a === "denied") return c.json({ error: "not your workspace" }, 403);
    if (a === "paused") return c.json({ error: "workspaces are paused right now" }, 503);
    if (a === "unavailable") return c.json({ error: "the class service is unreachable right now — try again in a moment" }, 503);
    return null;
  };

  r.get("/api/playgrounds/:id/agent", async (c) => {
    const denied = await gate(c);
    if (denied) return denied;
    const id = c.req.param("id");
    return c.json({ ...(await deps.servers.status(id)), keyed: deps.keyed?.(id) ?? false });
  });

  r.post("/api/playgrounds/:id/agent", async (c) => {
    const denied = await gate(c);
    if (denied) return denied;
    try {
      const id = c.req.param("id");
      return c.json({ ...(await deps.servers.start(id)), keyed: deps.keyed?.(id) ?? false });
    } catch (err) {
      return c.json({ error: (err as Error).message, state: "unhealthy" }, 503);
    }
  });

  if (deps.testHooks) {
    // Simulates a crash / hibernate for the resilience e2e: the server process is killed, nothing else changes.
    r.post("/api/playgrounds/:id/agent/_test/kill", async (c) => {
      const denied = await gate(c);
      if (denied) return denied;
      await deps.servers.crash(c.req.param("id"));
      return c.json({ ok: true });
    });
  }

  r.get("/api/playgrounds/:id/agent/commands", async (c) => {
    const denied = await gate(c);
    if (denied) return denied;
    const id = c.req.param("id");
    const url = new URL(c.req.url);
    const root = deps.workspaceRoot ? await deps.workspaceRoot(id) : undefined;
    const dirCheck = sanitizeAgentDirectory(url, c.req.raw.headers, root);
    if (!dirCheck.ok) return c.json({ error: dirCheck.error }, 400);

    let upstream: PaletteCommand[] = [];
    try {
      const t = await deps.servers.target(id);
      if (t) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 2000);
        try {
          const qs = dirCheck.directory ? `?directory=${encodeURIComponent(dirCheck.directory)}` : "";
          const headers = new Headers({ authorization: t.authorization, accept: "application/json" });
          if (dirCheck.directory) headers.set("x-opencode-directory", dirCheck.directory);
          const res = await fetch(`${t.origin}/api/command${qs}`, { headers, signal: ac.signal });
          if (res.ok) {
            upstream = parseUpstreamCommands(await res.json().catch(() => null));
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch {
      // Upstream command list is best-effort; fall back to skills + builtins.
    }

    let skills: PaletteCommand[] = [];
    if (deps.listSkills) {
      try {
        const raw = await deps.listSkills(id);
        skills = raw.map((s) => ({ name: s.name, description: s.description, source: "skill" as const }));
      } catch {
        skills = [];
      }
    }

    return c.json({ commands: mergeCommands(upstream, skills) });
  });

  r.all("/api/playgrounds/:id/agent/*", async (c) => {
    const denied = await gate(c);
    if (denied) return denied;
    const id = c.req.param("id");
    const url = new URL(c.req.url);
    const path = upstreamPath(id, url.pathname);
    if (path === null) return c.json({ error: "not found" }, 404);
    const root = deps.workspaceRoot ? await deps.workspaceRoot(id) : undefined;
    const dirCheck = sanitizeAgentDirectory(url, c.req.raw.headers, root);
    if (!dirCheck.ok) return c.json({ error: dirCheck.error }, 400);
    const t = await deps.servers.target(id);
    if (!t) return c.json({ error: "agent server is not running", state: "stopped" }, 503);
    const method = c.req.method;
    // Aborted when the client goes away (e.g. SSE tab closed) AND when the seat ends or moves to another device.
    const ctl = new AbortController();
    c.req.raw.signal.addEventListener("abort", () => ctl.abort());
    const untrack = trackConn(id, () => ctl.abort(), sidFromHeaders(c.req.raw.headers));
    ctl.signal.addEventListener("abort", untrack);
    const headers = upstreamHeaders(c.req.raw.headers, t, dirCheck.directory);
    const init: RequestInit & { duplex?: string } = {
      method,
      headers,
      redirect: "manual",
      signal: ctl.signal,
    };
    const isPrompt = method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(path);
    const needsDirBody =
      Boolean(dirCheck.directory) &&
      method === "POST" &&
      (path === "/api/session" || /^\/api\/session\/[^/]+\/move$/.test(path));
    if (needsDirBody) {
      const rawText = await c.req.text().catch(() => "");
      let parsed: Record<string, unknown> = {};
      if (rawText.trim()) {
        try {
          const v = JSON.parse(rawText);
          if (v && typeof v === "object" && !Array.isArray(v)) parsed = v as Record<string, unknown>;
        } catch {
          /* fall back to empty object */
        }
      }
      if (path === "/api/session") {
        const loc = parsed.location && typeof parsed.location === "object" && !Array.isArray(parsed.location)
          ? (parsed.location as Record<string, unknown>)
          : {};
        parsed.location = { ...loc, directory: dirCheck.directory };
      } else {
        parsed.directory = dirCheck.directory;
      }
      headers.set("content-type", "application/json");
      headers.delete("content-length");
      init.body = JSON.stringify(parsed);
    } else if (isPrompt) {
      const rawText = await c.req.text().catch(() => "");
      let parsed: Record<string, unknown> | null = null;
      if (rawText.trim()) {
        try {
          const v = JSON.parse(rawText);
          if (v && typeof v === "object" && !Array.isArray(v)) parsed = v as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      if (parsed && Array.isArray(parsed.files) && parsed.files.length > 0) {
        if (!root) {
          untrack();
          return c.json({ error: "context directory is not available for this workspace" }, 400);
        }
        const clampedFiles: { uri: string; name?: string }[] = [];
        for (const item of parsed.files) {
          const rec = item && typeof item === "object" ? (item as Record<string, unknown>) : null;
          const rawUri = typeof rec?.uri === "string" ? rec.uri : typeof rec?.path === "string" ? rec.path : "";
          const uri = clampPromptFileUri(root, rawUri);
          if (!uri) {
            untrack();
            return c.json({ error: "invalid attachment path" }, 400);
          }
          clampedFiles.push({
            uri,
            ...(typeof rec?.name === "string" && rec.name ? { name: rec.name } : {}),
          });
        }
        parsed.files = clampedFiles;
        headers.set("content-type", "application/json");
        headers.delete("content-length");
        init.body = JSON.stringify(parsed);
      } else {
        init.body = rawText;
      }
    } else if (method !== "GET" && method !== "HEAD") {
      init.body = c.req.raw.body;
      init.duplex = "half";
    }
    try {
      const res = await stream(await fetch(`${t.origin}${path}${dirCheck.search}`, init), { onClose: untrack, keepaliveMs: deps.keepaliveMs });
      // Only streams stay open past this handler; everything else is done now.
      if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) untrack();
      return res;
    } catch {
      untrack();
      return c.json({ error: "agent server stopped responding", state: "unhealthy" }, 502);
    }
  });
  return r;
}
