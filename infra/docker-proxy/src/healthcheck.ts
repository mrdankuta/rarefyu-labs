// Container healthcheck: HEAD /_ping through the proxy's own socket (proves proxy AND engine are up).
const sock = process.env.PROXY_SOCKET ?? "/run/docker-proxy/docker.sock";
try {
  const r = await fetch("http://docker/_ping", { method: "HEAD", unix: sock } as RequestInit);
  process.exit(r.ok ? 0 : 1);
} catch { process.exit(1); }
