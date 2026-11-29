import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "../../../infra/setup-docker-address-pools.sh");
const CHECK = join(import.meta.dir, "../../../infra/check-address-pools.sh");
const hasJq = Bun.spawnSync(["which", "jq"]).exitCode === 0;
const t = hasJq ? test : test.skip;

/** A sandbox with a daemon.json and fake systemctl / ip / docker on PATH: the real daemon is never touched. */
function sandbox(opts: { conf?: string; routes?: string; dockerOk?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "pools-"));
  const bin = join(dir, "bin"); Bun.spawnSync(["mkdir", bin]);
  const fake = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  fake("systemctl", `echo "$@" >> ${dir}/calls`);
  fake("docker", opts.dockerOk === false ? "exit 1" : "exit 0");
  fake("ip", `case "$*" in *addr*) echo "2: eth0 inet 10.0.0.5/16 brd 10.0.255.255";; *) printf '%s\\n' "${opts.routes ?? "default via 10.0.0.1 dev eth0\n10.0.0.0/16 dev eth0"}";; esac`);
  const conf = join(dir, "daemon.json");
  if (opts.conf !== undefined) writeFileSync(conf, opts.conf);
  const run = (...args: string[]) => {
    const r = Bun.spawnSync(["bash", SCRIPT, ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DAEMON_JSON: conf }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const calls = () => { try { return readFileSync(join(dir, "calls"), "utf8"); } catch { return ""; } };
  return { dir, conf, run, calls, read: () => JSON.parse(readFileSync(conf, "utf8")), baks: () => readdirSync(dir).filter((f) => f.startsWith("daemon.json.bak.")), done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("infra/docker-daemon.json", () => {
  test("valid JSON; /15 carved into /24s is 512 networks (>= 100)", () => {
    const j = JSON.parse(readFileSync(join(import.meta.dir, "../../../infra/docker-daemon.json"), "utf8"));
    const p = j["default-address-pools"][0];
    const [, bits] = p.base.split("/");
    expect(2 ** (p.size - Number(bits))).toBe(512);
    expect(p.base).toBe("10.200.0.0/15");
    expect(Number(p.base.split(".")[1]) % 2).toBe(0); // /15 must start on an even second octet
  });
});

describe("setup-docker-address-pools.sh", () => {
  t("keeps the gVisor runtime and every other key, backs up, restarts docker once", () => {
    const s = sandbox({ conf: JSON.stringify({ runtimes: { runsc: { path: "/usr/local/bin/runsc" } }, "log-driver": "journald" }) });
    const r = s.run();
    expect(r.code).toBe(0);
    const j = s.read();
    expect(j.runtimes.runsc.path).toBe("/usr/local/bin/runsc");
    expect(j["log-driver"]).toBe("journald");
    expect(j["default-address-pools"]).toEqual([{ base: "10.200.0.0/15", size: 24 }]);
    expect(j["live-restore"]).toBe(true);
    expect(s.baks()).toHaveLength(1);
    expect(s.calls().trim().split("\n")).toEqual(["restart docker"]);
    s.done();
  });
  t("idempotent: a second run changes nothing and does not restart docker", () => {
    const s = sandbox({ conf: "{}" });
    s.run();
    const before = readFileSync(s.conf, "utf8");
    const r = s.run();
    expect(r.out).toContain("already configured");
    expect(readFileSync(s.conf, "utf8")).toBe(before);
    expect(s.calls().trim().split("\n")).toHaveLength(1);
    expect(s.baks()).toHaveLength(1); // only the first run backed up
    s.done();
  });
  t("--dry-run prints the merge and touches nothing", () => {
    const s = sandbox({ conf: JSON.stringify({ runtimes: { runsc: { path: "/x" } } }) });
    const r = s.run("--dry-run");
    expect(JSON.parse(r.out).runtimes.runsc.path).toBe("/x");
    expect(JSON.parse(readFileSync(s.conf, "utf8"))["default-address-pools"]).toBeUndefined();
    expect(s.calls()).toBe("");
    s.done();
  });
  t("a missing daemon.json is created", () => {
    const s = sandbox({});
    expect(s.run().code).toBe(0);
    expect(s.read()["default-address-pools"]).toBeDefined();
    s.done();
  });
  t("a corrupt daemon.json is refused untouched", () => {
    const s = sandbox({ conf: "{ not json" });
    const r = s.run();
    expect(r.code).not.toBe(0);
    expect(readFileSync(s.conf, "utf8")).toBe("{ not json");
    expect(s.calls()).toBe("");
    s.done();
  });
  t("refuses when the pool overlaps a local network, unless --force", () => {
    const s = sandbox({ conf: "{}", routes: "10.200.5.0/24 dev eth1" });
    const r = s.run();
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("OVERLAP");
    expect(s.calls()).toBe("");
    expect(s.run("--force").code).toBe(0);
    s.done();
  });
  t("docker not coming back restores the previous config", () => {
    const original = JSON.stringify({ runtimes: { runsc: { path: "/x" } } });
    const s = sandbox({ conf: original, dockerOk: false });
    const r = s.run();
    expect(r.code).not.toBe(0);
    expect(readFileSync(s.conf, "utf8")).toBe(original);
    expect(s.calls().trim().split("\n")).toEqual(["restart docker", "restart docker"]);
    s.done();
  });
});

describe("check-address-pools.sh", () => {
  test("is syntactically valid bash", () => {
    expect(Bun.spawnSync(["bash", "-n", CHECK]).exitCode).toBe(0);
    expect(Bun.spawnSync(["bash", "-n", SCRIPT]).exitCode).toBe(0);
  });
});
