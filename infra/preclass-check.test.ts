// Runs infra/preclass-check.sh against a fake host (stub docker/iptables/ss/curl/... via the script's *_CMD overrides).
// No root, no docker, no network. `bun test infra/preclass-check.test.ts`
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const SCRIPT = join(REPO, "infra/preclass-check.sh");
const root = mkdtempSync(join(tmpdir(), "preclass-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const BIN = join(root, "bin");
mkdirSync(BIN);
mkdirSync(join(root, "snap"));
mkdirSync(join(root, "droot"));
const stub = (name: string, body: string) => {
  const p = join(BIN, name);
  writeFileSync(p, `#!/bin/bash\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
};
const LOG = join(root, "docker.log");
const SECRET = "s3cr3t-DO-NOT-PRINT-0123456789abcdefABCDEF";

const docker = stub("docker", `
echo "$*" >> "${LOG}"
a="$*"
FB=",\${FAKE:-},"
has() { [[ "$FB" == *",$1,"* ]]; }
case "$a" in
  "ps -q --filter label=com.docker.compose.service="*) echo "c-\${a##*=}" ;;
  "ps -q") printf 'c-api\\nc-web\\nc-caddy\\nc-postgres\\nc-docker-proxy\\n' ;;
  "ps --filter label=com.docker.compose.service="*"--format {{.Status}}")
     s=\${a#*service=}; s=\${s%% *}
     if has "down-$s"; then :; elif has "unhealthy-$s"; then echo "Up 1 min (unhealthy)"; else echo "Up 2 hours (healthy)"; fi ;;
  "ps --filter label=com.docker.compose.service=postgres --format {{.Image}}") echo postgres:16.16-alpine ;;
  "ps --filter label=com.docker.compose.service="*"--format {{.Image}}") echo "$(grep -E '^ *image: caddy:' "${REPO}/infra/compose.yaml" | head -1 | awk '{print $2}')" ;;
  "inspect -f {{range .Mounts}}{{.Source}} {{end}} c-api") if has sock; then echo "/data/snapshots /var/run/docker.sock "; else echo "/data/snapshots /var/lib/docker/volumes/x "; fi ;;
  "inspect -f {{range .Mounts}}{{.Source}} {{end}} c-docker-proxy") echo "/var/run/docker.sock " ;;
  "inspect -f {{range .Mounts}}{{.Source}} {{end}} "*) echo "" ;;
  "inspect -f {{range .Config.Env}}{{println .}}{{end}} c-api") echo "DOCKER_HOST=unix:///run/docker-proxy/docker.sock"; echo "ADMIN_TOKEN=${SECRET}" ;;
  "inspect -f {{index .Config.Labels \\"com.docker.compose.service\\"}} "*) echo "\${a##* c-}" ;;
  "info --format {{json .Runtimes}}") echo '{"runc":{},"runsc":{}}' ;;
  "info --format {{.LiveRestoreEnabled}}") echo true ;;
  "exec c-caddy cat /etc/caddy/Caddyfile") if has stale; then echo "# old"; else cat "${REPO}/infra/Caddyfile"; fi ;;
  "exec c-caddy cat /etc/caddy/cloudflare-ips.caddy") cat "${REPO}/infra/cloudflare-ips.caddy" ;;
  "exec c-postgres cat /var/lib/postgresql/data/PG_VERSION") echo 16 ;;
  "exec c-postgres psql "*) if has nomigrate; then echo "3|0"; elif has pgdown; then :; else case "$*" in *"'role','email_verified'"*) echo "7|2" ;; *) echo "7|1" ;; esac; fi ;; # the real column is snake_case (email_verified): a query naming another spelling finds 1 column, as on a real database
  "image inspect "*) exit 0 ;;
  "network create "*) exit 0 ;;
  "network inspect -f {{(index .IPAM.Config 0).Gateway}} "*) echo 10.200.0.1 ;;
  "network rm "*|"rm -f "*) exit 0 ;;
  run*) if has probe-meta; then printf 'pub=200\\nmeta=0\\ngw=7\\ngw3000=7\\n'; else printf 'pub=200\\nmeta=28\\ngw=7\\ngw3000=28\\n'; fi ;;
  "ps -a "*|"network ls "*|"volume ls "*) ;;
  *) ;;
