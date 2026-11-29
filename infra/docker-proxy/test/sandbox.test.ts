// #65 grading-sandbox allow-list: what sandbox.ts sends passes; every deviation is refused (pure policy, no engine).
import { describe, expect, test } from "bun:test";
import { decide, mayUpgrade, needsBody, type Ownership, type Owner } from "../src/policy";
import { CFG } from "./helpers";

const ID = "0123456789abcdef";
const VOL = `rfy-grade-${ID}`;
const HEXC = "b".repeat(64);
// Fake engine knowledge: sandbox-labelled containers/volumes, plus one workspace-labelled and one unlabelled object.
const sandboxOwned = new Set([`${VOL}-run`, `${VOL}-load`, HEXC, VOL]);
const own: Ownership = {
  container: async (ref): Promise<Owner> => (ref === "workspace-owned" ? "ours" : "foreign"),
  network: async () => "foreign",
  volume: async () => "foreign",
  exec: async () => false,
  sandboxContainer: async (ref): Promise<Owner> => (sandboxOwned.has(ref) ? "ours" : ref === `rfy-grade-${"9".repeat(16)}-run` ? "missing" : "foreign"),
  sandboxVolume: async (n): Promise<Owner> => (sandboxOwned.has(n) ? "ours" : "foreign"),
};
const q = (s = "") => new URLSearchParams(s);
const call = (method: string, path: string, query = "", body?: unknown) => decide(CFG, own, { method, path, query: q(query), body });

const clone = <T>(o: T): T => JSON.parse(JSON.stringify(o));
const hostBase = (mount: string, extra: Record<string, unknown> = {}) => ({
  Binds: [mount], NetworkMode: "none", Runtime: CFG.runtime, CapDrop: ["ALL"], SecurityOpt: ["no-new-privileges"], ReadonlyRootfs: true,
  Memory: 536870912, MemorySwap: 536870912, NanoCpus: 1e9, PidsLimit: 128, LogConfig: { Type: "none", Config: {} }, ...extra,
});
const runnerBody = () => ({
  Image: CFG.image, User: CFG.user, Hostname: "sandbox", WorkingDir: "/sandbox/files", StopTimeout: 1, AttachStdout: true, AttachStderr: true,
  Cmd: ["bash", "/sandbox/check/check"], Labels: { "rfy.sandbox": ID },
  Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/tmp", "PORT=3000", "LANG=C.UTF-8"],
  HostConfig: hostBase(`${VOL}:/sandbox:ro`, { Tmpfs: { "/tmp": "rw,exec,nosuid,nodev,size=64m" }, Ulimits: [{ Name: "nofile", Hard: 1024, Soft: 1024 }, { Name: "core", Hard: 0, Soft: 0 }] }),
});
const loaderBody = () => ({
  Image: CFG.image, User: "0:0", OpenStdin: true, StdinOnce: true, AttachStdin: true, AttachStdout: true, AttachStderr: true,
  Cmd: ["sh", "-c", "mkdir -p /sandbox/files /sandbox/check && exec lab-transfer /sandbox put ."], Labels: { "rfy.sandbox": ID },
  HostConfig: hostBase(`${VOL}:/sandbox`, { Tmpfs: { "/tmp": "rw,nosuid,nodev,size=16m" }, Ulimits: [] }),
});

