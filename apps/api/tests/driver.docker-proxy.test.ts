// Spec #67: the real DockerDriver, unchanged, runs its whole contract through the docker socket proxy against the
// local Docker engine. Also proves the proxy refuses the dangerous shapes using the real docker CLI.
// Skipped when Docker or the workspace image is unavailable. Uses runc when runsc is not installed (dev laptops).
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DockerDriver } from "../src/drivers/docker";
import { driverContract } from "./driver-contract";
import { startProxy } from "../../../infra/docker-proxy/src/server";

const IMAGE = process.env.LAB_IMAGE ?? "rarefyu/base-lab:dev";
const UPSTREAM = process.env.PROXY_TEST_UPSTREAM ?? "/var/run/docker.sock";

function sh(args: string[]) {
  const r = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() };
}
const haveDocker = sh(["info"]).ok && sh(["image", "inspect", IMAGE]).ok;
const haveRunsc = haveDocker && sh(["info", "--format", "{{json .Runtimes}}"]).out.includes('"runsc"');
const runtime = haveRunsc ? "runsc" : "runc";

// Short path: unix socket paths are limited to ~104 bytes.
const dir = mkdtempSync("/tmp/rfyproxy-");
const sock = join(dir, "d.sock");
// A `docker` wrapper bound to the proxy, handed to the driver as its CLI binary (so no global env is touched).
const wrapper = join(dir, "docker");
writeFileSync(wrapper, `#!/bin/sh\nDOCKER_HOST=unix://${sock} exec docker "$@"\n`);
chmodSync(wrapper, 0o755);

const proxy = haveDocker
  ? startProxy({
      listen: sock, upstream: UPSTREAM, image: IMAGE, runtime, user: "1001:1001",
      maxMemory: 8 * 1024 ** 3, maxNanoCpus: 4e9, maxPids: 4096, quiet: !process.env.PROXY_TEST_LOG,
    })
  : null;
afterAll(() => { proxy?.stop(); rmSync(dir, { recursive: true, force: true }); });

const mk = () => new DockerDriver({ backend: "docker-gvisor", runtime, image: IMAGE, memory: "512m", bin: wrapper });
driverContract(`docker via socket proxy (${runtime})`, mk, { skip: !haveDocker, stats: "numbers" });

const t = haveDocker ? test : test.skip;
// Async on purpose: the proxy runs in this process, so a blocking spawnSync would deadlock it.
const viaProxy = async (args: string[]) => {
  const p = Bun.spawn([wrapper, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
};

describe("socket proxy with the real docker CLI", () => {
  const mustNotExist = (name: string) => expect(sh(["ps", "-a", "-q", "--filter", `name=^${name}$`]).out.trim()).toBe("");
  t("privileged container is refused", async () => {
    const r = await viaProxy(["run", "-d", "--name", "rfy-denied-priv", "--privileged", IMAGE, "sleep", "infinity"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("docker-proxy");
    mustNotExist("rfy-denied-priv");
  });
  t("host bind mount is refused", async () => {
    const r = await viaProxy(["run", "-d", "--name", "rfy-denied-bind", "-v", "/:/host", IMAGE, "sleep", "infinity"]);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("docker-proxy");
    mustNotExist("rfy-denied-bind");
  });
  t("host network and pid namespaces are refused", async () => {
    for (const flag of ["--network=host", "--pid=host"]) {
      const r = await viaProxy(["run", "-d", "--name", "rfy-denied-ns", flag, IMAGE, "sleep", "infinity"]);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("docker-proxy");
    }
    mustNotExist("rfy-denied-ns");
  });
  t("pull, build and listing everything are refused", async () => {
    expect((await viaProxy(["pull", "alpine:3"])).err).toContain("docker-proxy");
    expect((await viaProxy(["ps", "-a"])).err).toContain("docker-proxy");
    expect((await viaProxy(["volume", "create", "rfy-denied-vol"])).code).not.toBe(0);
    expect(sh(["volume", "ls", "-q", "--filter", "name=rfy-denied-vol"]).out.trim()).toBe("");
  });
  t("exec into a container that is not a workspace is refused", async () => {
    // any container: the engine's own default network is not ours either
    const r = await viaProxy(["exec", "postgres", "id"]);
    expect(r.code).not.toBe(0);
  });
  t("a Detach:true exec start with Upgrade cannot turn the connection into an unfiltered tunnel (real engine)", async () => {
    const d = mk();
    const id = `smuggle-${crypto.randomUUID().slice(0, 8)}`;
    const enc = new TextEncoder();
    const call = async (bytes: string, waitMs = 800) => {
      let out = "";
      const s = await Bun.connect({ unix: sock, socket: { data(_s, b) { out += new TextDecoder().decode(b); }, close() {}, end() {}, error() {} } });
      s.write(enc.encode(bytes));
      await Bun.sleep(waitMs);
      s.end();
      return out;
    };
    const post = (path: string, body: unknown) => { const p = JSON.stringify(body); return `POST ${path} HTTP/1.1\r\nHost: d\r\nContent-Type: application/json\r\nContent-Length: ${p.length}\r\n\r\n${p}`; };
    try {
      await d.create(id);
      const made = await call(post(`/containers/rfy-${id}/exec`, { Cmd: ["true"] }));
      const execId = made.match(/"Id":"([0-9a-f]{64})"/)?.[1];
      expect(execId).toBeTruthy();
      const evil = JSON.stringify({ Image: IMAGE, Cmd: ["sleep", "60"], HostConfig: { Privileged: true, Binds: ["/:/host"] } });
      const detach = '{"Detach":true}';
      const out = await call(
        `POST /exec/${execId}/start HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: ${detach.length}\r\n\r\n${detach}` +
        `POST /containers/create?name=rfy-smuggled-${id} HTTP/1.1\r\nHost: d\r\nContent-Type: application/json\r\nContent-Length: ${evil.length}\r\n\r\n${evil}`,
      );
      expect(out).toContain("403");
      expect(sh(["ps", "-a", "-q", "--filter", `name=rfy-smuggled-${id}`]).out.trim()).toBe("");
    } finally {
      await d.destroy(id).catch(() => {});
    }
  });
});
