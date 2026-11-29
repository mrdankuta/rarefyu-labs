import { isIP } from "node:net";

/**
 * Real client IP (spec #56 / #64).
 *
 * Topology: browser -> Cloudflare -> Caddy (host network) -> this API on 127.0.0.1.
 * Caddy resolves the real client (infra/Caddyfile: trusted_proxies = Cloudflare ranges, client_ip_headers
 * CF-Connecting-IP) and hands it to us in ONE canonical header, X-Real-Client-IP, deleting any inbound copy.
 * The API therefore trusts exactly that header, and only when the TCP peer is loopback (Caddy). From any other
 * peer, X-Real-Client-IP / X-Forwarded-For / CF-Connecting-IP are client-controlled and ignored: the socket address
 * is the identity. The server passes the peer to the app as `c.env.peer` (server.ts). A call with no env at all is an
 * in-process call (tests): it cannot come off the network, so it is treated like Caddy.
 */
export const REAL_IP_HEADER = "x-real-client-ip";

/** Expand an IPv6 literal (no zone) to 8 hextet numbers; an embedded dotted v4 tail is folded into two hextets. null = invalid. */
function v6Hextets(a: string): number[] | null {
  let s = a;
  const m = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    if (isIP(m[1]!) !== 4) return null;
    const o = m[1]!.split(".").map(Number);
    s = s.slice(0, -m[1]!.length) + ((o[0]! << 8) | o[1]!).toString(16) + ":" + ((o[2]! << 8) | o[3]!).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array<string>(fill).fill("0"), ...tail].map((h) => parseInt(h, 16));
  return all.length === 8 && all.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? all : null;
}

/**
 * One client = one key. Strips an IPv6 zone id, folds v4-mapped IPv6 (::ffff:a.b.c.d) to plain IPv4, and keys other
 * IPv6 addresses by their /64 (a single subscriber routinely owns a whole /64, so per-address keys would let one
 * machine mint unlimited identities). Returns null for anything that is not an IP literal.
 */
export function normalizeIp(raw: string): string | null {
  const a = raw.trim().replace(/%.*$/, "");
  const k = isIP(a);
  if (k === 4) return a;
  if (k !== 6) return null;
  const h = v6Hextets(a);
  if (!h) return null;
  if (h.slice(0, 5).every((n) => n === 0) && h[5] === 0xffff) return `${h[6]! >> 8}.${h[6]! & 255}.${h[7]! >> 8}.${h[7]! & 255}`;
  return `${h.slice(0, 4).map((n) => n.toString(16)).join(":")}::/64`;
}

/** Peer address as Bun reports it ("::ffff:127.0.0.1" for v4-mapped). */
export function isLoopback(addr: string): boolean {
  const a = addr.trim().replace(/%.*$/, "");
  const k = isIP(a);
  if (k === 4) return a.startsWith("127.");
  if (k !== 6) return false;
  const h = v6Hextets(a);
  if (!h) return false;
  if (h.slice(0, 7).every((n) => n === 0) && h[7] === 1) return true; // ::1
  return h.slice(0, 5).every((n) => n === 0) && h[5] === 0xffff && h[6]! >> 8 === 127;
}

type Ctx = { env?: unknown; req: { header: (h: string) => string | undefined } };

export function clientIp(c: Ctx): string {
  const env = c.env as { peer?: string } | undefined;
  const peer = env === undefined || env === null ? undefined : (env.peer ?? "unknown");
  if (peer !== undefined && !isLoopback(peer)) return normalizeIp(peer) ?? peer; // not Caddy: whatever it sends is not evidence
  const claimed = c.req.header(REAL_IP_HEADER);
  const norm = claimed ? normalizeIp(claimed) : null;
  if (norm) return norm;
  return peer === undefined ? "127.0.0.1" : (normalizeIp(peer) ?? peer);
}