describe("sandbox: the shapes sandbox.ts sends are allowed", () => {
  test("volume create, runner create, loader create", async () => {
    expect((await call("POST", "/volumes/create", "", { Name: VOL, Labels: { "rfy.sandbox": ID }, Driver: "" })).ok).toBe(true);
    expect(await call("POST", "/containers/create", `name=${VOL}-run`, runnerBody())).toEqual({ ok: true });
    expect(await call("POST", "/containers/create", `name=${VOL}-load`, loaderBody())).toEqual({ ok: true });
  });
  test("start / wait / kill / inspect / rm / attach (upgrade) / volume rm+inspect / label-filtered lists", async () => {
    for (const ref of [`${VOL}-run`, HEXC]) {
      for (const [m, a, qs] of [["POST", "start", ""], ["POST", "wait", "condition=next-exit"], ["POST", "kill", ""], ["GET", "json", ""]] as const) {
        expect((await call(m, `/containers/${ref}/${a}`, qs)).ok).toBe(true);
      }
      expect((await call("DELETE", `/containers/${ref}`, "force=1&v=1")).ok).toBe(true);
    }
    expect(await call("POST", `/containers/${HEXC}/attach`, "stream=1&stdin=1&stdout=1&stderr=1")).toEqual({ ok: true, upgrade: true });
    expect((await call("DELETE", `/volumes/${VOL}`, "force=1")).ok).toBe(true);
    expect((await call("GET", `/volumes/${VOL}`)).ok).toBe(true);
    expect((await call("GET", "/containers/json", `all=1&filters=${encodeURIComponent('{"label":{"rfy.sandbox":true}}')}`)).ok).toBe(true);
    expect((await call("GET", "/volumes", `filters=${encodeURIComponent('{"label":["rfy.sandbox"]}')}`)).ok).toBe(true);
  });
  test("hijack and body inspection are wired for the new endpoints", () => {
    expect(mayUpgrade("POST", `/containers/${HEXC}/attach`)).toBe(true);
    expect(mayUpgrade("GET", `/containers/${HEXC}/attach`)).toBe(false);
    expect(needsBody("POST", "/volumes/create")).toBe(true);
  });
});

const denyCreate = async (name: string, body: unknown) => expect((await call("POST", "/containers/create", `name=${name}`, body)).ok).toBe(false);
type Mut = [string, (b: any) => void];

