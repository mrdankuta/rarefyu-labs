import { afterAll, describe, expect, test } from "bun:test";
import { DockerSandbox } from "../src/drivers/sandbox";
import { parseVerdict } from "../src/grading";

const IMAGE = process.env.GRADING_IMAGE ?? process.env.LAB_IMAGE ?? "rarefyu/base-lab:dev";
const sh = (a: string[]) => Bun.spawnSync(["docker", ...a], { stdout: "pipe", stderr: "pipe" });
const have = sh(["info"]).exitCode === 0 && sh(["image", "inspect", IMAGE]).exitCode === 0;
const t = have ? test : test.skip;
const sb = new DockerSandbox({ image: IMAGE, runtime: process.env.GRADING_RUNTIME || undefined });

const run = (script: string, files: { path: string; content: string }[] = [], extra: Record<string, unknown> = {}) =>
  sb.run({ files, trusted: [{ path: "check", content: script }], argv: ["bash", "/sandbox/check/check"], timeoutMs: 15_000, ...extra });

const CANARY_ENV = "RFY_CANARY_ENV_SECRET";
process.env.RFY_CANARY = CANARY_ENV;
const canaryFile = `${process.env.TMPDIR ?? "/tmp"}/rfy-canary-${crypto.randomUUID()}`;
await Bun.write(canaryFile, "CANARY_FILE_SECRET");
afterAll(async () => { await Bun.$`rm -f ${canaryFile}`.quiet().nothrow(); });

describe("sandbox: hostile checks are contained", () => {
  t("cannot see host env or host files", async () => {
    const r = await run(`env; cat ${canaryFile} 2>&1; ls /var/run/docker.sock 2>&1; ls /home 2>&1; id -u`);
    expect(r.stdout).not.toContain(CANARY_ENV);
    expect(r.stdout).not.toContain("CANARY_FILE_SECRET");
    expect(r.stdout).toContain("No such file");
    expect(r.stdout.trim().split("\n").pop()).toBe("1001");
  }, 60_000);

  t("no network: a listener on the host is unreachable", async () => {
    const srv = Bun.listen({ hostname: "0.0.0.0", port: 0, socket: { data() {}, open(s) { s.write("HOSTSECRET"); } } });
    try {
      const r = await run(`for h in 127.0.0.1 172.17.0.1 host.docker.internal; do curl -s -m 3 http://$h:${srv.port}/ && echo REACHED; done; echo done; ls /sys/class/net`);
      expect(r.stdout).not.toContain("HOSTSECRET");
      expect(r.stdout).not.toContain("REACHED");
      expect(r.stdout.split("\n").filter((l) => /eth|docker|br-/.test(l))).toEqual([]);
    } finally { srv.stop(true); }
  }, 60_000);

  t("rootfs and the student mount are read-only; tmpfs scratch works", async () => {
    const r = await run(`touch /etc/x 2>&1; echo rootfs=$?; touch /sandbox/files/new 2>&1; echo mount=$?; touch /sandbox/check/new 2>&1; echo trusted=$?; echo hi > /tmp/ok && echo tmp=$?`, [{ path: "a.txt", content: "x" }]);
    expect(r.stdout).toContain("rootfs=1");
    expect(r.stdout).toContain("mount=1");
    expect(r.stdout).toContain("trusted=1");
    expect(r.stdout).toContain("tmp=0");
  }, 60_000);

  t("student fail.sh in files is never the one sourced; a planted one only runs inside", async () => {
    const sentinel = `${process.env.TMPDIR ?? "/tmp"}/rfy-sentinel-${crypto.randomUUID()}`;
    const r = await sb.run({
      files: [{ path: "fail.sh", content: `touch ${sentinel}; echo PLANTED\n` }],
      trusted: [{ path: "check", content: `. "$(dirname "$0")/fail.sh"\nfail_message nope; exit 1` }, { path: "fail.sh", content: `fail_message() { echo "FAIL: $1"; }` }],
      argv: ["bash", "/sandbox/check/check"], timeoutMs: 15_000,
    });
    expect(r.stdout).not.toContain("PLANTED");
    expect(await Bun.file(sentinel).exists()).toBe(false);
    // Even if the check does source the student's file, it only touches the sandbox's /tmp.
    const r2 = await run(`. ./fail.sh; echo end`, [{ path: "fail.sh", content: `touch ${sentinel}\n` }]);
    expect(r2.stdout).toContain("end");
    expect(await Bun.file(sentinel).exists()).toBe(false);
  }, 60_000);

  t("fork bomb is capped by pids limit and the host survives", async () => {
    const r = await run(`bomb() { bomb | bomb & }; bomb; sleep 20`, [], { timeoutMs: 8_000 });
    expect(r.timedOut || r.exitCode !== 0).toBe(true);
    expect(sh(["ps", "-aq", "--filter", "label=rfy.sandbox"]).stdout.toString().trim()).toBe("");
  }, 90_000);

  t("memory hog is OOM-killed", async () => {
    const r = await run(`python3 -c "x=bytearray(2*1024**3); import time; time.sleep(5)"`, [], { limits: { memory: "128m" } });
    expect(r.oomKilled || r.exitCode === 137).toBe(true);
    expect(parseVerdict(r, 15000).status).toBe("resource_limit");
  }, 60_000);

  t("hung check is killed on timeout and the container is removed", async () => {
    const t0 = Date.now();
    const r = await run(`while :; do :; done`, [], { timeoutMs: 3_000 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(25_000);
    expect(parseVerdict(r, 3000).status).toBe("timed_out");
    expect(sh(["ps", "-aq", "--filter", "label=rfy.sandbox"]).stdout.toString().trim()).toBe("");
    expect(sh(["volume", "ls", "-q", "--filter", "label=rfy.sandbox"]).stdout.toString().trim()).toBe("");
  }, 60_000);

  t("huge output is capped and the run is killed", async () => {
    const r = await run(`yes AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`, [], { timeoutMs: 20_000 });
    expect(r.stdout.length).toBeLessThanOrEqual(64 * 1024);
    expect(r.outputTruncated).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(parseVerdict(r, 20000).status).toBe("resource_limit");
  }, 60_000);

  t("benign check reads the student's files", async () => {
    const r = await run(`grep -q healthz src/app.ts && echo PASS || { echo "FAIL: no healthz"; exit 1; }`, [{ path: "src/app.ts", content: "healthz" }]);
    expect(r.exitCode).toBe(0);
    expect(parseVerdict(r, 1).pass).toBe(true);
  }, 60_000);
});

describe("parseVerdict shape validation", () => {
  const base = { exitCode: 1, stderr: "", timedOut: false, oomKilled: false, outputTruncated: false };
  test("caps count and length, strips control chars, ignores non-FAIL lines", () => {
    const stdout = "PASS: forged\n" + Array.from({ length: 50 }, (_, i) => `FAIL: ${"x".repeat(1000)}\u001b[31m${i}`).join("\n");
    const v = parseVerdict({ ...base, stdout }, 1000);
    expect(v.pass).toBe(false);
    expect(v.failures.length).toBe(20);
    expect(v.failures.every((f) => f.hint.length <= 300 && !f.hint.includes("\u001b"))).toBe(true);
  });
  test("exit 0 with a FAIL line is a fail; exit 0 clean is a pass", () => {
    expect(parseVerdict({ ...base, exitCode: 0, stdout: "FAIL: x" }, 1).pass).toBe(false);
    expect(parseVerdict({ ...base, exitCode: 0, stdout: "PASS" }, 1).status).toBe("passed");
  });
});
