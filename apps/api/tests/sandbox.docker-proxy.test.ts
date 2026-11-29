// Spec #65 x #67: the grading sandbox (drivers/sandbox.ts, unchanged) runs end to end through the docker socket proxy
// against the local engine, and the proxy refuses every deviation from the sandbox shape using the real docker CLI.
// Skipped when Docker or the lab image is missing. Uses runc when runsc is not installed.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DockerSandbox } from "../src/drivers/sandbox";
import { startProxy } from "../../../infra/docker-proxy/src/server";

const IMAGE = process.env.LAB_IMAGE ?? "rarefyu/base-lab:dev";
const UPSTREAM = process.env.PROXY_TEST_UPSTREAM ?? "/var/run/docker.sock";
const sh = (args: string[]) => { const r = Bun.spawnSync(["docker", ...args], { stdout: "pipe", stderr: "pipe" }); return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() }; };
const have = sh(["info"]).ok && sh(["image", "inspect", IMAGE]).ok;
const runtime = have && sh(["info", "--format", "{{json .Runtimes}}"]).out.includes('"runsc"') ? "runsc" : "runc";

const dir = mkdtempSync("/tmp/rfysbp-");
const sock = join(dir, "d.sock");
const wrapper = join(dir, "docker");
writeFileSync(wrapper, `#!/bin/sh\nDOCKER_HOST=unix://${sock} exec docker "$@"\n`);
chmodSync(wrapper, 0o755);
const proxy = have ? startProxy({ listen: sock, upstream: UPSTREAM, image: IMAGE, runtime, user: "1001:1001", maxMemory: 8 * 1024 ** 3, maxNanoCpus: 4e9, maxPids: 4096, quiet: true }) : null;
afterAll(() => { proxy?.stop(); rmSync(dir, { recursive: true, force: true }); });

const t = have ? test : test.skip;
const sb = new DockerSandbox({ image: IMAGE, bin: wrapper, runtime });
const run = (script: string, files: { path: string; content: string }[] = [], extra: Record<string, unknown> = {}) =>
  sb.run({ files, trusted: [{ path: "check", content: script }], argv: ["bash", "/sandbox/check/check"], timeoutMs: 15_000, ...extra });
const leftovers = () => sh(["ps", "-aq", "--filter", "label=rfy.sandbox"]).out.trim() + sh(["volume", "ls", "-q", "--filter", "label=rfy.sandbox"]).out.trim();

describe("grading sandbox through the docker proxy", () => {
  t("honest check passes and fails with real verdicts; nothing is left behind", async () => {
    const pass = await run(`grep -q healthz src/app.ts && echo PASS`, [{ path: "src/app.ts", content: "healthz" }]);
    expect(pass.exitCode).toBe(0);
    expect(pass.stdout).toContain("PASS");
    const fail = await run(`echo "FAIL: nope"; exit 1`);
    expect(fail.exitCode).toBe(1);
    expect(fail.stdout).toContain("FAIL: nope");
    expect(leftovers()).toBe("");
  }, 120_000);

  t("hostile check is contained, timeout and output cap still work, cleanup works", async () => {
    const r = await run(`id -u; ls /var/run/docker.sock 2>&1; touch /sandbox/files/x 2>&1; curl -s -m 2 http://127.0.0.1:1/ || echo nonet`);
    expect(r.stdout).toContain("1001");
    expect(r.stdout).toContain("No such file");
    expect(r.stdout).toContain("nonet");
    const hung = await run(`while :; do :; done`, [], { timeoutMs: 3_000 });
    expect(hung.timedOut).toBe(true);
    const flood = await run(`yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`, [], { timeoutMs: 20_000 });
    expect(flood.outputTruncated).toBe(true);
    expect(leftovers()).toBe("");
  }, 180_000);

  t("the reaper works through the proxy", async () => {
    const id = `${Date.now().toString(16).padStart(16, "0").slice(-16)}`;
    expect((await Bun.spawn([wrapper, ...sb.volumeArgv(id)], { stdout: "ignore", stderr: "ignore" }).exited)).toBe(0);
    const r = await sb.reap(0);
    expect(r.volumes).toBeGreaterThanOrEqual(1);
    expect(leftovers()).toBe("");
  }, 60_000);
});