esac
`);
const compose = stub("compose", `echo 64`);
const iptables = stub("iptables", `
FB=",\${FAKE:-},"
if [[ "$FB" == *",noegress,"* ]]; then exit 0; fi
case "$*" in
  "-S") printf -- '-P INPUT DROP\\n-N DOCKER-USER\\n-N RFY-EGRESS\\n-N RFY-INPUT\\n' ;;
  "-S DOCKER-USER") printf -- '-N DOCKER-USER\\n-A DOCKER-USER -j RFY-EGRESS\\n-A DOCKER-USER -j RETURN\\n' ;;
  "-S INPUT") printf -- '-P INPUT DROP\\n-A INPUT -j RFY-INPUT\\n-A INPUT -j ufw-before-input\\n' ;;
esac`);
const ss = stub("ss", `
FB=",\${FAKE:-},"
case "$*" in
  *-ltn*) if [[ "$FB" == *",apipublic,"* ]]; then api="0.0.0.0:3000"; else api="127.0.0.1:3000"; fi
    printf 'LISTEN 0 4096 %s 0.0.0.0:*\\nLISTEN 0 4096 0.0.0.0:22 0.0.0.0:*\\nLISTEN 0 4096 *:80 *:*\\nLISTEN 0 4096 *:443 *:*\\nLISTEN 0 4096 127.0.0.1:5432 0.0.0.0:*\\n' "$api" ;;
  *-lun*) printf 'UNCONN 0 0 0.0.0.0:443 0.0.0.0:*\\n' ;;
esac`);
const ip = stub("ip", `echo "1.1.1.1 via 10.0.0.1 dev eth0 src 203.0.113.7 uid 0"`);
const curl = stub("curl", `
FB=",\${FAKE:-},"; url=""; method=GET; origin=""; dump=0
while [ $# -gt 0 ]; do case "$1" in -D) dump=1; shift ;; -X) method=$2; shift ;; -H) case "$2" in Origin:*) origin=\${2#Origin: } ;; esac; shift ;; http*) url=$1 ;; esac; shift; done
if [ "$dump" = 1 ]; then
  cc="no-store"; if [[ "$FB" == *",cacheable,"* ]]; then cc="public, max-age=60"; fi
  case "$url" in
    */admin) code=303; if [[ "$FB" == *",adminopen,"* ]]; then code=200; fi ;;
    */api/dash/me) code=401; if [[ "$FB" == *",dashopen,"* ]]; then code=200; fi ;;
    *) code=401 ;;
  esac
  printf 'HTTP/1.1 %s X\\r\\ncache-control: %s\\r\\n\\r\\n' "$code" "$cc"; exit 0
