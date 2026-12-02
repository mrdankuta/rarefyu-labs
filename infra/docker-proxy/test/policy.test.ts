import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startProxy } from "../src/server";
import { CFG, fakeUpstream, goodCreate, request, tmpDir } from "./helpers";
import { join } from "node:path";

const t = tmpDir();
const OURS = "a".repeat(64);
const up = fakeUpstream(t.dir, (kind, ref) => (kind === "networks" && ref === "1".repeat(64) ? { "rfy.workspace": "x" } : ref === OURS ? { "rfy.workspace": "x" } : ref.startsWith("f") ? { other: "1" } : null));
const sock = join(t.dir, "proxy.sock");
let proxy: { stop(): void };
beforeAll(() => { proxy = startProxy({ listen: sock, upstream: up.path, ...CFG, quiet: true }); });
afterAll(() => { proxy.stop(); up.stop(); t.rm(); });

const reached = () => up.seen.length;
async function denied(method: string, target: string, body?: unknown, extra?: Record<string, string>) {
  const before = reached();
  const r = await request(sock, method, target, body, extra);
  expect(r.status).toBe(403);
  expect(reached()).toBe(before); // never reached upstream
}
async function allowed(method: string, target: string, body?: unknown) {
  const before = reached();
  const r = await request(sock, method, target, body);
  expect(r.status).toBe(200);
  expect(reached()).toBe(before + 1);
  return up.seen.at(-1)!;
}

describe("container create: what the driver sends passes", () => {
  test("exact driver shape", async () => { await allowed("POST", "/v1.56/containers/create?name=rfy-abc123", goodCreate()); });
  test("without resolv.conf bind", async () => {
    const b = goodCreate(); (b.HostConfig as any).Binds = ["rfy-abc123-home:/home/student"];
    await allowed("POST", "/containers/create?name=rfy-abc123", b);
  });
  test("with per-workspace network endpoint", async () => {
    await allowed("POST", "/containers/create?name=rfy-abc123", goodCreate("abc123", { NetworkingConfig: { EndpointsConfig: { "rfy-abc123": {} } } }));
  });
  test("with deterministic seat home volume", async () => {
    const b = goodCreate(); (b.HostConfig as any).Binds = ["rfy-seat-seat_1-home:/home/student", `${CFG.resolvConf}:/etc/resolv.conf:ro`];
    await allowed("POST", "/containers/create?name=rfy-abc123", b);
  });
});

