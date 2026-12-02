import { agentAccess, agentServers, app, workspaceGate } from "./app";
import { sanitizeAgentDirectory, upstreamPath } from "./agent-proxy";
import { driver } from "./drivers";
import { BAD_ORIGIN, requestOriginAllowed } from "./origin";
import { resolvePreviewTarget } from "./preview-proxy";
import { sidFromHeaders } from "./session-cookie";
import { routeByHost } from "./preview-origin";
import { previewRequestAllowed, previewRequestHeadersOf } from "./preview-guard";
import { trackConn } from "./conns";

type Track = { wid: string; sid: string; untrack?: () => void; closed?: boolean };
type Relay = Track & { target: string; authorization?: string; directory?: string; upstream?: WebSocket; queue: (string | ArrayBuffer | Uint8Array)[] };
type WsData = ({ kind: "terminal"; session: string; term: string } & Track) | ({ kind: "preview" } & Relay) | ({ kind: "agent" } & Relay);

/**
 * HTTP + WebSocket server.
 *  /ws/terminal?session=<id>&term=<termId>  terminal relay (refresh-safe: reattach resumes the shell)
 *  /preview/<token>/...  (Upgrade: websocket)  relay to the app inside the workspace (hot reload etc.)
 *  /api/playgrounds/<id>/agent/api/...  (Upgrade: websocket)  owner-checked relay to the workspace's agent
 *    server (PTY etc.); the server password is injected here and never leaves the API.
 */
/** Interface the API listens on. Loopback by default: Caddy (host network) reaches it on 127.0.0.1, nothing else should (spec #56/#61). */
export function bindHost(env: Record<string, string | undefined> = process.env): string {
  return env.API_HOST?.trim() || "127.0.0.1";
}

/** The rfy_sid session cookie of a request, for tying an open socket to the session that opened it. */
const sidOf = sidFromHeaders;

