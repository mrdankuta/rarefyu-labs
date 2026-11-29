// Test helpers: a fake upstream "Docker" on a unix socket and a tiny raw HTTP client for the proxy socket.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Seen { method: string; target: string; body: string; headers: Record<string, string> }

export const CFG = {
  image: "rarefyu/base-lab:dev",
  runtime: "runsc",
  resolvConf: "/opt/rfy/resolv.conf",
  user: "1001:1001",
  maxMemory: 4 * 1024 ** 3,
  maxNanoCpus: 4e9,
  maxPids: 4096,
};

const dec = new TextDecoder();
const enc = new TextEncoder();

function findHead(buf: Uint8Array): number {
  for (let i = 0; i + 3 < buf.length; i++) if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) return i + 4;
  return -1;
}
const cat = (a: Uint8Array, b: Uint8Array) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };

/** Fake Docker engine: records requests; `/exec/<id>/start` hijacks (101) and echoes; `/logs` streams chunks. */
export function fakeUpstream(dir: string, labelsFor: (kind: string, ref: string) => Record<string, string> | null = () => null) {
  const path = join(dir, "up.sock");
  const seen: Seen[] = [];
  const lookups: string[] = [];
  type S = { buf: Uint8Array; raw: boolean; need?: { head: number; len: number; method: string; target: string; headers: Record<string, string> } };
  const backlog = new WeakMap<object, Uint8Array[]>();
  const echo = (s: { write(d: Uint8Array): number }, d: Uint8Array) => {
    const q = backlog.get(s) ?? [];
    backlog.set(s, q);
    q.push(d);
    flush(s);
  };
  const flush = (s: { write(d: Uint8Array): number }) => {
    const q = backlog.get(s) ?? [];
    while (q.length) { const n = s.write(q[0]!); if (n < q[0]!.length) { q[0] = q[0]!.subarray(Math.max(n, 0)); return; } q.shift(); }
  };
  const server = Bun.listen<S>({
    unix: path,
    allowHalfOpen: true,
    socket: {
      open(s) { s.data = { buf: new Uint8Array(0), raw: false }; },
      drain(s) { flush(s); },
      end(s) { if (s.data.raw) { s.write(enc.encode("<eof-seen>")); s.shutdown(); } else s.end(); },
      data(s, d) {
        if (s.data.raw) { echo(s, new Uint8Array(d)); return; } // echo hijacked stream
        s.data.buf = cat(s.data.buf, new Uint8Array(d));
        for (;;) {
          const h = findHead(s.data.buf);
          if (h < 0) return;
          const lines = dec.decode(s.data.buf.subarray(0, h - 4)).split("\r\n");
          const [method, target] = lines[0]!.split(" ") as [string, string];
          const headers: Record<string, string> = {};
          for (const l of lines.slice(1)) { const i = l.indexOf(":"); headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); }
          const len = Number(headers["content-length"] ?? 0);
          if (s.data.buf.length < h + len) return;
          const body = dec.decode(s.data.buf.subarray(h, h + len));
          const rest = s.data.buf.subarray(h + len);
          s.data.buf = new Uint8Array(0);
          if (headers["x-rfy-proxy-lookup"]) lookups.push(target); else seen.push({ method, target, body, headers });
          const json = (code: number, o: unknown) => {
            const b = JSON.stringify(o);
            s.write(enc.encode(`HTTP/1.1 ${code} X\r\nContent-Type: application/json\r\nContent-Length: ${b.length}\r\n\r\n${b}`));
          };
          const m = target.match(/^\/(?:v[\d.]+\/)?(containers|networks|exec)\/([0-9a-f]{12,64})\/json/) ?? target.match(/^\/(?:v[\d.]+\/)?(networks)\/([0-9a-f]{12,64})(?:\?|$)/);
          const isLookup = !!headers["x-rfy-proxy-lookup"];
          const named = isLookup ? target.match(/^\/(containers|networks|volumes)\/(rfy-[\w.-]+?)(?:\/json)?$/) : null;
          if (named) {
            const labels = labelsFor(named[1]!, named[2]!);
            if (!labels) json(404, { message: "no such object" }); else json(200, { Config: { Labels: labels }, Labels: labels });
            s.data.buf = new Uint8Array(rest);
            continue;
          }
          if (/\/exec\/[0-9a-f]+\/start/.test(target) && headers["upgrade"] && !/"Detach":\s*true/.test(body)) {
            s.write(enc.encode("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n"));
            s.data.raw = true;
            if (rest.length) s.write(rest);
            return;
          }
          if (/\/logs/.test(target)) {
            s.write(enc.encode("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"));
            let n = 0;
            const t = setInterval(() => { n++; s.write(enc.encode(`5\r\nline${n % 10}\r\n`)); if (n >= 3) { s.write(enc.encode("0\r\n\r\n")); clearInterval(t); } }, 20);
          } else if (m) {
            const labels = labelsFor(m[1]!, m[2]!);
            if (!labels) json(404, { message: "no such object" });
            else if (m[1] === "exec") json(200, { ContainerID: m[2]![0]!.repeat(64) });
            else json(200, { Config: { Labels: labels }, Labels: labels });
          } else json(200, { Id: "deadbeefdeadbeefdeadbeef", seen: seen.length });
          s.data.buf = new Uint8Array(rest);
        }
      },
    },
  });
  return { path, seen, lookups, stop: () => server.stop(true) };
}