describe("sandbox runner: every deviation is refused", () => {
  const muts: Mut[] = [
    ["writable volume mount", (b) => { b.HostConfig.Binds = [`${VOL}:/sandbox`]; }],
    ["extra bind", (b) => { b.HostConfig.Binds.push("/:/host"); }],
    ["docker socket", (b) => { b.HostConfig.Binds.push("/var/run/docker.sock:/var/run/docker.sock"); }],
    ["another grade's volume", (b) => { b.HostConfig.Binds = [`rfy-grade-${"1".repeat(16)}:/sandbox:ro`]; }],
    ["workspace home volume", (b) => { b.HostConfig.Binds = ["rfy-x-home:/sandbox:ro"]; }],
    ["Mounts", (b) => { b.HostConfig.Mounts = [{ Type: "bind", Source: "/", Target: "/h" }]; }],
    ["VolumesFrom", (b) => { b.HostConfig.VolumesFrom = ["x"]; }],
    ["host network", (b) => { b.HostConfig.NetworkMode = "host"; }],
    ["bridge network", (b) => { b.HostConfig.NetworkMode = "bridge"; }],
    ["container network", (b) => { b.HostConfig.NetworkMode = "container:abc"; }],
    ["root user", (b) => { b.User = "0:0"; }],
    ["no user", (b) => { b.User = ""; }],
    ["privileged", (b) => { b.HostConfig.Privileged = true; }],
    ["cap add", (b) => { b.HostConfig.CapAdd = ["SYS_ADMIN"]; }],
    ["cap drop missing", (b) => { b.HostConfig.CapDrop = []; }],
    ["seccomp unconfined", (b) => { b.HostConfig.SecurityOpt = ["seccomp=unconfined"]; }],
    ["extra security opt", (b) => { b.HostConfig.SecurityOpt.push("apparmor=unconfined"); }],
    ["pid host", (b) => { b.HostConfig.PidMode = "host"; }],
    ["ipc host", (b) => { b.HostConfig.IpcMode = "host"; }],
    ["userns host", (b) => { b.HostConfig.UsernsMode = "host"; }],
    ["device", (b) => { b.HostConfig.Devices = [{ PathOnHost: "/dev/sda", PathInContainer: "/dev/sda", CgroupPermissions: "rwm" }]; }],
    ["port binding", (b) => { b.HostConfig.PortBindings = { "80/tcp": [{ HostPort: "80" }] }; }],
    ["sysctls", (b) => { b.HostConfig.Sysctls = { "net.ipv4.ip_forward": "1" }; }],
    ["wrong runtime", (b) => { b.HostConfig.Runtime = "runc-evil"; }],
    ["writable rootfs", (b) => { b.HostConfig.ReadonlyRootfs = false; }],
    ["wrong image", (b) => { b.Image = "alpine:latest"; }],
    ["json-file logs", (b) => { b.HostConfig.LogConfig = { Type: "json-file", Config: {} }; }],
    ["no memory limit", (b) => { delete b.HostConfig.Memory; }],
    ["huge memory", (b) => { b.HostConfig.Memory = 1e12; b.HostConfig.MemorySwap = 1e12; }],
    ["swap differs", (b) => { b.HostConfig.MemorySwap = -1; }],
    ["no cpu limit", (b) => { delete b.HostConfig.NanoCpus; }],
    ["no pids limit", (b) => { delete b.HostConfig.PidsLimit; }],
    ["huge pids", (b) => { b.HostConfig.PidsLimit = 1e6; }],
    ["tmpfs elsewhere", (b) => { b.HostConfig.Tmpfs = { "/etc": "rw,exec,nosuid,nodev,size=64m" }; }],
    ["tmpfs suid", (b) => { b.HostConfig.Tmpfs = { "/tmp": "rw,exec,suid,size=64m" }; }],
    ["other command", (b) => { b.Cmd = ["sh", "-c", "id"]; }],
    ["entrypoint", (b) => { b.Entrypoint = ["sh"]; }],
    ["extra env", (b) => { b.Env.push("SECRET=1"); }],
    ["extra label", (b) => { b.Labels.extra = "1"; }],
    ["label id mismatch", (b) => { b.Labels["rfy.sandbox"] = "f".repeat(16); }],
    ["workspace label", (b) => { b.Labels = { "rfy.workspace": ID }; }],
    ["bad ulimit", (b) => { b.HostConfig.Ulimits = [{ Name: "nproc", Hard: 1, Soft: 1 }]; }],
    ["unmasked /proc", (b) => { b.HostConfig.MaskedPaths = []; }],
    ["host cgroup ns", (b) => { b.HostConfig.CgroupnsMode = "host"; }],
    ["cgroup parent", (b) => { b.HostConfig.CgroupParent = "/"; }],
    ["extra hosts", (b) => { b.HostConfig.ExtraHosts = ["a:1.1.1.1"]; }],
    ["tty", (b) => { b.Tty = true; }],
    ["exposed ports", (b) => { b.ExposedPorts = { "80/tcp": {} }; }],
    ["restart policy", (b) => { b.HostConfig.RestartPolicy = { Name: "always" }; }],
    ["wrong hostname", (b) => { b.Hostname = "evil"; }],
    ["wrong workdir", (b) => { b.WorkingDir = "/"; }],
  ];
  for (const [name, mut] of muts) test(name, async () => { const b = clone(runnerBody()); mut(b); await denyCreate(`${VOL}-run`, b); });
  test("bad names: non-hex id, uppercase, wrong suffix, workspace-style", async () => {
    for (const n of ["rfy-grade-zz-run", "rfy-grade-0123456789ABCDEF-run", `${VOL}-exec`, `${VOL}`, "rfy-grade--run", `rfy-grade-${ID}-run-x`]) await denyCreate(n, runnerBody());
  });
});