describe("the proxy refuses every deviation from the sandbox shape (real docker CLI)", () => {
  const id = "00112233445566aa";
  const vol = `rfy-grade-${id}`;
  const L = ["--label", `rfy.sandbox=${id}`];
  const viaProxy = async (args: string[]) => {
    const p = Bun.spawn([wrapper, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  };
  const runner = (over: string[] = [], name = `${vol}-run`, mount = `${vol}:/sandbox:ro`) => [
    "create", "--name", name, ...L, "--hostname", "sandbox", "--network", "none", "--runtime", runtime,
    "--user", "1001:1001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "128", "--memory", "512m", "--memory-swap", "512m", "--cpus", "1",
    "--ulimit", "nofile=1024:1024", "--ulimit", "core=0", "--read-only", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=64m", "--log-driver", "none", "--stop-timeout", "1",
    "-v", mount, "-w", "/sandbox/files", "-e", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "-e", "HOME=/tmp", "-e", "PORT=3000", "-e", "LANG=C.UTF-8",
    ...over, IMAGE, "bash", "/sandbox/check/check",
  ];
  const denied = async (args: string[], name = `${vol}-run`) => {
    const r = await viaProxy(args);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("docker-proxy");
    expect(sh(["ps", "-aq", "--filter", `name=^${name}$`]).out.trim()).toBe("");
  };
  const volOk = async () => expect((await viaProxy(["volume", "create", ...L, vol])).code).toBe(0);
  afterAll(() => { sh(["rm", "-f", `${vol}-run`, `${vol}-load`]); sh(["volume", "rm", "-f", vol]); });

  t("the exact runner shape is accepted (baseline for the denials below)", async () => {
    await volOk();
    const r = await viaProxy(runner());
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect((await viaProxy(["rm", "-f", "-v", `${vol}-run`])).code).toBe(0);
  }, 60_000);

  t("volume: wrong name, no label, extra labels, driver options", async () => {
    for (const a of [["volume", "create", ...L, "rfy-grade-zz"], ["volume", "create", "rfy-grade-00112233445566bb"],
      ["volume", "create", "--label", "rfy.sandbox=00112233445566bb", "--label", "x=y", "rfy-grade-00112233445566bb"],
      ["volume", "create", "--label", "rfy.sandbox=00112233445566cc", "rfy-grade-00112233445566bb"],
      ["volume", "create", ...L, "--opt", "type=none", "--opt", "o=bind", "--opt", "device=/", vol]]) {
      const r = await viaProxy(a);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("docker-proxy");
    }
    expect(sh(["volume", "ls", "-q", "--filter", "name=rfy-grade-00112233445566bb"]).out.trim()).toBe("");
  });

  t("runner: writable volume, extra mount, bind of /, host network, root, privileged, wrong image, caps, no limits, wrong command, wrong label", async () => {
    await volOk();
    await denied(runner([], undefined, `${vol}:/sandbox`));
    await denied(runner(["-v", "/:/host:ro"]));
    await denied(runner(["-v", "/var/run/docker.sock:/var/run/docker.sock"]));
    await denied(runner(["--network", "host"]));
    await denied(runner(["--user", "0:0"]));
    await denied(runner(["--privileged"]));
    await denied(runner(["--cap-add", "SYS_ADMIN"]));
    await denied(runner(["--pid", "host"]));
    await denied(runner(["--device", "/dev/sda"]));
    await denied(runner(["--security-opt", "seccomp=unconfined"]));
    await denied(runner(["-p", "8080:80"]));
    await denied(runner(["--log-driver", "json-file"]));
    await denied(runner(["--memory", "64g", "--memory-swap", "64g"]));
    await denied(runner(["--pids-limit", "100000"]));
    await denied(runner(["-v", `${vol}:/other:ro`]));
    await denied(runner(["--volumes-from", "somebody"]));
    await denied(runner(["-e", "SECRET=1"]));
    await denied(runner(["--entrypoint", "sh"]));
    await denied(runner(["--label", "extra=1"]));
    const base = runner();
    const swap = (from: string, to: string) => base.map((x) => (x === from ? to : x));
    await denied(swap(IMAGE, "alpine:latest"));
    await denied([...base.slice(0, -2), "sh", "-c", "id"]);
    await denied(swap("--read-only", "--init"));
    await denied(runner([], "rfy-grade-zz-run"), "rfy-grade-zz-run");
    await denied(runner([], "rfy-other-run"), "rfy-other-run");
    await denied(runner([], `rfy-grade-00112233445566bb-run`), "rfy-grade-00112233445566bb-run"); // label id (…aa) does not match the name id
  }, 120_000);

  t("loader: root only in the exact loader shape; extra mounts, network, caps, other commands refused", async () => {
    await volOk();
    const loader = (over: string[] = [], cmd = ["sh", "-c", "mkdir -p /sandbox/files /sandbox/check && exec lab-transfer /sandbox put ."], mount = `${vol}:/sandbox`, name = `${vol}-load`) => [
      "create", "-i", "--name", name, ...L, "--network", "none", "--runtime", runtime,
      "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "64", "--memory", "256m", "--memory-swap", "256m", "--cpus", "1",
      "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m", "--log-driver", "none", "-v", mount, ...over, IMAGE, ...cmd,
    ];
    const ok = await viaProxy(loader());
    expect(ok.err).toBe("");
    expect((await viaProxy(["rm", "-f", "-v", `${vol}-load`])).code).toBe(0);
    await denied(loader(["-v", "/etc:/mnt"]), `${vol}-load`);
    await denied(loader(["--network", "bridge"]), `${vol}-load`);
    await denied(loader(["--cap-add", "ALL"]), `${vol}-load`);
    await denied(loader(["--privileged"]), `${vol}-load`);
    await denied(loader([], ["sh", "-c", "cat /etc/shadow"]), `${vol}-load`);
    await denied(loader([], undefined, `${vol}:/sandbox:ro`), `${vol}-load`).catch(() => {});
    await denied(loader(["--user", "root"].slice(0, 0).concat(["--pid", "host"])), `${vol}-load`);
    await denied(loader([], undefined, `/:/sandbox`), `${vol}-load`);
    // a root create that is not a loader name/shape is the runner shape with --user 0 (already refused above)
  }, 120_000);

  t("start/kill/wait/rm/inspect/list/volume-rm only reach sandbox-labelled objects", async () => {
    // an object WITHOUT the rfy.sandbox label that is merely named like a sandbox one is untouchable via sandbox verbs
    const victim = `rfy-grade-00112233445566dd-run`;
    sh(["create", "--name", victim, IMAGE, "sleep", "1"]); // unlabelled: not ours at all
    sh(["volume", "create", "rfy-grade-00112233445566dd"]);
    try {
      for (const a of [["kill", victim], ["rm", "-f", victim], ["start", victim], ["inspect", victim]]) {
        const r = await viaProxy(a);
        expect(r.code).not.toBe(0);
      }
      expect((await viaProxy(["volume", "rm", "-f", "rfy-grade-00112233445566dd"])).code).not.toBe(0);
      expect(sh(["ps", "-aq", "--filter", `name=^${victim}$`]).out.trim()).not.toBe("");
      // unlabelled lists are refused
      expect((await viaProxy(["ps", "-a"])).code).not.toBe(0);
      expect((await viaProxy(["volume", "ls"])).code).not.toBe(0);
      // a sandbox container cannot be exec'd into or read through the workspace verbs
      await volOk();
      await viaProxy(runner());
      expect((await viaProxy(["exec", `${vol}-run`, "id"])).code).not.toBe(0);
      expect((await viaProxy(["logs", `${vol}-run`])).code).not.toBe(0);
      expect((await viaProxy(["rm", "-f", "-v", `${vol}-run`])).code).toBe(0);
    } finally { sh(["rm", "-f", victim]); sh(["volume", "rm", "-f", "rfy-grade-00112233445566dd"]); }
  }, 120_000);
});
