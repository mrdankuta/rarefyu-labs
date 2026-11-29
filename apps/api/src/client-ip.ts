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

/** Peer address as Bun reports it ("::ffff:127.0.0.1" for v4-mapped). */
export function isLoopback(addr: string): boolean {
  const a = addr.toLowerCase().replace(/^::ffff:/, "");
  return a === "::1" || a.startsWith("127.");
}

type Ctx = { env?: unknown; req: { header: (h: string) => string | undefined } };

export function clientIp(c: Ctx): string {
  const env = c.env as { peer?: string } | undefined;
  const peer = env === undefined || env === null ? undefined : (env.peer ?? "unknown");
  if (peer !== undefined && !isLoopback(peer)) return peer; // not Caddy: whatever it sends is not evidence
  const claimed = c.req.header(REAL_IP_HEADER)?.trim();
  if (claimed && isIP(claimed)) return claimed;
  return peer ?? "127.0.0.1";
}
