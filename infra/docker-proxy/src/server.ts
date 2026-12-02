// Filtering HTTP proxy for the Docker Engine API over unix sockets (spec #67).
//
// Speaks just enough HTTP/1.1 to (1) parse each request head, (2) read + validate the JSON body of create calls,
// (3) ask policy.ts for a verdict, and (4) forward a CANONICAL re-serialised request (never the client's raw bytes,
// so a parser differential with dockerd cannot smuggle a second request). Responses are copied back untouched, which
// keeps streaming (logs -f) working; the one hijacking endpoint (exec start) switches to a raw byte tunnel after the
// forwarded head, with half-close propagated both ways.
import { chmodSync, unlinkSync } from "node:fs";
import { ambiguousKeys, decide, mayUpgrade, needsBody, type Decision, type Owner, type Ownership, type PolicyConfig } from "./policy";

export interface ProxyOptions extends PolicyConfig {
  listen: string;
  upstream: string;
  quiet?: boolean;
  /** A request (head + body) must arrive completely within this long, or the connection is dropped (slowloris). Default 10s. */
  headTimeoutMs?: number;
  /** A non-hijacked connection with no traffic in either direction for this long is dropped. Default 120s. */
  idleTimeoutMs?: number;
  /** Concurrent client connections; further ones are closed at once so idle sockets cannot starve the lab. Default 1024. */
  maxConnections?: number;
  /** TTL in ms for positive container-name ownership lookups (default 30_000). */
  nameCacheTtlMs?: number;
}

export const DEFAULT_MAX_CONNECTIONS = 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();
const MAX_HEAD = 16 * 1024;
const MAX_JSON_BODY = 256 * 1024;
const MAX_PLAIN_BODY = 64 * 1024;
const PATH_OK = /^\/[A-Za-z0-9/_.-]*$/;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Socket writer with a backlog so large/slow transfers never drop bytes. */
class Out {
  private q: Uint8Array[] = [];
  private ending = false;
  constructor(private s: { write(d: Uint8Array): number; end(): void; shutdown(): void }) {}
  private halfClosing = false;
  write(d: Uint8Array) {
    if (this.q.length) { this.q.push(d); return; }
    const n = this.s.write(d);
    if (n >= 0 && n < d.length) this.q.push(d.subarray(n));
  }
  drain() {
    while (this.q.length) {
      const d = this.q[0]!;
      const n = this.s.write(d);
      if (n < d.length) { this.q[0] = d.subarray(Math.max(n, 0)); return; }
      this.q.shift();
    }
    if (this.ending) this.s.end();
    else if (this.halfClosing) this.s.shutdown();
  }
  /** Send FIN (after the backlog) but keep reading: a hijacked stream's EOF must not kill the engine's reply. */
  half() { this.halfClosing = true; if (!this.q.length) this.s.shutdown(); }
  /** Full close after the backlog is flushed. */
  end() { this.ending = true; if (!this.q.length) this.s.end(); }
}

interface Conn {
  buf: Uint8Array;
  up?: Out;
  upSock?: { end(): void };
  upReady?: Promise<void>;
  /** Bytes of the current request body still to forward as-is. */
  passBody: number;
  raw: boolean;
  upgradeAfter?: boolean;
  /** An Upgrade request was forwarded; hold further client bytes until the engine's answer says whether it hijacked. */
  awaitUp: boolean;
  /** First bytes of the engine's answer while awaitUp. */
  respHead: Uint8Array;
  /** When the current incomplete request began (slowloris clock), and last traffic either way. */
  partialSince?: number;
  last: number;
  closing: boolean;
  busy: boolean;
  out: Out;
}

