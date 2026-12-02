import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerDriver } from "../src/drivers/docker";

const root = mkdtempSync(join(tmpdir(), "rfy-dd-cache-"));
const wsDir = join(root, "ws");
const logFile = join(root, "docker.log");
const stateFile = join(root, "state.json");
const fakeScript = join(root, "fake-docker.ts");
const fakeBin = join(root, "docker");

mkdirSync(wsDir, { recursive: true });

writeFileSync(
  fakeScript,
  `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
const stateFile = ${JSON.stringify(stateFile)};
const wsDir = ${JSON.stringify(wsDir)};
appendFileSync(logFile, JSON.stringify(args) + "\\n");

const st = JSON.parse(readFileSync(stateFile, "utf8"));

if (args[0] === "container" && args[1] === "inspect") {
  const fmt = args[3] ?? "";
  if (!st.exists) { process.stderr.write("Error: No such container"); process.exit(1); }
  if (fmt.includes("State.Running")) {
    process.stdout.write(st.running ? "true\\n" : "false\\n");
    process.exit(0);
  }
  if (fmt.includes("IPAddress")) {
    process.stdout.write((st.ip ?? "") + "\\n");
    process.exit(0);
  }
}

if (args[0] === "start") {
  if (!st.exists) process.exit(1);
  st.running = true;
  st.ip = st.nextIp ?? st.ip;
  writeFileSync(stateFile, JSON.stringify(st));
  process.exit(0);
}

if (args[0] === "stop") {
  st.running = false;
  writeFileSync(stateFile, JSON.stringify(st));
  process.exit(0);
}

if (args[0] === "rm" || (args[0] === "network" && args[1] === "rm") || (args[0] === "volume" && args[1] === "rm")) {
  if (args[0] === "rm") { st.exists = false; st.running = false; writeFileSync(stateFile, JSON.stringify(st)); }
  process.exit(0);
}

if (args[0] === "exec") {
  if (!st.running) {
    process.stderr.write("Error response from daemon: container is not running\\n");
    process.exit(1);
  }
  // Skip flags like -w <dir> -i and container name
  let i = 1;
  while (i < args.length) {
    if (args[i] === "-w") { i += 2; continue; }
    if (args[i] === "-i") { i += 1; continue; }
    break;
  }
  const cmd = args.slice(i + 1).map((a) => a.replaceAll("/home/student/workspace", wsDir));
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exit(r.exitCode ?? 1);
}

process.exit(0);
`,
);
writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
chmodSync(fakeBin, 0o755);

function resetFake(st: { exists: boolean; running: boolean; ip: string; nextIp?: string }) {
  writeFileSync(logFile, "");
  writeFileSync(stateFile, JSON.stringify(st));
}

function logged(): string[][] {
  const raw = readFileSync(logFile, "utf8").trim();
  return raw ? raw.split("\n").map((l) => JSON.parse(l) as string[]) : [];
}

describe("DockerDriver caching and readFile coalescing", () => {
  beforeEach(() => {
    resetFake({ exists: true, running: true, ip: "172.30.0.10" });
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("caches running state and IP address across repeated calls", async () => {
    const d = new DockerDriver({ backend: "docker", bin: fakeBin, cacheTtlMs: 30_000 });
    expect(await d.address("s1", 3000)).toEqual({ host: "172.30.0.10", port: 3000 });
    expect(await d.address("s1", 4096)).toEqual({ host: "172.30.0.10", port: 4096 });
    expect(await d.address("s1", 8080)).toEqual({ host: "172.30.0.10", port: 8080 });

    const inspects = logged().filter((a) => a[0] === "container" && a[1] === "inspect");
    // 1 for State.Running + 1 for IPAddress; subsequent calls hit both caches
    expect(inspects).toHaveLength(2);
  });

  test("invalidates running state and IP caches on hibernate, wake, and destroy", async () => {
    const d = new DockerDriver({ backend: "docker", bin: fakeBin, cacheTtlMs: 30_000 });
    await d.address("s2", 3000);

    // Hibernate invalidates cache and stops container
    resetFake({ exists: true, running: false, ip: "172.30.0.10", nextIp: "172.30.0.11" });
    // Re-seed running cache as if it were still running before hibernate
    const d2 = new DockerDriver({ backend: "docker", bin: fakeBin, cacheTtlMs: 30_000 });
    resetFake({ exists: true, running: true, ip: "172.30.0.10", nextIp: "172.30.0.11" });
    await d2.address("s2", 3000);
    await d2.hibernate("s2");

    // Wake must not trust stale running/IP cache; it inspects, starts, and gets new IP
    await d2.wake("s2");
    expect(await d2.address("s2", 3000)).toEqual({ host: "172.30.0.11", port: 3000 });

    // Destroy invalidates cache too
    await d2.destroy("s2");
    await expect(d2.address("s2", 3000)).rejects.toThrow(/no such workspace/);
  });

  test("re-inspects state after cache TTL expires", async () => {
    const d = new DockerDriver({ backend: "docker", bin: fakeBin, cacheTtlMs: 40 });
    await d.address("s3", 3000);
    await Bun.sleep(60);
    await d.address("s3", 3000);

    const stateInspects = logged().filter((a) => a[0] === "container" && a[1] === "inspect" && a[3]?.includes("State.Running"));
    expect(stateInspects).toHaveLength(2);
  });

  test("coalesces readFile metadata + read into a single docker exec call", async () => {
    const d = new DockerDriver({ backend: "docker", bin: fakeBin, cacheTtlMs: 30_000 });
    writeFileSync(join(wsDir, "hello.txt"), "hello world");
    writeFileSync(join(wsDir, "bin.dat"), new Uint8Array([1, 2, 0, 3]));
    writeFileSync(join(wsDir, "big.txt"), "a".repeat(256 * 1024 + 50));

    // Warm state cache first
    await d.address("s4", 3000);
    writeFileSync(logFile, "");

    const small = await d.readFile("s4", "hello.txt");
    expect(small).toEqual({ content: "hello world", truncated: false });
    expect(logged().filter((a) => a[0] === "exec")).toHaveLength(1);

    const big = await d.readFile("s4", "big.txt");
    expect(big.truncated).toBe(true);
    expect(big.content.length).toBe(256 * 1024);

    await expect(d.readFile("s4", "missing.txt")).rejects.toThrow(/file not found/);
    await expect(d.readFile("s4", "bin.dat")).rejects.toThrow(/binary file/);
  });
});