export function startServer(port: number, hostname: string = bindHost()) {
  return Bun.serve({
    port,
    hostname,
    idleTimeout: 120, // SSE relays: bound idle sockets, well above the agent server's heartbeat interval
    async fetch(req: any, server: any) {
      const url = new URL(req.url);
      // Cross-site websocket hijacking: a browser page on another origin must not open a socket as the student.
      // Preview sockets (HMR) come from a sandboxed page whose Origin is "null"; the signed token is their credential
      // and preview-guard.ts decides about Origin for them. Every other socket keeps the strict check.
      const isPreviewWs = url.pathname.startsWith("/preview/");
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const refused = routeByHost(req); // separate preview origin (#66): the right host for the right route, else 404
        if (refused) return refused;
      }
      if (req.headers.get("upgrade")?.toLowerCase() === "websocket" && !(isPreviewWs ? previewRequestAllowed(previewRequestHeadersOf(req)) : requestOriginAllowed(req))) {
        return new Response(JSON.stringify(BAD_ORIGIN), { status: 403, headers: { "content-type": "application/json" } });
      }
      const am = /^\/api\/playgrounds\/([^/]+)\/agent\/api\//.exec(url.pathname);
      if (am && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const id = decodeURIComponent(am[1]!);
        const a = await agentAccess(req.headers, id);
        if (a !== "ok") {
          const status = a === "missing" ? 404 : a === "denied" ? 403 : 503;
          return new Response(a === "missing" ? "playground not found" : a === "denied" ? "not your workspace" : "workspace unavailable", { status });
        }
        const path = upstreamPath(id, url.pathname);
        if (path === null) return new Response("not found", { status: 404 });
        const dirCheck = sanitizeAgentDirectory(url, req.headers, driver.workspaceDir?.(id));
        if (!dirCheck.ok) return new Response(dirCheck.error, { status: 400 });
        const t = await agentServers.target(id);
        if (!t) return new Response("agent server is not running", { status: 503 });
        const data: WsData = { kind: "agent", target: `ws://${t.host}:${t.port}${path}${dirCheck.search}`, authorization: t.authorization, directory: dirCheck.directory, queue: [], wid: id, sid: sidOf(req.headers) };
        if (server.upgrade(req, { data })) return undefined as unknown as Response;
        return new Response("websocket upgrade failed", { status: 426 });
      }
      if (url.pathname === "/ws/terminal") {
        const session = url.searchParams.get("session") ?? "";
        const term = url.searchParams.get("term") ?? "main";
        // Resume-only: unknown, destroyed, revoked or paused workspaces are refused here and nothing is created.
        const g = await workspaceGate(req.headers, session, { resume: true });
        if (!g.ok) return new Response(g.error, { status: g.status });
        const data: WsData = { kind: "terminal", session, term, wid: session, sid: sidOf(req.headers) };
        if (server.upgrade(req, { data })) return undefined as unknown as Response;
        return new Response("websocket upgrade failed", { status: 426 });
      }
      if (url.pathname.startsWith("/preview/") && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        const [, , token, ...rest] = url.pathname.split("/");
        const t = await resolvePreviewTarget(token ?? "", req.headers.get("host") ?? url.host);
        if ("error" in t) return new Response(t.error, { status: t.status });
        const data: WsData = {
          kind: "preview",
          target: `ws://${t.host}:${t.port}/${rest.join("/")}${url.search}`,
          queue: [],
          wid: t.sessionId,
          sid: "", // preview links are bound to the seat's rotation generation, not to a cookie: any rotation drops them
        };
        if (server.upgrade(req, { data })) return undefined as unknown as Response;
        return new Response("websocket upgrade failed", { status: 426 });
      }
      // The TCP peer decides whether X-Real-Client-IP can be believed (client-ip.ts).
      return app.fetch(req, { peer: server.requestIP(req)?.address ?? "unknown" });
    },
    websocket: {
      idleTimeout: 300,
      sendPings: true,
      async open(ws: any) {
        const data = ws.data as WsData;
        // Revocation, expiry and "opened on another device" close this socket from outside (conns.ts).
        data.untrack = trackConn(data.wid, () => ws.close(4403, "seat ended or moved"), data.sid);
        if (data.kind === "preview" || data.kind === "agent") {
          const wsHeaders: Record<string, string> = {};
          if (data.authorization) wsHeaders.authorization = data.authorization;
          if (data.directory) wsHeaders["x-opencode-directory"] = data.directory;
          const up = Object.keys(wsHeaders).length
            ? new WebSocket(data.target, { headers: wsHeaders } as any)
            : new WebSocket(data.target);
          up.binaryType = "arraybuffer";
          data.upstream = up;
          up.onopen = () => {
            for (const m of data.queue) up.send(m as string);
            data.queue.length = 0;
          };
          up.onmessage = (e) => ws.send(e.data as string);
          up.onclose = () => { try { ws.close(); } catch { /* gone */ } };
          up.onerror = () => { try { ws.close(1011, "upstream error"); } catch { /* gone */ } };
          return;
        }
        const { session, term } = data;
        if (!session) {
          ws.send(JSON.stringify({ type: "error", error: "missing ?session=" }));
          ws.close(4400, "missing session");
          return;
        }
        try {
          const handle = await driver.openTerminal(session, term);
          if (data.closed) return;
          (ws as { __off?: () => void }).__off = handle.onData((d) =>
            ws.send(JSON.stringify({ type: "data", data: d })),
          );
          (ws as { __h?: unknown }).__h = handle;
          ws.send(JSON.stringify({ type: "ready", session, term }));
        } catch (err) {
          ws.send(JSON.stringify({ type: "error", error: (err as Error).message }));
          ws.close(4404, "no such session");
        }
      },
      message(ws: any, message: any) {
        const data = ws.data as WsData;
        if (data.kind === "preview" || data.kind === "agent") {
          if (data.upstream?.readyState === WebSocket.OPEN) data.upstream.send(message);
          else data.queue.push(message);
          return;
        }
        const handle = (ws as { __h?: { write: (d: string) => void; resize?: (c: number, r: number) => void } }).__h;
        try {
          const parsed = JSON.parse(String(message));
          if (parsed?.type === "ping") {
            ws.send(JSON.stringify({ type: "pong" }));
            return;
          }
          if (!handle) return;
          if (parsed?.type === "resize") {
            // Browser terminal size: clamp so a bad client cannot hand the pty a nonsense geometry.
            const cols = Math.round(Number(parsed.cols)), rows = Math.round(Number(parsed.rows));
            if (cols >= 20 && cols <= 500 && rows >= 5 && rows <= 200) handle.resize?.(cols, rows);
            return;
          }
          if (typeof parsed.data === "string") handle.write(parsed.data);
          else if (typeof parsed === "string") handle.write(parsed);
        } catch {
          if (!handle) return;
          handle.write(typeof message === "string" ? message : "");
        }
      },
      close(ws: any) {
        const data = ws.data as WsData;
        data.closed = true;
        data.untrack?.();
        if (data.kind === "preview" || data.kind === "agent") {
          try { data.upstream?.close(); } catch { /* gone */ }
          return;
        }
        // Shell survives: only detach the subscriber (tmux-persistent).
        (ws as { __off?: () => void }).__off?.();
      },
    },
  });
}
