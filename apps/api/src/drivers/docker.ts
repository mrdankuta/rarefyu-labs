import { walkArgs, parseWalk } from "./walk";
import { frameFiles, parseTransferResult, type ImportInput, type TransferResult } from "../transfer";
import { assertHomeRel, assertNewDirPath, resolveInside } from "./paths";
import { agentServerConfigJson } from "../agent-policy";
import { parseSkillFrontmatter, type PaletteCommand } from "../agent-skills";
import { DockerSandbox } from "./sandbox";
import { computeStats } from "./docker-stats";
import { RING_MAX, RingBuffer } from "./ring-buffer";
import type { ContainerStats, CreateOpts, DestroyOpts, DriverCapabilities, ExecDriver, Isolation, SandboxInput, SandboxResult, TerminalHandle, WorkspaceAddress } from "./types";

const HOME = "/home/student";
const WORKSPACE = `${HOME}/workspace`;
const STARTER = `${HOME}/.starter`;
const LABEL = "rfy.workspace";
/** Label values we would ever have written; `<no value>`, empty or odd values are never workspace ids. */
const SAFE_WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Fixed in-container port of the agent server (spec #50). Never published; reached over the per-workspace network. */
export const AGENT_PORT = 4096;
const AGENT_PID = "/tmp/agent-server.pid";
/** Live = pidfile names a process that exists and is not a zombie (PID 1 is `sleep`, which never reaps). */
const AGENT_ALIVE = `p=$(cat ${AGENT_PID} 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null && ! grep -q '^State:[[:space:]]*[ZX]' "/proc/$p/status" 2>/dev/null`;

export interface DockerDriverOptions {
  /** "docker-gvisor" requires the runsc runtime; "docker" is hardened runc (dev only). */
  backend?: "docker-gvisor" | "docker";
  image?: string;
  runtime?: string; // default "runsc" for docker-gvisor
  cpus?: string;
  memory?: string;
  pids?: number;
  /** Docker CLI binary. */
  bin?: string;
  /** TTL in ms for cached container running-state entries (default 30_000). */
  cacheTtlMs?: number;
}

interface Out { stdout: string; stderr: string; exitCode: number }

/** One attached tmux client per terminal: bun pty running `docker exec -it ... tmux attach`. */
class Attach {
  proc: ReturnType<typeof Bun.spawn>;
  ring = new RingBuffer(RING_MAX);
  subs = new Set<(d: string) => void>();
  decoder = new TextDecoder();
  exited = false;
  constructor(argv: string[], onExit?: () => void) {
    this.proc = Bun.spawn(argv, {
      env: { ...process.env, TERM: "xterm-256color" },
      terminal: {
        cols: 80,
        rows: 24,
        data: (_t: unknown, d: Uint8Array) => this.emit(this.decoder.decode(d, { stream: true })),
      },
    });
    void this.proc.exited.then(() => {
      this.exited = true;
      onExit?.();
    });
  }
  private emit(text: string) {
    this.ring.push(text);
    for (const cb of this.subs) cb(text);
  }
  write(data: string) {
    try { this.proc.terminal?.write(data); } catch { /* gone */ }
  }
  resize(cols: number, rows: number) {
    try { this.proc.terminal?.resize(cols, rows); } catch { /* gone */ }
  }
  kill() {
    try { this.proc.kill(); } catch { /* gone */ }
  }
}

/**
 * Linux interface name of a workspace's bridge. infra/egress-lockdown.sh matches `rfyws+`, so ONLY workspace
 * traffic is firewalled; compose networks, docker0 and the host's own interfaces never match (spec #61).
 * "rfyws" + 10 hex chars = 15 chars, the ifname maximum.
 */
export const BRIDGE_PREFIX = "rfyws";
export function bridgeName(sessionId: string): string {
  return BRIDGE_PREFIX + new Bun.CryptoHasher("sha256").update(sessionId).digest("hex").slice(0, 10);
}

const SAFE_SEAT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
export function seatVolumeName(seatId: string): string {
  if (!SAFE_SEAT_ID.test(seatId)) throw new Error(`invalid seatId: ${seatId}`);
  return `rfy-seat-${seatId}-home`;
}

/**
 * Docker execution driver (spec #30): one hardened container per workspace,
 * its own network and home volume, tmux-persistent terminals. Talks to Docker
 * via the CLI; nothing above this module knows about containers.
 */
export class DockerDriver implements ExecDriver {
  readonly backend: "docker-gvisor" | "docker";
  private image: string;
  private runtime: string;
  private cpus: string;
  private memory: string;
  private pids: number;
  private bin: string;
  /** Host path of a resolv.conf bind-mounted read-only into workspaces (see WORKSPACE_RESOLV_CONF in docs). */
  private resolvConf: string | undefined;
  private attaches = new Map<string, Attach>(); // `${sessionId}/${termId}`
  private runtimeChecked: Promise<void> | null = null;
  private cacheTtlMs: number;
  private runningCache = new Map<string, number>(); // sessionId -> expiry timestamp
  private ipCache = new Map<string, string>(); // sessionId -> container IP

  constructor(opts: DockerDriverOptions = {}) {
    this.backend = opts.backend ?? "docker-gvisor";
    this.image = opts.image ?? process.env.LAB_IMAGE ?? "rarefyu/base-lab:dev";
    this.runtime = opts.runtime ?? process.env.DOCKER_RUNTIME ?? "runsc";
    this.cpus = opts.cpus ?? process.env.WORKSPACE_CPUS ?? "1";
    this.memory = opts.memory ?? process.env.WORKSPACE_MEMORY ?? "2g";
    this.pids = opts.pids ?? Number(process.env.WORKSPACE_PIDS ?? 512);
    this.bin = opts.bin ?? "docker";
    this.resolvConf = process.env.WORKSPACE_RESOLV_CONF || undefined;
    this.cacheTtlMs = opts.cacheTtlMs ?? 30_000;
  }

  capabilities(): DriverCapabilities {
    const isolation: Isolation = this.backend === "docker-gvisor" ? "gvisor" : "container";
    return { isolation, hibernate: true };
  }

  workspaceDir(_sessionId: string): string {
    return WORKSPACE;
  }

  // --- docker CLI helpers ---
  private async docker(args: string[], opts?: { stdin?: Blob | string; timeoutMs?: number }): Promise<Out> {
    const proc = Bun.spawn([this.bin, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: opts?.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
    });
    const timer = opts?.timeoutMs
      ? setTimeout(() => { try { proc.kill(); } catch { /* done */ } }, opts.timeoutMs)
      : null;
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    if (timer) clearTimeout(timer);
    return { stdout, stderr, exitCode };
  }

  private async dockerBytes(args: string[]): Promise<{ bytes: Uint8Array; stderr: string; exitCode: number }> {
    const proc = Bun.spawn([this.bin, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [buf, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).arrayBuffer(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    return { bytes: new Uint8Array(buf), stderr, exitCode };
  }

  private cname(id: string) { return `rfy-${id}`; }
  private nname(id: string) { return `rfy-${id}`; }
  private vname(id: string) { return `rfy-${id}-home`; }

  /** Refuse weak isolation: gvisor backend needs the runsc runtime registered. */
  private async assertRuntime() {
    if (this.backend !== "docker-gvisor") return;
    this.runtimeChecked ??= (async () => {
      const r = await this.docker(["info", "--format", "{{json .Runtimes}}"]);
      if (r.exitCode !== 0 || !r.stdout.includes(`"${this.runtime}"`)) {
        this.runtimeChecked = null;
        throw new Error(
          `gVisor runtime "${this.runtime}" is not registered with Docker; refusing to create a workspace with weaker isolation`,
        );
      }
    })();
    await this.runtimeChecked;
  }

  private isCachedRunning(id: string): boolean {
    const exp = this.runningCache.get(id);
    if (exp === undefined) return false;
    if (Date.now() < exp) return true;
    this.runningCache.delete(id);
    return false;
  }

  private markRunning(id: string): void {
    if (this.cacheTtlMs > 0) this.runningCache.set(id, Date.now() + this.cacheTtlMs);
  }

  private invalidate(id: string): void {
    this.runningCache.delete(id);
    this.ipCache.delete(id);
  }

  private async state(id: string): Promise<"running" | "stopped" | "missing"> {
    if (this.isCachedRunning(id)) return "running";
    const r = await this.docker(["container", "inspect", "--format", "{{.State.Running}}", this.cname(id)]);
    if (r.exitCode !== 0) return "missing";
    if (r.stdout.trim() === "true") {
      this.markRunning(id);
      return "running";
    }
    return "stopped";
  }

  /** Exec a command (argv, no shell) inside the workspace container. */
  private async exec(id: string, argv: string[], opts?: { stdin?: Blob | string; timeoutMs?: number; cwd?: string }) {
    const r = await this.docker(["exec", ...(opts?.stdin !== undefined ? ["-i"] : []), "-w", opts?.cwd ?? WORKSPACE, this.cname(id), ...argv], opts);
    if (r.exitCode !== 0 && /is not running|no such container/i.test(r.stderr)) this.invalidate(id);
    return r;
  }

  private async ensureRunning(id: string) {
    const st = await this.state(id);
    if (st === "running") return;
    if (st === "stopped") {
      const r = await this.docker(["start", this.cname(id)]);
      if (r.exitCode !== 0) throw new Error(`cannot start workspace: ${r.stderr.trim()}`);
      this.ipCache.delete(id);
      this.markRunning(id);
      return;
    }
    // Resume-only: a missing container is never recreated here. Creation goes through create(), called
    // solely by the authenticated creation route.
    throw new Error(`no such workspace: ${id}`);
  }

  async previewPort(_sessionId: string): Promise<number> {
    return 3000; // every workspace has its own network namespace
  }

  async create(sessionId: string, opts: CreateOpts = {}) {
    const st = await this.state(sessionId);
    if (st === "running") return { workspaceDir: WORKSPACE };
    if (st === "stopped") { await this.ensureRunning(sessionId); return { workspaceDir: WORKSPACE }; }
    await this.assertRuntime();
    const labels = ["--label", `${LABEL}=${sessionId}`];
    const volName = opts.seatId ? seatVolumeName(opts.seatId) : this.vname(sessionId);
    const volLabel = opts.seatId ? `seat-${opts.seatId}` : sessionId;
    const net = await this.docker(["network", "create", ...labels, "-o", `com.docker.network.bridge.name=${bridgeName(sessionId)}`, this.nname(sessionId)]);
    if (net.exitCode !== 0 && !net.stderr.includes("already exists")) throw new Error(`network: ${net.stderr.trim()}`);
    const vol = await this.docker(["volume", "create", "--label", `${LABEL}=${volLabel}`, volName]);
    if (vol.exitCode !== 0) throw new Error(`volume: ${vol.stderr.trim()}`);
    const run = await this.docker([
      "run", "-d", "--name", this.cname(sessionId), "--hostname", "playground", ...labels,
      "--network", this.nname(sessionId),
      ...(this.backend === "docker-gvisor" ? ["--runtime", this.runtime] : []),
      "--user", "1001:1001",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--pids-limit", String(this.pids), "--memory", this.memory, "--cpus", this.cpus,
      "--read-only", "--tmpfs", "/tmp:exec,size=512m",
      "-v", `${volName}:${HOME}`,
      // gVisor cannot reach Docker's embedded resolver (127.0.0.11) on a user-defined network, so names never
      // resolve and the model/npm are unreachable. A fixed public-resolver file fixes that (IPs are used internally).
      ...(this.resolvConf ? ["-v", `${this.resolvConf}:/etc/resolv.conf:ro`] : []),
      "-e", "TERM=xterm-256color", "-e", `PS1=\\u@playground:\\w$ `,
      this.image, "sleep", "infinity",
    ]);
    if (run.exitCode !== 0) {
      await this.destroy(sessionId);
      throw new Error(`cannot start workspace: ${run.stderr.trim()}`);
    }
    for (const f of opts.seedFiles ?? []) {
      assertHomeRel(f.path);
      const w = await this.exec(sessionId, ["sh", "-c",
        `[ -e "$1" ] || { mkdir -p "$(dirname "$1")" && cat > "$1"; }`, "sh", `${WORKSPACE}/${f.path}`,
      ], { stdin: f.content, cwd: HOME });
      if (w.exitCode !== 0) {
        await this.destroy(sessionId);
        throw new Error(`cannot seed ${f.path}: ${w.stderr.trim()}`);
      }
    }
    // Seed workspace + starter snapshot (diff/reset baseline) before any learner edit.
    const seed = await this.exec(sessionId, ["sh", "-c",
      `mkdir -p ${WORKSPACE} && cd ${WORKSPACE} && { [ -f README.md ] || echo "# playground workspace" > README.md; } &&
       if [ ! -f ${STARTER}/.starter-ok ]; then rm -rf ${STARTER} && cp -a ${WORKSPACE} ${STARTER} && touch ${STARTER}/.starter-ok; fi`,
    ], { cwd: HOME });
    if (seed.exitCode !== 0) {
      await this.destroy(sessionId);
      throw new Error(`cannot seed workspace: ${seed.stderr.trim()}`);
    }
    this.markRunning(sessionId);
    return { workspaceDir: WORKSPACE };
  }

  // --- terminals: tmux session per termId, attached through a host-side pty ---
  private tmuxName(termId: string) { return `t-${termId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40)}`; }

  async openTerminal(sessionId: string, termId: string): Promise<TerminalHandle> {
    const key = `${sessionId}/${termId}`;
    let a = this.attaches.get(key);
    if (!a || a.exited || a.proc.exitCode !== null) {
      if (a) this.attaches.delete(key);
      await this.ensureRunning(sessionId);
      const attach = new Attach([
        this.bin, "exec", "-it", "-w", WORKSPACE, this.cname(sessionId),
        "tmux", "new-session", "-A", "-s", this.tmuxName(termId), ";", "set-option", "status", "off", ";", "set-option", "-s", "escape-time", "0",
      ], () => {
        if (this.attaches.get(key) === attach) this.attaches.delete(key);
      });
      this.attaches.set(key, attach);
      a = attach;
    }
    const s = a;
    return {
      termId,
      write: (d) => s.write(d),
      resize: (c, r) => s.resize(c, r),
      onData: (cb) => {
        s.subs.add(cb);
        const replay = s.ring.read();
        if (replay) cb(replay);
        return () => { s.subs.delete(cb); };
      },
      scrollback: () => s.ring.read(),
      kill: () => { void this.closeTerminal(sessionId, termId); },
    };
  }

  async closeTerminal(sessionId: string, termId: string): Promise<void> {
    const key = `${sessionId}/${termId}`;
    this.attaches.get(key)?.kill();
    this.attaches.delete(key);
    if ((await this.state(sessionId)) === "running") {
      await this.exec(sessionId, ["tmux", "kill-session", "-t", this.tmuxName(termId)]);
    }
  }

  private dropAttaches(sessionId: string) {
    for (const [key, a] of this.attaches) {
      if (key.startsWith(`${sessionId}/`)) { a.kill(); this.attaches.delete(key); }
    }
  }

  async run(sessionId: string, cmd: string, opts?: { timeoutMs?: number; stdin?: string }) {
    await this.ensureRunning(sessionId);
    const secs = Math.max(1, Math.ceil((opts?.timeoutMs ?? 30_000) / 1000));
    const r = await this.exec(sessionId, ["timeout", "-k", "1", String(secs), "bash", "-c", cmd], {
      timeoutMs: (opts?.timeoutMs ?? 30_000) + 5000,
      stdin: opts?.stdin,
    });
    return r;
  }

  /** Grading sandbox: same runtime class as workspaces (runsc for docker-gvisor, runc for the dev "docker" backend). */
  async runSandboxed(input: SandboxInput): Promise<SandboxResult> {
    const gvisor = this.backend === "docker-gvisor";
    const sandbox = new DockerSandbox({
      bin: this.bin,
      image: process.env.GRADING_IMAGE ?? this.image,
      runtime: gvisor ? this.runtime : undefined,
      requireRuntime: gvisor ? this.runtime : undefined,
    });
    return sandbox.run(input);
  }

  async reapSandboxes(minAgeMs: number) {
    return new DockerSandbox({ bin: this.bin, image: this.image }).reap(minAgeMs).catch(() => ({ containers: 0, volumes: 0 }));
  }

  async archiveZip(sessionId: string, sub = "", opts?: { heavy?: boolean }): Promise<ReadableStream<Uint8Array>> {
    await this.ensureRunning(sessionId);
    const proc = Bun.spawn(
      [this.bin, "exec", this.cname(sessionId), "lab-transfer", WORKSPACE, "zip-out", sub || ".", ...(opts?.heavy ? ["--heavy"] : [])],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
    );
    return proc.stdout as unknown as ReadableStream<Uint8Array>;
  }

  async readBytes(sessionId: string, path: string): Promise<ReadableStream<Uint8Array>> {
    await this.ensureRunning(sessionId);
    const proc = Bun.spawn([this.bin, "exec", this.cname(sessionId), "lab-transfer", WORKSPACE, "cat", path], {
      stdout: "pipe", stderr: "ignore", stdin: "ignore",
    });
    return proc.stdout as unknown as ReadableStream<Uint8Array>;
  }

  async importUpload(sessionId: string, dest: string, input: ImportInput): Promise<TransferResult> {
    await this.ensureRunning(sessionId);
    const body = input.kind === "zip" ? input.data : frameFiles(input.files);
    const r = await this.exec(sessionId, ["lab-transfer", WORKSPACE, input.kind === "zip" ? "unzip" : "put", dest || "."], {
      stdin: new Blob([body as BlobPart]),
      timeoutMs: 120_000,
    });
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "upload failed");
    return parseTransferResult(r.stdout);
  }

  async snapshotTar(sessionId: string): Promise<ReadableStream<Uint8Array>> {
    await this.ensureRunning(sessionId);
    const proc = Bun.spawn(
      [this.bin, "exec", this.cname(sessionId), "tar", "-czf", "-", "-C", WORKSPACE, "."],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
    );
    return proc.stdout as unknown as ReadableStream<Uint8Array>;
  }

  // --- agent server (spec #50) ---
  async startAgentServer(sessionId: string, password: string): Promise<WorkspaceAddress> {
    await this.ensureRunning(sessionId);
    // The password goes in on stdin, never argv/`docker exec -e` (visible in host `ps`).
    // Listens on the container's private per-workspace network only; the port is not published.
    // (Loopback would be unreachable from the API on the host; other workspaces cannot reach this network.)
    const r = await this.exec(sessionId, ["sh", "-c",
      `if ${AGENT_ALIVE}; then exit 0; fi
       IFS= read -r OPENCODE_SERVER_PASSWORD; export OPENCODE_SERVER_PASSWORD
       OPENCODE_CONFIG_CONTENT='${agentServerConfigJson()}'; export OPENCODE_CONFIG_CONTENT
       setsid nohup opencode serve --hostname 0.0.0.0 --port ${AGENT_PORT} >/tmp/agent-server.log 2>&1 </dev/null &
       echo $! > ${AGENT_PID}`,
    ], { stdin: `${password}\n`, timeoutMs: 20_000 });
    if (r.exitCode !== 0) throw new Error(`cannot start agent server: ${r.stderr.trim() || "exec failed"}`);
    return this.address(sessionId, AGENT_PORT);
  }

  async agentServerAddress(sessionId: string): Promise<WorkspaceAddress | null> {
    if ((await this.state(sessionId)) !== "running") return null;
    const r = await this.exec(sessionId, ["sh", "-c", AGENT_ALIVE]);
    return r.exitCode === 0 ? this.address(sessionId, AGENT_PORT) : null;
  }

  async stopAgentServer(sessionId: string): Promise<void> {
    if ((await this.state(sessionId)) !== "running") return;
    await this.exec(sessionId, ["sh", "-c", `p=$(cat ${AGENT_PID} 2>/dev/null) && kill "$p" 2>/dev/null; rm -f ${AGENT_PID}; true`]);
  }

  // --- lifecycle ---
  async hibernate(sessionId: string): Promise<void> {
    this.dropAttaches(sessionId);
    const st = await this.state(sessionId);
    this.invalidate(sessionId);
    if (st === "running") await this.docker(["stop", "-t", "2", this.cname(sessionId)]);
  }

  async wake(sessionId: string): Promise<void> {
    this.invalidate(sessionId);
    await this.ensureRunning(sessionId);
  }

  async address(sessionId: string, port: number): Promise<WorkspaceAddress> {
    await this.ensureRunning(sessionId);
    const cached = this.ipCache.get(sessionId);
    if (cached) return { host: cached, port };
    const r = await this.docker([
      "container", "inspect", "--format", `{{(index .NetworkSettings.Networks "${this.nname(sessionId)}").IPAddress}}`, this.cname(sessionId),
    ]);
    const host = r.stdout.trim();
    if (r.exitCode !== 0 || !host) throw new Error("workspace has no network address");
    this.ipCache.set(sessionId, host);
    return { host, port };
  }

  async list(): Promise<string[]> {
    // Any resource carrying our label counts: a half-created workspace (network/volume only) is still ours.
    // Fail closed on backend error so reconcile never treats live workspaces as missing.
    const ids = new Set<string>();
    for (const [kind, fmt] of [
      [["ps", "-a"], '{{.Label "rfy.workspace"}}'],
      [["network", "ls"], '{{.Label "rfy.workspace"}}'],
    ] as const) {
      const r = await this.docker([...kind, "--filter", `label=${LABEL}`, "--format", fmt]);
      if (r.exitCode !== 0) throw new Error(`cannot list workspaces: ${r.stderr.trim() || "docker failed"}`);
      for (const l of r.stdout.split("\n")) if (SAFE_WORKSPACE_ID.test(l.trim())) ids.add(l.trim());
    }
    const vr = await this.docker(["volume", "ls", "--filter", `label=${LABEL}`, "--format", '{{.Name}}\t{{.Label "rfy.workspace"}}']);
    if (vr.exitCode !== 0) throw new Error(`cannot list workspaces: ${vr.stderr.trim() || "docker failed"}`);
    for (const line of vr.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const tab = trimmed.indexOf("\t");
      const name = tab >= 0 ? trimmed.slice(0, tab) : "";
      const label = (tab >= 0 ? trimmed.slice(tab + 1) : trimmed).trim();
      // Seat volumes outlive individual containers and must never be reported as orphans to reconcile().
      if (name.startsWith("rfy-seat-")) continue;
      if (SAFE_WORKSPACE_ID.test(label)) ids.add(label);
    }
    return [...ids];
  }

  /** The engine endpoint the CLI itself would use (DOCKER_HOST, or the proxy socket the wrapper binds): asked of the CLI once, so we never guess. */
  private endpoint: Promise<string | null> | null = null;
  private engineHost(): Promise<string | null> {
    this.endpoint ??= this.docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { timeoutMs: 5000 })
      .then((r) => {
        const h = r.exitCode === 0 ? r.stdout.trim() || null : null;
        if (!h) this.endpoint = null;
        return h;
      }, () => { this.endpoint = null; return null; });
    return this.endpoint;
  }

  /** GET one engine JSON document through the same endpoint (so, in production, through the socket proxy's allow-list). */
  private async engineGet(path: string, timeoutMs: number): Promise<unknown | undefined> {
    const host = await this.engineHost();
    if (!host) return undefined;
    const unix = host.startsWith("unix://") ? host.slice("unix://".length) : null;
    const base = unix ? "http://docker" : host.startsWith("tcp://") ? `http://${host.slice(6)}` : null;
    if (!base) return undefined;
    const res = await fetch(`${base}/v1.41${path}`, { ...(unix ? { unix } : {}), signal: AbortSignal.timeout(timeoutMs) } as RequestInit);
    return res.ok ? await res.json() : undefined;
  }

  /**
   * Live readings for the admin drawer (#75). Two engine GETs, both allow-listed by the socket proxy for workspace
   * containers only: `/containers/{id}/json` (State.StartedAt) and `/containers/{id}/stats?stream=false`. NOT one-shot:
   * a one-shot sample carries no previous sample, so there is no CPU delta; stream=false makes the engine sample twice
   * (about 1 s of engine wall time, little CPU), which is why this is only ever called for an open drawer.
   */
  async stats(sessionId: string): Promise<ContainerStats | undefined> {
    try {
      const name = this.cname(sessionId);
      const [info, raw] = await Promise.all([
        this.engineGet(`/containers/${encodeURIComponent(name)}/json`, 3000),
        this.engineGet(`/containers/${encodeURIComponent(name)}/stats?stream=false`, 3500),
      ]);
      if (raw === undefined) return undefined;
      return computeStats(raw, (info as { State?: unknown } | undefined)?.State);
    } catch {
      return undefined; // engine busy, workspace gone, proxy refused: "unavailable", never an error to the caller
    }
  }

  /** `du` inside the container over the home volume (the root fs is read-only, /tmp is RAM). Stopped workspaces keep their last figure. */
  async diskUsageBytes(sessionId: string): Promise<number> {
    // `timeout` runs INSIDE the container: killing only the docker CLI on our side would leave a stuck du running in the
    // sandbox, and every reaper pass would stack another one. 124 (timeout) / 137 (-k) = the tree is too big to walk.
    const r = await this.exec(sessionId, ["timeout", "-k", "1", "25", "du", "-sxk", HOME], { cwd: HOME, timeoutMs: 35_000 });
    const kb = Number(/^(\d+)/.exec(r.stdout.trim())?.[1]);
    if (r.exitCode === 124 || r.exitCode === 137 || r.exitCode === -1 || r.exitCode === 143)
      throw Object.assign(new Error("workspace disk usage could not be measured in time"), { code: "timeout" });
    if (r.exitCode !== 0 && !Number.isFinite(kb)) throw new Error("cannot measure workspace disk usage");
    return kb * 1024;
  }

  async destroy(sessionId: string, opts?: DestroyOpts): Promise<void> {
    this.dropAttaches(sessionId);
    this.invalidate(sessionId);
    await this.docker(["rm", "-f", this.cname(sessionId)]);
    await this.docker(["network", "rm", this.nname(sessionId)]);
    await this.docker(["volume", "rm", "-f", this.vname(sessionId)]);
    if (opts?.deleteVolume && opts.seatId) {
      await this.destroySeatVolume(opts.seatId);
    }
  }

  async destroySeatVolume(seatId: string): Promise<void> {
    await this.docker(["volume", "rm", "-f", seatVolumeName(seatId)]);
  }

  // --- files ---
  private resolve(rel: string) { return resolveInside(WORKSPACE, rel); }

  async walkFiles(sessionId: string) {
    await this.ensureRunning(sessionId);
    const r = await this.exec(sessionId, walkArgs(this.resolve("")));
    if (r.exitCode !== 0 && !r.stdout) throw new Error(r.stderr.trim() || "cannot list workspace");
    return parseWalk(r.stdout);
  }

  async listFiles(sessionId: string, sub = "") {
    await this.ensureRunning(sessionId);
    const dir = this.resolve(sub);
    const r = await this.exec(sessionId, ["ls", "-pA", "--", dir]);
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "cannot list directory");
    const out: { path: string; type: "file" | "dir"; size?: number }[] = [];
    const names = r.stdout.split("\n").map((l) => l.trim()).filter((n) => n && !n.startsWith("."));
    const files = names.filter((n) => !n.endsWith("/"));
    const sizes = new Map<string, number>();
    if (files.length) {
      const st = await this.exec(sessionId, ["stat", "-c", "%s\t%n", "--", ...files.map((f) => `${dir}/${f}`)]);
      for (const line of st.stdout.split("\n")) {
        const [size, ...p] = line.split("\t");
        if (p.length) sizes.set(p.join("\t").split("/").pop()!, Number(size));
      }
    }
    for (const name of names) {
      const isDir = name.endsWith("/");
      const clean = isDir ? name.slice(0, -1) : name;
      out.push({ path: sub ? `${sub}/${clean}` : clean, type: isDir ? "dir" : "file", size: isDir ? undefined : sizes.get(clean) });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async readFile(sessionId: string, path: string) {
    await this.ensureRunning(sessionId);
    const full = this.resolve(path);
    const MAX = 256 * 1024;
    const { bytes, stderr, exitCode } = await this.dockerBytes([
      "exec", this.cname(sessionId), "sh", "-c",
      '[ -f "$1" ] || exit 2; exec head -c "$2" -- "$1"',
      "_", full, String(MAX + 1),
    ]);
    if (exitCode === 2) throw new Error("file not found");
    if (exitCode !== 0) {
      if (/is not running|no such container/i.test(stderr)) this.invalidate(sessionId);
      throw new Error(stderr.trim() || "cannot read file");
    }
    if (bytes.length > MAX) return { content: new TextDecoder().decode(bytes.subarray(0, MAX)), truncated: true };
    if (bytes.includes(0)) throw new Error("binary file — preview not supported");
    return { content: new TextDecoder().decode(bytes), truncated: false };
  }

  async injectCredentials(sessionId: string, files: { path: string; content: string }[]) {
    await this.ensureRunning(sessionId);
    for (const f of files) {
      assertHomeRel(f.path);
      const r = await this.exec(sessionId, ["sh", "-c",
        'umask 077 && mkdir -p "$(dirname "$HOME/$1")" && cat > "$HOME/$1"', "_", f.path,
      ], { stdin: f.content, cwd: HOME });
      if (r.exitCode !== 0) throw new Error(`cannot write credentials: ${r.stderr.trim() || "write failed"}`);
    }
  }

  async writeFile(sessionId: string, path: string, content: string) {
    if (content.length > 1024 * 1024) throw new Error("file too large (1MB cap)");
    const full = this.resolve(path);
    await this.ensureRunning(sessionId);
    const r = await this.exec(sessionId, ["sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "_", full], { stdin: content });
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "write failed");
    return { bytes: new TextEncoder().encode(content).length };
  }

  async deletePath(sessionId: string, path: string): Promise<void> {
    const full = this.resolve(path);
    if (full === WORKSPACE) throw new Error("cannot delete the workspace root");
    await this.ensureRunning(sessionId);
    if ((await this.exec(sessionId, ["test", "-e", full])).exitCode !== 0) throw new Error("file not found");
    const r = await this.exec(sessionId, ["rm", "-rf", "--", full]);
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "delete failed");
  }

  async makeDir(sessionId: string, path: string): Promise<{ created: boolean }> {
    assertNewDirPath(path);
    const full = this.resolve(path);
    await this.ensureRunning(sessionId);
    // Sentinel exit codes: 3 = a file is in the way, 4 = already a folder, 0 = created.
    const r = await this.exec(sessionId, ["sh", "-c",
      'p="$3"; IFS=/; for s in $2; do p="$p/$s"; if [ -e "$p" ] && [ ! -d "$p" ]; then exit 3; fi; done; unset IFS; ' +
      'if [ -d "$1" ]; then exit 4; fi; mkdir -p -- "$1"', "_", full, path, WORKSPACE]);
    if (r.exitCode === 3) throw new Error("a file with that name exists");
    if (r.exitCode === 4) return { created: false };
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "mkdir failed");
    return { created: true };
  }

  async renamePath(sessionId: string, from: string, to: string): Promise<void> {
    const src = this.resolve(from);
    const dst = this.resolve(to);
    if (src === WORKSPACE || dst === WORKSPACE) throw new Error("cannot move the workspace root");
    await this.ensureRunning(sessionId);
    if ((await this.exec(sessionId, ["test", "-e", src])).exitCode !== 0) throw new Error("file not found");
    if ((await this.exec(sessionId, ["test", "-e", dst])).exitCode === 0) throw new Error("target already exists");
    if (dst.startsWith(`${src}/`)) throw new Error("cannot move a folder into itself");
    const r = await this.exec(sessionId, ["sh", "-c", 'mkdir -p "$(dirname "$2")" && mv -- "$1" "$2"', "_", src, dst]);
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "rename failed");
  }

  async diffFile(sessionId: string, path: string): Promise<string> {
    await this.ensureRunning(sessionId);
    const cur = this.resolve(path);
    const old = `${STARTER}/${cur.slice(WORKSPACE.length + 1)}`;
    const has = async (p: string) => (await this.exec(sessionId, ["test", "-f", p])).exitCode === 0;
    const [oldOk, curOk] = [await has(old), await has(cur)];
    if (!oldOk && !curOk) throw new Error("file not found");
    const r = await this.exec(sessionId, ["diff", "-u", "--label", `a/${path}`, "--label", `b/${path}`, oldOk ? old : "/dev/null", curOk ? cur : "/dev/null"]);
    return r.stdout; // exit 1 = differences; empty = identical
  }

  async resetFile(sessionId: string, path: string): Promise<void> {
    await this.ensureRunning(sessionId);
    const cur = this.resolve(path);
    const old = `${STARTER}/${cur.slice(WORKSPACE.length + 1)}`;
    if ((await this.exec(sessionId, ["test", "-f", old])).exitCode !== 0) throw new Error("no starter version — cannot reset");
    await this.exec(sessionId, ["cp", old, cur]);
  }

  async resetProject(sessionId: string): Promise<void> {
    await this.ensureRunning(sessionId);
    await this.exec(sessionId, ["sh", "-c",
      `find ${WORKSPACE} -mindepth 1 -maxdepth 1 -exec rm -rf {} + && cp -a ${STARTER}/. ${WORKSPACE}/ && rm -f ${WORKSPACE}/.starter-ok`,
    ]);
  }

  async listSkills(sessionId: string): Promise<PaletteCommand[]> {
    try {
      const st = await this.state(sessionId);
      if (st !== "running") return [];
      const script = [
        'n=0',
        `for root in "${WORKSPACE}/.agents/skills" "${HOME}/.agents/skills" "/opt/lab-skills"; do`,
        '  [ -d "$root" ] || continue',
        '  for d in "$root"/*/; do',
        '    [ -f "${d}SKILL.md" ] || continue',
        '    n=$((n+1)); [ "$n" -le 100 ] || break 2',
        '    name=$(basename "${d%/}")',
        '    printf "\\036SKILL:%s\\037" "$name"',
        '    head -c 4096 "${d}SKILL.md"',
        '  done',
        'done',
      ].join("\n");
      const r = await this.exec(sessionId, ["sh", "-c", script], { timeoutMs: 4000 });
      if (r.exitCode !== 0 || !r.stdout) return [];
      const seen = new Set<string>();
      const out: PaletteCommand[] = [];
      for (const chunk of r.stdout.split("\x1eSKILL:")) {
        if (!chunk) continue;
        const sep = chunk.indexOf("\x1f");
        if (sep === -1) continue;
        const dirName = chunk.slice(0, sep);
        const body = chunk.slice(sep + 1);
        const parsed = parseSkillFrontmatter(body, dirName);
        if (!parsed) continue;
        const key = parsed.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ name: parsed.name, description: parsed.description, source: "skill" });
      }
      return out;
    } catch {
      return [];
    }
  }
}