const cat = (a: Uint8Array, b: Uint8Array) => { if (!a.length) return b; const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
function headEnd(b: Uint8Array): number {
  for (let i = 0; i + 3 < b.length; i++) if (b[i] === 13 && b[i + 1] === 10 && b[i + 2] === 13 && b[i + 3] === 10) return i + 4;
  return -1;
}

interface Head { method: string; target: string; headers: Map<string, string> }
function parseHead(b: Uint8Array): Head | string {
  for (const c of b) if (c > 126 || (c < 32 && c !== 13 && c !== 10 && c !== 9)) return "non-ascii or control byte in request head";
  const text = dec.decode(b);
  if (/(^|[^\r])\n/.test(text)) return "bare LF in request head";
  const lines = text.slice(0, -4).split("\r\n");
  const m = /^([A-Z]+) (\S+) HTTP\/1\.1$/.exec(lines[0] ?? "");
  if (!m) return "malformed request line";
  const headers = new Map<string, string>();
  for (const l of lines.slice(1)) {
    if (/^[ \t]/.test(l)) return "obsolete line folding";
    const i = l.indexOf(":");
    if (i <= 0) return "malformed header";
    const name = l.slice(0, i);
    if (!TOKEN.test(name)) return "malformed header name";
    const k = name.toLowerCase();
    const v = l.slice(i + 1).trim();
    if (headers.has(k) && (k === "content-length" || k === "transfer-encoding" || k === "host" || k === "upgrade" || k === "connection")) return `duplicate ${k}`;
    headers.set(k, headers.has(k) ? `${headers.get(k)}, ${v}` : v);
  }
  return { method: m[1]!, target: m[2]!, headers };
}

function reply(c: Conn, code: number, text: string, message: string) {
  const body = JSON.stringify({ message: `docker-proxy: ${message}` });
  c.out.write(enc.encode(`HTTP/1.1 ${code} ${text}\r\nContent-Type: application/json\r\nContent-Length: ${enc.encode(body).length}\r\nConnection: close\r\n\r\n${body}`));
}

export function startProxy(o: ProxyOptions): { stop(): void } {
  try { unlinkSync(o.listen); } catch { /* not there */ }
  const log = (m: string, method: string, target: string, why: string) => {
    if (!o.quiet) console.error(JSON.stringify({ t: new Date().toISOString(), event: m, method, target: target.split("?")[0], reason: why }));
  };

  // Ownership lookups go straight to upstream on a throwaway connection.
  // Hex ids are immutable (cached forever once "ours"); container names are TTL-cached (and invalidated on DELETE).
  const cache = new Set<string>();
  const nameCacheTtlMs = o.nameCacheTtlMs ?? 30_000;
  const nameCache = new Map<string, number>();
  const getNameCached = (key: string): boolean => {
    const exp = nameCache.get(key);
    if (exp === undefined) return false;
    if (Date.now() < exp) return true;
    nameCache.delete(key);
    return false;
  };
  const setNameCached = (key: string): void => {
    if (nameCacheTtlMs <= 0) return;
    if (nameCache.size >= 4096) {
      const now = Date.now();
      for (const [k, exp] of nameCache) if (now >= exp) nameCache.delete(k);
      if (nameCache.size >= 4096) nameCache.clear();
    }
    nameCache.set(key, Date.now() + nameCacheTtlMs);
  };
  /** 404 -> "missing"; anything else that is not a clean 200 (engine down, odd status) -> null (treated as foreign). */
  const getJson = async (path: string): Promise<any | "missing" | null> => {
    try {
      const res = await fetch(`http://docker${path}`, { unix: o.upstream, headers: { "X-Rfy-Proxy-Lookup": "1" } } as RequestInit);
      if (res.status === 404) { await res.arrayBuffer(); return "missing"; }
      return res.ok ? await res.json() : null;
    } catch { return null; }
  };
  const ownsLabel = (labels: unknown, label = "rfy.workspace") => !!labels && typeof labels === "object" && typeof (labels as Record<string, unknown>)[label] === "string";
  type CacheMode = "forever" | "ttl" | "none";
  const lookup = async (key: string, path: string, labelsOf: (j: any) => unknown, mode: CacheMode, label = "rfy.workspace"): Promise<Owner> => {
    if (mode === "forever" && cache.has(key)) return "ours";
    if (mode === "ttl" && getNameCached(key)) return "ours";
    const j = await getJson(path);
    if (j === "missing") return "missing";
    if (!ownsLabel(labelsOf(j), label)) return "foreign";
    if (mode === "forever") cache.add(key);
    else if (mode === "ttl") setNameCached(key);
    return "ours";
  };
  const isHex = (r: string) => /^[0-9a-f]{12,64}$/.test(r);
  const own: Ownership = {
    container: (ref) => lookup(`c:${ref}`, `/containers/${ref}/json`, (j) => j?.Config?.Labels, isHex(ref) ? "forever" : "ttl"),
    network: (ref) => lookup(`n:${ref}`, `/networks/${ref}`, (j) => j?.Labels, isHex(ref) ? "forever" : "none"),
    volume: (name) => lookup(`v:${name}`, `/volumes/${name}`, (j) => j?.Labels, "none"),
    sandboxContainer: (ref) => lookup(`sc:${ref}`, `/containers/${ref}/json`, (j) => j?.Config?.Labels, isHex(ref) ? "forever" : "ttl", "rfy.sandbox"),
    sandboxVolume: (name) => lookup(`sv:${name}`, `/volumes/${name}`, (j) => j?.Labels, "none", "rfy.sandbox"),
    async exec(id) {
      if (cache.has(`e:${id}`)) return true;
      const j = await getJson(`/exec/${id}/json`);
      const cid = typeof j?.ContainerID === "string" ? j.ContainerID : "";
      const ok = isHex(cid) && (await own.container(cid)) === "ours";
      if (ok) cache.add(`e:${id}`);
      return ok;
    },
  };

  async function connectUp(c: Conn) {
    c.upReady ??= (async () => {
      const sock = await Bun.connect<Conn>({
        unix: o.upstream,
        allowHalfOpen: true,
        socket: {
          data(_s, d) {
            c.last = Date.now();
            const b = new Uint8Array(d);
            if (!c.awaitUp) { c.out.write(b); return; }
            // The engine only hijacks (101) for a real attach; an error or Detach:true is an ordinary HTTP answer and the
            // connection stays a normal, filtered one. Never treat bytes as a raw tunnel before the 101 is seen.
            c.respHead = cat(c.respHead, b);
            if (c.respHead.length < 12) return;
            const hijacked = dec.decode(c.respHead.subarray(0, 12)) === "HTTP/1.1 101";
            c.out.write(c.respHead);
            c.respHead = new Uint8Array(0);
            c.awaitUp = false;
            if (hijacked) c.raw = true;
            c.upgradeAfter = false;
            void pump(c).catch((e) => { log("error", "?", "?", String(e)); close(c); });
          },
          drain() { c.up?.drain(); },
          end() { c.out.end(); },
          close() { c.out.end(); },
          error() { c.out.end(); },
        },
      });
      c.up = new Out(sock);
      c.upSock = sock;
    })();
    await c.upReady;
  }

  async function pump(c: Conn) {
    if (c.busy) return;
    c.busy = true;
    try {
      while (!c.closing) {
        if (c.awaitUp) return;
        if (c.raw) { if (c.buf.length) { c.up!.write(c.buf); c.buf = new Uint8Array(0); } return; }
        if (c.passBody > 0) {
          const n = Math.min(c.passBody, c.buf.length);
          if (!n) return;
          c.up!.write(c.buf.subarray(0, n));
          c.buf = c.buf.subarray(n);
          c.passBody -= n;
          if (c.passBody === 0 && c.upgradeAfter) c.awaitUp = true;
          continue;
        }
        const he = headEnd(c.buf);
        if (he < 0) {
          if (c.buf.length > MAX_HEAD) { reply(c, 400, "Bad Request", "request head too large"); close(c); }
          return;
        }
        const head = parseHead(c.buf.subarray(0, he));
        if (typeof head === "string") { log("deny", "?", "?", head); reply(c, 400, "Bad Request", head); close(c); return; }
        const { method, target, headers } = head;
        const fail = (code: number, text: string, why: string) => { log("deny", method, target, why); reply(c, code, text, why); close(c); };

        // --- framing sanity ---
        if (headers.has("transfer-encoding")) return fail(400, "Bad Request", "transfer-encoding not allowed");
        const clRaw = headers.get("content-length");
        if (clRaw !== undefined && !/^\d{1,9}$/.test(clRaw)) return fail(400, "Bad Request", "bad content-length");
        const cl = clRaw === undefined ? 0 : Number(clRaw);

        // --- target ---
        const qi = target.indexOf("?");
        const rawPath = qi < 0 ? target : target.slice(0, qi);
        const rawQuery = qi < 0 ? "" : target.slice(qi + 1);
        if (!PATH_OK.test(rawPath) || rawPath.includes("//") || rawPath.split("/").some((s) => s === "." || s === "..") || (rawPath.length > 1 && rawPath.endsWith("/"))) {
          return fail(403, "Forbidden", "path not allowed");
        }
        const path = rawPath.replace(/^\/v\d+\.\d+(?=\/|$)/, "") || "/";
        let query: URLSearchParams;
        try { query = new URLSearchParams(rawQuery); } catch { return fail(400, "Bad Request", "bad query"); }

        // --- upgrade only where the policy allows a hijack ---
        const wantsUpgrade = headers.has("upgrade") || /upgrade/i.test(headers.get("connection") ?? "");
        if (wantsUpgrade && !mayUpgrade(method, path)) return fail(403, "Forbidden", "connection upgrade not allowed here");

        // --- body ---
        let body: unknown;
        let bodyOut: Uint8Array | undefined;
        const inspect = needsBody(method, path);
        if (inspect) {
          if (cl > MAX_JSON_BODY) return fail(403, "Forbidden", "body too large");
          if (c.buf.length < he + cl) return; // wait for the whole body
          try { body = JSON.parse(dec.decode(c.buf.subarray(he, he + cl))); } catch { return fail(403, "Forbidden", "body is not JSON"); }
          const amb = ambiguousKeys(body);
          if (amb) return fail(403, "Forbidden", amb);
          bodyOut = enc.encode(JSON.stringify(body)); // what the engine receives: the validated object, nothing else
        } else if (cl > (mayUpgrade(method, path) ? 4096 : MAX_PLAIN_BODY)) {
          return fail(403, "Forbidden", "unexpected request body");
        }

        const d: Decision = await decide(o, own, { method, path, query, body });
        if (!d.ok) return fail(403, "Forbidden", d.reason);
        if (wantsUpgrade && !d.upgrade) return fail(403, "Forbidden", "connection upgrade not allowed here");
        if (method === "DELETE") {
          const del = /^\/containers\/([^/]+)$/.exec(path);
          if (del) {
            nameCache.delete(`c:${del[1]}`);
            nameCache.delete(`sc:${del[1]}`);
          }
        }

        // --- forward a canonical request ---
        await connectUp(c);
        const qs = query.toString();
        const lines = [`${method} ${path}${qs ? `?${qs}` : ""} HTTP/1.1`, "Host: docker"];
        const ct = headers.get("content-type"); if (ct && /^[\w/+.;= -]{1,100}$/.test(ct)) lines.push(`Content-Type: ${ct}`);
        const ua = headers.get("user-agent"); if (ua && /^[\w/. ()-]{1,100}$/.test(ua)) lines.push(`User-Agent: ${ua}`);
        const outLen = bodyOut ? bodyOut.length : cl;
        if (outLen || method === "POST" || method === "PUT") lines.push(`Content-Length: ${outLen}`);
        if (wantsUpgrade && d.upgrade) lines.push("Connection: Upgrade", "Upgrade: tcp");
        c.up!.write(enc.encode(`${lines.join("\r\n")}\r\n\r\n`));
        if (bodyOut) { c.up!.write(bodyOut); c.buf = c.buf.subarray(he + cl); c.passBody = 0; }
        else { c.buf = c.buf.subarray(he); c.passBody = cl; }
        c.upgradeAfter = wantsUpgrade && !!d.upgrade;
        if (!c.passBody && c.upgradeAfter) c.awaitUp = true; // decided by the engine's answer (101 = hijacked)
      }
    } finally {
      c.busy = false;
      const partial = !c.raw && !c.awaitUp && (c.buf.length > 0 || c.passBody > 0);
      c.partialSince = partial ? (c.partialSince ?? Date.now()) : undefined;
    }
  }

  function close(c: Conn) {
    c.closing = true;
    c.out.end();
    c.upSock?.end();
  }

  const conns = new Set<Conn>();
  const maxConns = o.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const headMs = o.headTimeoutMs ?? 10_000;
  const idleMs = o.idleTimeoutMs ?? 120_000;
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const c of conns) {
      if (c.raw) continue; // a hijacked terminal may sit idle for hours
      if ((c.partialSince !== undefined && now - c.partialSince > headMs) || now - c.last > idleMs) close(c);
    }
  }, Math.max(25, Math.min(1000, Math.floor(headMs / 3))));

  const server = Bun.listen<Conn>({
    unix: o.listen,
    allowHalfOpen: true,
    socket: {
      open(s) {
        const c: Conn = { buf: new Uint8Array(0), passBody: 0, raw: false, awaitUp: false, respHead: new Uint8Array(0), last: Date.now(), closing: false, busy: false, out: new Out(s) };
        s.data = c;
        if (conns.size >= maxConns) { log("deny", "?", "?", "too many connections"); c.closing = true; s.end(); return; }
        conns.add(c);
      },
      data(s, d) {
        const c = s.data;
        if (c.closing) return;
        c.last = Date.now();
        c.buf = cat(c.buf, new Uint8Array(d));
        if (c.awaitUp && c.buf.length > 1024 * 1024) { close(c); return; }
        void pump(c).catch((e) => { log("error", "?", "?", String(e)); close(c); });
      },
      drain(s) { s.data.out.drain(); },
      end(s) {
        const c = s.data;
        // Client half-close: in a tunnel, pass the EOF to the engine and keep reading its output.
        if (c.raw) c.up?.half(); else close(c);
      },
      close(s) { s.data.closing = true; s.data.upSock?.end(); conns.delete(s.data); },
      error(s) { s.data.closing = true; s.data.upSock?.end(); conns.delete(s.data); },
    },
  });
  try { chmodSync(o.listen, 0o660); } catch { /* best effort */ }
  return { stop: () => { clearInterval(sweeper); server.stop(true); } };
}