fi
case "$url" in
  http://203.0.113.7:3000/*) if [[ "$FB" == *",apipublic,"* ]]; then printf 200; else printf 000; fi ;;
  */healthz) printf 200 ;;
  */grade) if [[ "$FB" == *",nograde,"* ]]; then printf 404; else printf 503; fi ;;
  */api/playgrounds) if [ "$origin" = "https://evil.invalid" ]; then printf 403; else printf 201; fi ;;
  */files) printf 404 ;;
  */api/admin/*) printf 401 ;;
  *) printf 000 ;;
esac`);
const systemctl = stub("systemctl", `case "$1" in is-enabled) echo enabled ;; is-active) echo active ;; esac`);
const ufw = stub("ufw", `printf 'Status: active\\n\\n22/tcp ALLOW Anywhere\\n80/tcp ALLOW Anywhere\\n443/tcp ALLOW Anywhere\\n'`);
const df = stub("df", `printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/sda1 209715200 10485760 199229440 5%% /\\n'`);
const statS = stub("stat", `case "$*" in *%d*) echo 2049 ;; *) exec /usr/bin/stat "$@" ;; esac`);
const nproc = stub("nproc", `echo 16`);
const meminfo = join(root, "meminfo");
writeFileSync(meminfo, "MemTotal:       134217728 kB\n");
const daemon = join(root, "daemon.json");
writeFileSync(daemon, JSON.stringify({ runtimes: { runsc: { path: "/usr/bin/runsc" } }, "default-address-pools": [{ base: "10.200.0.0/15", size: 24 }], "live-restore": true }));

const GOOD_ENV = {
  ADMIN_TOKEN: SECRET,
  PREVIEW_SECRET: "p".repeat(64),
  BETTER_AUTH_SECRET: "b".repeat(64),
  POSTGRES_PASSWORD: "a-real-password",
  SEATS_REQUIRED: "1",
  DRIVER: "docker-gvisor",
  MAX_WORKSPACES_GLOBAL: "60",
  MAX_WORKSPACES_PER_IP: "80",
  WORKSPACE_MEMORY: "2g",
  WORKSPACE_CPUS: "1",
  LAB_IMAGE: "rarefyu/base-lab@sha256:" + "a".repeat(64),
  DISK_FREE_PATH: join(root, "snap"),
  SITE_ADDRESS: ":80",
};

function run(over: Record<string, string | null> = {}, fake = "", args: string[] = []) {
  const vars: Record<string, string | null> = { ...GOOD_ENV, ...over };
  const envFile = join(root, ".env");
  writeFileSync(envFile, Object.entries(vars).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  const p = Bun.spawnSync(["bash", SCRIPT, ...args], {
    env: {
      PATH: process.env.PATH!, FAKE: fake, REPO_DIR: REPO, ENV_FILE: envFile, DOCKER_CMD: docker, COMPOSE_CMD: compose, IPTABLES_CMD: iptables,
      SS_CMD: ss, IP_CMD: ip, CURL_CMD: curl, SYSTEMCTL_CMD: systemctl, UFW_CMD: ufw, DF_CMD: df, STAT_CMD: statS, NPROC_CMD: nproc,
      MEMINFO: meminfo, DAEMON_JSON: daemon, DOCKER_ROOT: join(root, "droot"), BASE_URL: "http://fake.local", SEATS_FILE: join(root, "no-seats.json"),
    },
  });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}
const line = (out: string, level: string, id: string) => out.split("\n").some((l) => l.startsWith(level) && l.slice(5).trimStart().startsWith(id + " "));

describe("preclass-check.sh with a healthy fake box", () => {
  const r = run();
  test("exits 0 and reports no FAIL", () => {
    expect(r.out).not.toMatch(/^FAIL/m);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Summary: \d+ PASS, \d+ WARN, 0 FAIL/);
  });
  test("never prints a secret, only lengths", () => {
    expect(r.out).not.toContain(SECRET);
    expect(r.out).toContain(`ADMIN_TOKEN set, length ${SECRET.length}`);
  });
  test("class-sized values do not warn as smoke test", () => expect(line(r.out, "WARN", "capacity-smoke")).toBe(false));
  test("grading off passes, grade route answers 503, cross-origin 403, unknown 404", () => {
    for (const id of ["grading", "http-grade", "http-origin", "http-unknown", "api-no-sock", "api-listen", "hook-docker-user", "caddy-fresh", "disk-same-fs"]) expect(line(r.out, "PASS", id)).toBe(true);
  });
});

describe("preclass-check.sh FAIL and WARN paths", () => {
  test("smoke-test values warn", () => {
    const r = run({ MAX_WORKSPACES_GLOBAL: "3", WORKSPACE_MEMORY: "384m" });
    expect(line(r.out, "WARN", "capacity-smoke")).toBe(true);
    expect(r.out).toContain("smoke-test values, not class-sized");
  });
  test("cap x memory above RAM warns", () => {
    const r = run({ MAX_WORKSPACES_GLOBAL: "80", WORKSPACE_MEMORY: "2g" });
    expect(line(r.out, "WARN", "capacity-mem")).toBe(true);
  });
  test("short and placeholder admin tokens fail and are not echoed", () => {
    const short = run({ ADMIN_TOKEN: "tooshort-token" });
    expect(line(short.out, "FAIL", "admin-token")).toBe(true);
    expect(short.code).toBe(1);
    expect(short.out).not.toContain("tooshort-token");
    expect(line(run({ ADMIN_TOKEN: "replace-with-long-random" }).out, "FAIL", "admin-token")).toBe(true);
  });
  test("inline comments and quotes in .env are handled", () => {
    const r = run({ ADMIN_TOKEN: `"${SECRET}"   # note` });
    expect(r.out).toContain(`ADMIN_TOKEN set, length ${SECRET.length}`);
  });
  test("docker.sock mounted in the api fails", () => {
    const r = run({}, "sock");
    expect(line(r.out, "FAIL", "api-no-sock")).toBe(true);
    expect(line(r.out, "FAIL", "sock-holders")).toBe(true);
    expect(r.code).toBe(1);
  });
  test("API on 0.0.0.0 and reachable on the public IP fails", () => {
    const r = run({}, "apipublic");
    expect(line(r.out, "FAIL", "api-listen")).toBe(true);
    expect(line(r.out, "FAIL", "api-public")).toBe(true);
    expect(line(r.out, "FAIL", "public-ports") || line(r.out, "FAIL", "api-listen")).toBe(true);
  });
  test("missing egress chains fail", () => {
    const r = run({}, "noegress");
    expect(line(r.out, "FAIL", "chain-RFY-EGRESS")).toBe(true);
    expect(line(r.out, "FAIL", "hook-docker-user")).toBe(true);
    expect(r.code).toBe(1);
  });
  test("an unhealthy or stopped service fails", () => {
    expect(line(run({}, "unhealthy-api").out, "FAIL", "svc-api")).toBe(true);
    expect(line(run({}, "down-caddy").out, "FAIL", "svc-caddy")).toBe(true);
  });
  test("stale Caddyfile in the container fails with the force-recreate hint", () => {
    const r = run({}, "stale");
    expect(line(r.out, "FAIL", "caddy-fresh")).toBe(true);
    expect(r.out).toContain("--force-recreate caddy");
  });
  test("grading on while the Caddy block is still there is inconsistent", () => {
    const r = run({ GRADING_ENABLED: "1" });
    expect(line(r.out, "FAIL", "grading-caddy")).toBe(true);
  });
  test("grade route not 503 with grading off fails", () => expect(line(run({}, "nograde").out, "FAIL", "http-grade")).toBe(true));
  test("preview origin: http template, missing PUBLIC_ORIGINS and Caddy block fail; shared domain warns", () => {
    const r = run({ PREVIEW_ORIGIN_TEMPLATE: "http://p-{label}.example.com", SITE_ADDRESS: "labs.example.com" });
    expect(line(r.out, "FAIL", "preview-https")).toBe(true);
    expect(line(r.out, "FAIL", "preview-public-origins")).toBe(true);
    expect(line(r.out, "WARN", "preview-domain")).toBe(true);
  });
  test("default preview mode is reported", () => expect(run().out).toContain("default sandbox mode"));
  test("disk below the guard fails", () => {
    const low = stub("df-low", `printf 'F 1 U 2 A 3 C M\\n/dev/sda1 20971520 18874368 1048576 95%% /\\n'`);
    const vars = { ...GOOD_ENV };
    writeFileSync(join(root, ".env"), Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n"));
    const p = Bun.spawnSync(["bash", SCRIPT, "--no-http"], { env: { PATH: process.env.PATH!, FAKE: "", REPO_DIR: REPO, ENV_FILE: join(root, ".env"), DOCKER_CMD: docker, COMPOSE_CMD: compose, IPTABLES_CMD: iptables, SS_CMD: ss, IP_CMD: ip, CURL_CMD: curl, SYSTEMCTL_CMD: systemctl, UFW_CMD: ufw, DF_CMD: low, STAT_CMD: statS, NPROC_CMD: nproc, MEMINFO: meminfo, DAEMON_JSON: daemon, DOCKER_ROOT: join(root, "droot") } });
    expect(p.stdout.toString()).toMatch(/^FAIL disk-free/m);
  });
  test("a daemon.json without runsc fails", () => {
    const bad = join(root, "bad-daemon.json");
    writeFileSync(bad, JSON.stringify({ "default-address-pools": [{ base: "10.200.0.0/15", size: 24 }] }));
    writeFileSync(join(root, ".env"), Object.entries(GOOD_ENV).map(([k, v]) => `${k}=${v}`).join("\n"));
    const p = Bun.spawnSync(["bash", SCRIPT, "--no-http"], { env: { PATH: process.env.PATH!, REPO_DIR: REPO, ENV_FILE: join(root, ".env"), DOCKER_CMD: docker, COMPOSE_CMD: compose, IPTABLES_CMD: iptables, SS_CMD: ss, IP_CMD: ip, CURL_CMD: curl, SYSTEMCTL_CMD: systemctl, UFW_CMD: ufw, DF_CMD: df, STAT_CMD: statS, NPROC_CMD: nproc, MEMINFO: meminfo, DAEMON_JSON: bad, DOCKER_ROOT: join(root, "droot") } });
    expect(p.stdout.toString()).toMatch(/^FAIL daemon-runtimes/m);
  });
});

describe("admin dashboard checks (#74)", () => {
  const ok = run();
  test("a healthy box passes every admin check and prints no secret", () => {
    for (const id of ["admin-auth-secret", "admin-signup", "admin-migration", "nostore/admin", "nostore/admin/__data.json", "nostore/api/dash/me", "nostore/api/admin/workspaces", "admin-dash-401", "admin-page-gated"]) expect(line(ok.out, "PASS", id)).toBe(true);
    expect(ok.out).not.toContain("b".repeat(64));
  });
  test("BETTER_AUTH_SECRET placeholder fails, short warns, neither echoed", () => {
    const ph = run({ BETTER_AUTH_SECRET: "replace-with-32-plus-random-chars" });
    expect(line(ph.out, "FAIL", "admin-auth-secret")).toBe(true);
    expect(ph.code).toBe(1);
    const short = run({ BETTER_AUTH_SECRET: "shortsecret-0123456789" });
    expect(line(short.out, "WARN", "admin-auth-secret")).toBe(true);
    expect(short.out).not.toContain("shortsecret-0123456789");
  });
  test("ADMIN_EMAILS: unset reminds, valid counts (addresses not printed), wildcard-only warns", () => {
    expect(line(run().out, "WARN", "admin-emails")).toBe(true);
    const good = run({ ADMIN_EMAILS: "boss@example.com, second@example.com" });
    expect(line(good.out, "PASS", "admin-emails")).toBe(true);
    expect(good.out).toContain("2 valid address");
    expect(good.out).not.toContain("boss@example.com");
    expect(line(run({ ADMIN_EMAILS: "*@example.com" }).out, "WARN", "admin-emails")).toBe(true);
  });
  test("open sign-up warns, closed passes", () => {
    expect(line(run({ ENABLE_SIGNUP: "1" }).out, "WARN", "admin-signup")).toBe(true);
    expect(line(run({ ENABLE_SIGNUP: "" }).out, "PASS", "admin-signup")).toBe(true);
  });
  test("a cacheable admin response fails", () => {
    const r = run({}, "cacheable");
    expect(line(r.out, "FAIL", "nostore/admin")).toBe(true);
    expect(line(r.out, "FAIL", "nostore/api/dash/me")).toBe(true);
    expect(r.out).toContain("public,max-age=60");
    expect(r.code).toBe(1);
  });
  test("an admin API or page that answers 200 without a session fails", () => {
    expect(line(run({}, "dashopen").out, "FAIL", "admin-dash-401")).toBe(true);
    expect(line(run({}, "adminopen").out, "FAIL", "admin-page-gated")).toBe(true);
  });
  test("unapplied auth migration fails with the migrate command; postgres query failure only warns", () => {
    const r = run({}, "nomigrate");
    expect(line(r.out, "FAIL", "admin-migration")).toBe(true);
    expect(r.out).toContain("packages/auth/src/migrate.ts");
    expect(line(run({}, "pgdown").out, "WARN", "admin-migration")).toBe(true);
  });
  test("the migration probe is a read-only SELECT", () => {
    writeFileSync(LOG, "");
    run();
    const q = readFileSync(LOG, "utf8").split("\n").filter((l) => l.includes("psql"));
    expect(q.length).toBeGreaterThan(0);
    for (const l of q) { expect(l).toMatch(/-c select /); expect(l).not.toMatch(/insert|update|delete|drop|alter|create/i); }
  });
  test("--no-http skips the HTTP admin checks but keeps the config ones", () => {
    const r = run({}, "", ["--no-http"]);
    expect(line(r.out, "PASS", "admin-migration")).toBe(true);
    expect(r.out).not.toContain("nostore/admin");
  });
});

describe("--probe", () => {
  test("passes when metadata and the gateway are blocked, and cleans up", () => {
    writeFileSync(LOG, "");
    const r = run({}, "", ["--probe"]);
    for (const id of ["probe-public", "probe-metadata", "probe-gateway"]) expect(line(r.out, "PASS", id)).toBe(true);
    const log = readFileSync(LOG, "utf8");
    expect(log).toContain("network create -o com.docker.network.bridge.name=rfyws");
    expect(log).toMatch(/network rm rfy-probe-/);
    expect(log).toMatch(/rm -f rfy-probe-/);
  });
  test("fails when 169.254.169.254 is reachable", () => {
    const r = run({}, "probe-meta", ["--probe"]);
    expect(line(r.out, "FAIL", "probe-metadata")).toBe(true);
    expect(r.code).toBe(1);
  });
  test("is not run without the flag", () => expect(existsSync(LOG) && run().out.includes("probe-public")).toBe(false));
});