describe("container create: denied shapes never reach upstream", () => {
  const url = "/containers/create?name=rfy-abc123";
  const cases: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    ["privileged", {}, { Privileged: true }],
    ["host bind /", {}, { Binds: ["/:/host"] }],
    ["docker socket bind", {}, { Binds: ["rfy-abc123-home:/home/student", "/var/run/docker.sock:/var/run/docker.sock"] }],
    ["resolv.conf rw", {}, { Binds: ["rfy-abc123-home:/home/student", `${CFG.resolvConf}:/etc/resolv.conf`] }],
    ["other host file ro", {}, { Binds: ["rfy-abc123-home:/home/student", "/etc/shadow:/etc/resolv.conf:ro"] }],
    ["another workspace's volume", {}, { Binds: ["rfy-other-home:/home/student"] }],
    ["two home volumes", {}, { Binds: ["rfy-abc123-home:/home/student", "rfy-seat-s1-home:/home/student"] }],
    ["non-rfy named volume", {}, { Binds: ["pgdata:/home/student"] }],
    ["Mounts bind", {}, { Mounts: [{ Type: "bind", Source: "/", Target: "/h" }] }],
    ["VolumesFrom", {}, { VolumesFrom: ["postgres"] }],
    ["host network", {}, { NetworkMode: "host" }],
    ["other network", {}, { NetworkMode: "bridge" }],
    ["container network", {}, { NetworkMode: "container:postgres" }],
    ["host pid", {}, { PidMode: "host" }],
    ["host ipc", {}, { IpcMode: "host" }],
    ["host uts", {}, { UTSMode: "host" }],
    ["host userns", {}, { UsernsMode: "host" }],
    ["host cgroupns", {}, { CgroupnsMode: "host" }],
    ["cgroup parent", {}, { CgroupParent: "/foo" }],
    ["CapAdd", {}, { CapAdd: ["SYS_ADMIN"] }],
    ["CapDrop missing ALL", {}, { CapDrop: ["NET_RAW"] }],
    ["devices", {}, { Devices: [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda", CgroupPermissions: "rwm" }] }],
    ["device cgroup rules", {}, { DeviceCgroupRules: ["a *:* rwm"] }],
    ["seccomp unconfined", {}, { SecurityOpt: ["no-new-privileges", "seccomp=unconfined"] }],
    ["apparmor unconfined", {}, { SecurityOpt: ["apparmor=unconfined"] }],
    ["no SecurityOpt", {}, { SecurityOpt: null }],
    ["wrong runtime", {}, { Runtime: "runc" }],
    ["no runtime", {}, { Runtime: "" }],
    ["no memory limit", {}, { Memory: 0 }],
    ["huge memory", {}, { Memory: 1024 ** 4 }],
    ["no cpu limit", {}, { NanoCpus: 0 }],
    ["no pids limit", {}, { PidsLimit: 0 }],
    ["not read-only", {}, { ReadonlyRootfs: false }],
    ["tmpfs elsewhere", {}, { Tmpfs: { "/etc": "exec" } }],
    ["port publishing", {}, { PortBindings: { "80/tcp": [{ HostPort: "80" }] } }],
    ["publish all", {}, { PublishAllPorts: true }],
    ["sysctls", {}, { Sysctls: { "net.ipv4.ip_forward": "1" } }],
    ["restart policy", {}, { RestartPolicy: { Name: "always", MaximumRetryCount: 0 } }],
    ["extra hosts", {}, { ExtraHosts: ["x:1.2.3.4"] }],
    ["masked paths cleared", {}, { MaskedPaths: [] , ReadonlyPaths: ["/x"] }],
    ["unknown future HostConfig key", {}, { SomethingNew: "x" }],
    ["name prefix", { }, {}], // placeholder replaced below
    ["wrong image", { Image: "alpine" }],
    ["root user", { User: "0" }],
    ["empty user", { User: "" }],
    ["entrypoint", { Entrypoint: ["sh"] }],
    ["other command", { Cmd: ["sh", "-c", "id"] }],
    ["missing label", { Labels: {} }],
    ["foreign label", { Labels: { "rfy.workspace": "abc123", "com.docker.compose.project": "x" } }],
    ["label/name mismatch", { Labels: { "rfy.workspace": "zzz" } }],
    ["exposed ports", { ExposedPorts: { "80/tcp": {} } }],
    ["anonymous volumes", { Volumes: { "/data": {} } }],
    ["extra endpoint", { NetworkingConfig: { EndpointsConfig: { bridge: {} } } }],
    ["tty/attach", { AttachStdin: true }],
    ["healthcheck", { Healthcheck: { Test: ["CMD", "x"] } }],
  ];
  for (const [name, over, host] of cases) {
    if (name === "name prefix") continue;
    test(name, async () => { await denied("POST", url, goodCreate("abc123", over, host)); });
  }
  test("name prefix", async () => { await denied("POST", "/containers/create?name=evil", goodCreate("evil")); });
  test("no name", async () => { await denied("POST", "/containers/create", goodCreate()); });
  test("name/label mismatch", async () => { await denied("POST", "/containers/create?name=rfy-other", goodCreate("abc123")); });
  test("platform query", async () => { await denied("POST", "/containers/create?name=rfy-abc123&platform=linux/amd64", goodCreate()); });
  test("not json", async () => { await denied("POST", url, "{nope"); });
  test("chunked body", async () => {
    const before = reached();
    const r = await request(sock, "POST", url, undefined, { "Transfer-Encoding": "chunked" });
    expect(r.status).toBe(400);
    expect(reached()).toBe(before);
  });
});

describe("other endpoints the driver uses", () => {
  test("ping/info/version", async () => {
    await allowed("HEAD", "/_ping");
    await allowed("GET", "/v1.56/info");
    await allowed("GET", "/version");
  });
  test("container lifecycle by name", async () => {
    await allowed("GET", "/containers/rfy-abc123/json");
    await allowed("POST", "/containers/rfy-abc123/start");
    await allowed("POST", "/containers/rfy-abc123/stop?t=2");
    await allowed("DELETE", "/containers/rfy-abc123?force=1");
  });
  test("stats: one non-streaming sample of a workspace container (#75)", async () => {
    await allowed("GET", "/v1.41/containers/rfy-abc123/stats?stream=false");
    await allowed("GET", `/containers/${OURS}/stats?stream=false`);
  });
  test("stats: streaming, one-shot, extra params, wrong verbs and foreign containers are refused", async () => {
    for (const u of [
      "/containers/rfy-abc123/stats", "/containers/rfy-abc123/stats?stream=true", "/containers/rfy-abc123/stats?stream=1",
      "/containers/rfy-abc123/stats?stream=false&one-shot=true", "/containers/rfy-abc123/stats?stream=false&stream=true",
      "/containers/rfy-abc123/stats?stream=false&x=1", "/containers/rfy-abc123/stats?one-shot=true", "/containers/rfy-abc123/stats/extra?stream=false",
      `/containers/${"f".repeat(64)}/stats?stream=false`, // exists, not ours
      `/containers/${"e".repeat(64)}/stats?stream=false`, // unknown
      "/containers/json/stats?stream=false", "/containers/create/stats?stream=false",
    ]) await denied("GET", u);
    for (const m of ["POST", "DELETE", "PUT"]) await denied(m, "/containers/rfy-abc123/stats?stream=false");
  });
  test("container by id: ours only (resolved via label)", async () => {
    await allowed("POST", `/containers/${OURS}/start`);
    await allowed("POST", `/containers/${OURS}/wait?condition=next-exit`);
    await denied("POST", `/containers/${"f".repeat(64)}/start`); // exists, not ours
    await denied("DELETE", `/containers/${"e".repeat(64)}?force=1`); // unknown
  });
  test("list with our label filter only", async () => {
    await allowed("GET", `/containers/json?all=1&filters=${encodeURIComponent('{"label":{"rfy.workspace":true}}')}`);
    await allowed("GET", `/volumes?filters=${encodeURIComponent('{"label":{"rfy.workspace":true}}')}`);
    await allowed("GET", `/networks?filters=${encodeURIComponent('{"label":{"rfy.workspace":true}}')}`);
    await denied("GET", "/containers/json?all=1");
    await denied("GET", "/volumes");
    await denied("GET", "/networks");
    await denied("GET", `/containers/json?filters=${encodeURIComponent('{"name":{"postgres":true}}')}`);
  });
  test("exec only in rfy containers, no root/privileged/env", async () => {
    await allowed("POST", "/containers/rfy-abc123/exec", { User: "", Privileged: false, Tty: false, AttachStdin: true, AttachStderr: true, AttachStdout: true, DetachKeys: "", Env: null, WorkingDir: "/home/student", Cmd: ["cat"] });
    await allowed("POST", "/containers/rfy-abc123/exec", { User: "", Privileged: false, Tty: true, ConsoleSize: [24, 80], AttachStdin: true, AttachStderr: true, AttachStdout: true, DetachKeys: "", Env: null, WorkingDir: "/home/student/workspace", Cmd: ["tmux", "new-session", "-A", "-s", "t-1"] });
    await denied("POST", "/containers/postgres/exec", { Cmd: ["id"] });
    await denied("POST", `/containers/${"f".repeat(64)}/exec`, { Cmd: ["id"] });
    await denied("POST", "/containers/rfy-abc123/exec", { Cmd: ["id"], Privileged: true });
    await denied("POST", "/containers/rfy-abc123/exec", { Cmd: ["id"], User: "root" });
    await denied("POST", "/containers/rfy-abc123/exec", { Cmd: ["id"], Env: ["A=1"] });
    await denied("POST", "/containers/rfy-abc123/exec", { Cmd: [] });
  });
  test("exec start/json only for execs of our containers", async () => {
    await allowed("POST", `/exec/${"a".repeat(64)}/start`, { Detach: false, Tty: false });
    await allowed("GET", `/exec/${"a".repeat(64)}/json`);
    await denied("POST", `/exec/${"f".repeat(64)}/start`, { Detach: false }); // container of this exec is not ours
  });
  test("network lifecycle", async () => {
    await allowed("POST", "/networks/create", { Name: "rfy-abc123", CheckDuplicate: true, Driver: "bridge", Options: { "com.docker.network.bridge.name": "rfyws0123456789" }, Labels: { "rfy.workspace": "abc123" } });
    await allowed("GET", "/networks/rfy-abc123");
    await allowed("DELETE", "/networks/rfy-abc123");
    await allowed("DELETE", `/networks/${"1".repeat(64)}`);
    await denied("DELETE", `/networks/${"f".repeat(64)}`);
    await denied("DELETE", "/networks/bridge");
    await denied("DELETE", "/networks/host");
  });
  test("network create denied shapes", async () => {
    const base = { Name: "rfy-abc123", Driver: "bridge", Options: { "com.docker.network.bridge.name": "rfyws0123456789" }, Labels: { "rfy.workspace": "abc123" } };
    await denied("POST", "/networks/create", { ...base, Name: "evil" });
    await denied("POST", "/networks/create", { ...base, Driver: "host" });
    await denied("POST", "/networks/create", { ...base, Driver: "macvlan" });
    await denied("POST", "/networks/create", { ...base, Options: { "com.docker.network.bridge.name": "docker0" } });
    await denied("POST", "/networks/create", { ...base, Options: { "com.docker.network.bridge.name": "rfyws0123456789", "com.docker.network.bridge.enable_icc": "true" } });
    await denied("POST", "/networks/create", { ...base, Options: {} });
    await denied("POST", "/networks/create", { ...base, Labels: {} });
    await denied("POST", "/networks/create", { ...base, Internal: true });
    await denied("POST", "/networks/create", { ...base, Attachable: true });
    await denied("POST", "/networks/create", { ...base, ConfigFrom: { Network: "x" } });
    await denied("POST", "/networks/create", { ...base, Ingress: true });
  });
  test("volume lifecycle", async () => {
    await allowed("POST", "/volumes/create", { Name: "rfy-abc123-home", Labels: { "rfy.workspace": "abc123" } });
    await allowed("GET", "/volumes/rfy-abc123-home");
    await allowed("DELETE", "/volumes/rfy-abc123-home?force=1");
  });
  test("seat volume lifecycle", async () => {
    await allowed("POST", "/volumes/create", { Name: "rfy-seat-s1-home", Labels: { "rfy.workspace": "seat-s1" } });
    await allowed("GET", "/volumes/rfy-seat-s1-home");
    await allowed("DELETE", "/volumes/rfy-seat-s1-home?force=1");
  });
  test("volume create denied shapes (bind-mount via driver opts etc.)", async () => {
    const base = { Name: "rfy-abc123-home", Labels: { "rfy.workspace": "abc123" } };
    await denied("POST", "/volumes/create", { ...base, DriverOpts: { type: "none", o: "bind", device: "/" } });
    await denied("POST", "/volumes/create", { ...base, Driver: "other" });
    await denied("POST", "/volumes/create", { ...base, Name: "pgdata" });
    await denied("POST", "/volumes/create", { ...base, Name: "rfy-abc123" });
    await denied("POST", "/volumes/create", { ...base, Labels: {} });
    await denied("DELETE", "/volumes/pgdata?force=1");
    await denied("GET", "/volumes/pgdata");
  });
  test("logs of our containers", async () => {
    await allowed("GET", "/containers/rfy-abc123/logs?follow=1&stdout=1&stderr=1&tail=50");
    await denied("GET", "/containers/postgres/logs?follow=1&stdout=1");
  });
});

describe("everything else is denied", () => {
  const rows: [string, string][] = [
    ["POST", "/images/create?fromImage=alpine"], ["POST", "/build"], ["POST", "/images/load"], ["GET", "/images/json"],
    ["GET", "/images/rfy-x/json"], ["DELETE", "/images/alpine"], ["POST", "/commit?container=rfy-abc123"],
    ["GET", "/containers/json?all=1&filters=%7B%22label%22%3A%7B%22rfy.workspace%22%3Atrue%7D%7D&x=1"],
    ["POST", "/containers/prune"], ["POST", "/networks/prune"], ["POST", "/volumes/prune"], ["POST", "/system/prune"],
    ["GET", "/events"], ["GET", "/system/df"], ["GET", "/swarm"], ["POST", "/swarm/init"], ["GET", "/services"], ["GET", "/secrets"],
    ["GET", "/plugins"], ["POST", "/plugins/pull"], ["GET", "/nodes"], ["POST", "/auth"], ["POST", "/session"],
    ["POST", "/containers/rfy-abc123/update"], ["POST", "/containers/rfy-abc123/rename?name=x"], ["POST", "/containers/rfy-abc123/kill"],
    ["PUT", "/containers/rfy-abc123/archive?path=/"], ["GET", "/containers/rfy-abc123/archive?path=/etc"],
    ["POST", "/containers/rfy-abc123/attach?stream=1"], ["POST", "/containers/rfy-abc123/restart"], ["POST", "/containers/rfy-abc123/pause"],
    ["GET", "/containers/rfy-abc123/changes"], ["GET", "/containers/rfy-abc123/export"], ["GET", "/containers/rfy-abc123/stats"],
    ["POST", "/networks/rfy-abc123/connect"], ["POST", "/networks/rfy-abc123/disconnect"],
    ["POST", "/configs/create"], ["GET", "/distribution/x/json"], ["POST", "/containers/create/../create?name=rfy-a"],
    ["GET", "/containers/rfy-abc123/../../images/json"], ["GET", "/containers/rfy-abc123%2f..%2fjson/json"], ["GET", "//info"],
    ["GET", "/v1.56/../info"], ["PATCH", "/info"], ["TRACE", "/info"], ["GET", "/info/"],
  ];
  for (const [m, p] of rows) test(`${m} ${p}`, async () => { await denied(m, p); });
  test("upgrade header on a normal endpoint", async () => { await denied("GET", "/info", undefined, { Connection: "Upgrade", Upgrade: "tcp" }); });
});