describe("sandbox loader: root is allowed only for the exact loader shape", () => {
  const muts: Mut[] = [
    ["read-only grade volume (the loader must write)", (b) => { b.HostConfig.Binds = [`${VOL}:/sandbox:ro`]; }],
    ["extra mount", (b) => { b.HostConfig.Binds.push("/etc:/mnt"); }],
    ["host root mount", (b) => { b.HostConfig.Binds = ["/:/sandbox"]; }],
    ["network bridge", (b) => { b.HostConfig.NetworkMode = "bridge"; }],
    ["cap add", (b) => { b.HostConfig.CapAdd = ["DAC_OVERRIDE"]; }],
    ["caps kept", (b) => { b.HostConfig.CapDrop = []; }],
    ["privileged", (b) => { b.HostConfig.Privileged = true; }],
    ["other command", (b) => { b.Cmd = ["sh", "-c", "cat /etc/shadow"]; }],
    ["command with student arg", (b) => { b.Cmd[2] += " ; id"; }],
    ["wrong image", (b) => { b.Image = "ubuntu"; }],
    ["rootfs writable", (b) => { b.HostConfig.ReadonlyRootfs = false; }],
    ["pid host", (b) => { b.HostConfig.PidMode = "host"; }],
    ["no limits", (b) => { delete b.HostConfig.Memory; }],
    ["other user", (b) => { b.User = "1000:1000"; }],
    ["env", (b) => { b.Env = ["X=1"]; }],
    ["workdir", (b) => { b.WorkingDir = "/"; }],
    ["ulimits", (b) => { b.HostConfig.Ulimits = [{ Name: "nofile", Hard: 1, Soft: 1 }]; }],
    ["runner tmpfs options (exec)", (b) => { b.HostConfig.Tmpfs = { "/tmp": "rw,exec,nosuid,nodev,size=64m" }; }],
  ];
  for (const [name, mut] of muts) test(name, async () => { const b = clone(loaderBody()); mut(b); await denyCreate(`${VOL}-load`, b); });
  test("the loader body is refused under the runner name and vice versa", async () => {
    await denyCreate(`${VOL}-run`, loaderBody());
    await denyCreate(`${VOL}-load`, runnerBody());
  });
  test("root user never passes on a workspace-style create", async () => {
    const b = runnerBody() as any; b.User = "0:0";
    expect((await call("POST", "/containers/create", "name=rfy-abc123", b)).ok).toBe(false);
  });
});

describe("sandbox volumes, lifecycle verbs and lists", () => {
  test("volume create deviations", async () => {
    for (const b of [
      { Name: "rfy-grade-zz", Labels: { "rfy.sandbox": ID } }, { Name: VOL }, { Name: VOL, Labels: { "rfy.sandbox": "f".repeat(16) } },
      { Name: VOL, Labels: { "rfy.sandbox": ID, x: "1" } }, { Name: VOL, Labels: { "rfy.workspace": ID } },
      { Name: VOL, Labels: { "rfy.sandbox": ID }, DriverOpts: { type: "none", o: "bind", device: "/" } }, { Name: VOL, Labels: { "rfy.sandbox": ID }, Driver: "nfs" },
      { Name: `${VOL}-home`, Labels: { "rfy.sandbox": ID } },
    ]) expect((await call("POST", "/volumes/create", "", b)).ok).toBe(false);
  });
  test("verbs on objects without the sandbox label are refused (no exec, logs, stop, no foreign kill/rm)", async () => {
    const foreign = "rfy-grade-" + "7".repeat(16) + "-run";
    for (const [m, p, qs] of [["POST", `/containers/${foreign}/kill`, ""], ["POST", `/containers/${"c".repeat(64)}/kill`, ""], ["POST", `/containers/${"c".repeat(64)}/attach`, "stream=1"]] as const) {
      expect((await call(m, p, qs)).ok).toBe(false);
    }
    expect((await call("POST", `/containers/${HEXC}/exec`, "", { Cmd: ["id"] })).ok).toBe(false);
    expect((await call("GET", `/containers/${HEXC}/logs`, "stdout=1")).ok).toBe(false);
    expect((await call("POST", `/containers/${HEXC}/stop`)).ok).toBe(false);
    expect((await call("POST", `/containers/${HEXC}/restart`)).ok).toBe(false);
    expect((await call("DELETE", `/volumes/rfy-grade-${"7".repeat(16)}`, "force=1")).ok).toBe(false);
    expect((await call("DELETE", `/containers/${HEXC}`, "link=1")).ok).toBe(false);
    expect((await call("POST", `/containers/${HEXC}/kill`, "bogus=1")).ok).toBe(false);
  });
  test("lists must filter on a known label; a sandbox filter does not widen the workspace rules", async () => {
    const f = (o: unknown) => `filters=${encodeURIComponent(JSON.stringify(o))}`;
    expect((await call("GET", "/containers/json", "all=1")).ok).toBe(false);
    expect((await call("GET", "/volumes", "")).ok).toBe(false);
    expect((await call("GET", "/containers/json", f({ label: ["other"] }))).ok).toBe(false);
    expect((await call("GET", "/containers/json", `${f({ label: ["rfy.sandbox"] })}&size=1`)).ok).toBe(false);
    expect((await call("GET", `/volumes/${"rfy-other"}`)).ok).toBe(false);
  });
});
