// Entrypoint: configuration from the environment, then serve. See ../README.md and docs/labs-platform/vps-deploy-notes.md.
import { startProxy } from "./server";

const env = process.env;
function need(name: string): string {
  const v = env[name];
  if (!v) { console.error(`docker-proxy: ${name} is required`); process.exit(1); }
  return v;
}
const mem = (s: string) => {
  const m = /^(\d+)([kmg]?)$/i.exec(s);
  if (!m) { console.error(`docker-proxy: bad size ${s}`); process.exit(1); }
  return Number(m[1]) * ({ "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2]!.toLowerCase()] as number);
};

startProxy({
  listen: env.PROXY_SOCKET ?? "/run/docker-proxy/docker.sock",
  upstream: env.UPSTREAM_SOCKET ?? "/var/run/docker.sock",
  image: need("LAB_IMAGE"),
  runtime: env.DOCKER_RUNTIME ?? "runsc",
  resolvConf: env.WORKSPACE_RESOLV_CONF || undefined,
  user: env.WORKSPACE_USER ?? "1001:1001",
  maxMemory: mem(env.PROXY_MAX_MEMORY ?? "8g"),
  maxNanoCpus: Number(env.PROXY_MAX_CPUS ?? 4) * 1e9,
  maxPids: Number(env.PROXY_MAX_PIDS ?? 4096),
  maxConnections: env.PROXY_MAX_CONNECTIONS ? Number(env.PROXY_MAX_CONNECTIONS) : undefined,
});
console.error(`docker-proxy: listening on ${env.PROXY_SOCKET ?? "/run/docker-proxy/docker.sock"}, upstream ${env.UPSTREAM_SOCKET ?? "/var/run/docker.sock"}`);