export interface Reply { status: number; body: string; raw: string }

/** One request on a fresh connection to `sock`; returns the parsed status/body. */
export async function request(sock: string, method: string, target: string, body?: unknown, extra: Record<string, string> = {}): Promise<Reply> {
  const payload = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const head = `${method} ${target} HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\n${payload || method === "POST" ? `Content-Length: ${payload.length}\r\n` : ""}${Object.entries(extra).map(([k, v]) => `${k}: ${v}\r\n`).join("")}${Object.keys(extra).some((k) => k.toLowerCase() === "connection") ? "" : "Connection: close\r\n"}\r\n${payload}`;
  let out = "";
  let done!: () => void;
  const finished = new Promise<void>((r) => (done = r));
  const s = await Bun.connect({ unix: sock, socket: { data(_s, d) { out += dec.decode(d); }, close() { done(); }, end() { done(); }, error() { done(); } } });
  s.write(enc.encode(head));
  const complete = async () => {
    for (let i = 0; i < 300; i++) {
      const he = out.indexOf("\r\n\r\n");
      if (he >= 0) {
        const len = out.match(/content-length: (\d+)/i)?.[1];
        if (len !== undefined && out.length - he - 4 >= Number(len)) return;
        if (/transfer-encoding: chunked/i.test(out) && out.endsWith("0\r\n\r\n")) return;
      }
      await Bun.sleep(10);
    }
  };
  await Promise.race([finished, complete()]);
  s.end();
  const status = Number(out.match(/^HTTP\/1\.1 (\d+)/)?.[1] ?? 0);
  return { status, body: out.split("\r\n\r\n").slice(1).join("\r\n\r\n"), raw: out };
}

export function tmpDir() {
  const d = mkdtempSync(join(tmpdir(), "rfyp-"));
  return { dir: d, rm: () => rmSync(d, { recursive: true, force: true }) };
}

/** A create body exactly as the docker CLI sends it for DockerDriver.create(). */
export function goodCreate(id = "abc123", over: Record<string, unknown> = {}, host: Record<string, unknown> = {}) {
  return {
    Hostname: "playground", Domainname: "", User: "1001:1001",
    AttachStdin: false, AttachStdout: false, AttachStderr: false, Tty: false, OpenStdin: false, StdinOnce: false,
    Env: ["TERM=xterm-256color", "PS1=\\u@playground:\\w$ "], Cmd: ["sleep", "infinity"], Image: CFG.image,
    Volumes: {}, WorkingDir: "", Entrypoint: null, Labels: { "rfy.workspace": id },
    HostConfig: {
      Binds: [`rfy-${id}-home:/home/student`, `${CFG.resolvConf}:/etc/resolv.conf:ro`],
      ContainerIDFile: "", LogConfig: { Type: "", Config: {} }, NetworkMode: `rfy-${id}`, PortBindings: {},
      RestartPolicy: { Name: "no", MaximumRetryCount: 0 }, AutoRemove: false, VolumeDriver: "", VolumesFrom: null,
      ConsoleSize: [0, 0], CapAdd: null, CapDrop: ["ALL"], CgroupnsMode: "", Dns: null, DnsOptions: [], DnsSearch: [],
      ExtraHosts: null, GroupAdd: null, IpcMode: "", Cgroup: "", Links: null, OomScoreAdj: 0, PidMode: "", Privileged: false,
      PublishAllPorts: false, ReadonlyRootfs: true, SecurityOpt: ["no-new-privileges"], Tmpfs: { "/tmp": "exec,size=512m" },
      UTSMode: "", UsernsMode: "", ShmSize: 0, Isolation: "", CpuShares: 0, Memory: 2 * 1024 ** 3, NanoCpus: 1e9, CgroupParent: "",
      BlkioWeight: 0, BlkioWeightDevice: [], BlkioDeviceReadBps: [], BlkioDeviceWriteBps: [], BlkioDeviceReadIOps: [], BlkioDeviceWriteIOps: [],
      CpuPeriod: 0, CpuQuota: 0, CpuRealtimePeriod: 0, CpuRealtimeRuntime: 0, CpusetCpus: "", CpusetMems: "", Devices: [],
      DeviceCgroupRules: null, DeviceRequests: null, MemoryReservation: 0, MemorySwap: 0, MemorySwappiness: -1, OomKillDisable: false,
      PidsLimit: 512, Ulimits: null, CpuCount: 0, CpuPercent: 0, IOMaximumIOps: 0, IOMaximumBandwidth: 0, MaskedPaths: null, ReadonlyPaths: null,
      Runtime: CFG.runtime, ...host,
    },
    NetworkingConfig: { EndpointsConfig: {} },
    ...over,
  };
}
