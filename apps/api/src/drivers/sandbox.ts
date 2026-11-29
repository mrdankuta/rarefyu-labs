import { frameFiles } from "../transfer";
import type { SandboxInput, SandboxResult } from "./types";

/**
 * Throwaway grading sandbox (issue #65, parent #56). Student-controlled files and code run ONLY in here,
 * never on the API host.
 *
 * THE DOCKER ARGV SHAPE IS DEFINED IN THIS FILE, AND ONLY HERE (`volumeArgv`, `loaderArgv`, `runnerArgv`),
 * so the Docker-socket filtering proxy (#67) can allow exactly this shape:
 *   - every container and volume is named `rfy-grade-<id>[-load|-run]` and labelled `rfy.sandbox=<id>`
 *     (workspaces use `rfy.workspace`, so reconcile/list() never touch these);
 *   - never `--privileged`, never `--network` other than `none` (no bridge is created: nothing for
 *     infra/egress-lockdown.sh to match), no `--pid/--ipc/--uts host`, no `-p`, no `--device`, no
 *     `--cap-add` (the loader below is the one root container: it adds nothing and drops ALL), no
 *     `--security-opt` other than no-new-privileges, no bind mounts or docker.sock: the ONLY mount is
 *     the named volume `rfy-grade-<id>` at /sandbox (rw for the loader, `:ro` for the check).
 *
 * Flow (one grade = 1 volume + 2 containers, all removed in `finally`):
 *   1. `docker volume create`
 *   2. loader: root, no caps, no network, read-only rootfs; reads framed files on stdin and writes
 *      /sandbox/files/** (the student's snapshot) and /sandbox/check/** (the track's trusted check script and
 *      fail.sh) through `lab-transfer put` (path-safe: no `..`, no symlinks, size caps).
 *   3. runner: uid 1001, no caps, no network, read-only rootfs, /sandbox mounted `:ro`, tmpfs scratch only,
 *      memory/cpu/pids limits, no log driver (a log flood cannot fill the host disk), killed by name on
 *      timeout or output overflow.
 */

export const SANDBOX_LABEL = "rfy.sandbox";
export const SANDBOX_PREFIX = "rfy-grade-";
export const SANDBOX_ROOT = "/sandbox";

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

/** Read per call so tests and operators can flip it. */
export function gradingEnabled(): boolean {
  return ["1", "true"].includes((process.env.GRADING_ENABLED ?? "").trim().toLowerCase());
}

/**
 * The student's own files are the problem (too many / too big), not the platform: shown to the student as a 400.
 * Distinct from SandboxUnavailableError (503), which means "the platform cannot grade right now".
 */
export class SandboxInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxInputError";
  }
}

/**
 * Dev/tests only: lets the LOCAL driver run a check as a plain host process when Docker is unavailable.
 * Never in production (NODE_ENV=production), and the production compose neither sets nor forwards it.
 */
export function unsafeLocalAllowed(): boolean {
  return gradingEnabled() && process.env.GRADING_UNSAFE_LOCAL === "1" && process.env.NODE_ENV !== "production";
}

export interface DockerSandboxOptions {
  bin?: string;
  image: string;
  /** Docker runtime for both containers ("runsc" on the VPS); undefined = the daemon's default (runc). */
  runtime?: string;
  /** When set, `docker info` must list this runtime or the sandbox refuses to run (no silent downgrade). */
  requireRuntime?: string;
}

const DEFAULTS = {
  memory: "512m",
  cpus: "1",
  pids: 128,
  tmpfs: "64m",
  timeoutMs: 30_000,
  stdoutBytes: 64 * 1024,
  stderrBytes: 16 * 1024,
};

/** Same caps as `lab-transfer put` (images/base-lab/lab-transfer), enforced here first so a too-big tree is a clear 400, not a loader crash. */
export const SANDBOX_LIMITS = { files: 5000, file: 25 * 1024 * 1024, total: 100 * 1024 * 1024 };
/** Folders `lab-transfer` skips (and the grading snapshot never reads). */
export const HEAVY_DIRS = new Set(["node_modules", ".git", ".svelte-kit", ".next", ".cache", "__pycache__", ".venv", "__MACOSX"]);

/**
 * A path is only handed to the (root) loader if it is a plain relative path: no NUL, no backslash (lab-transfer would
 * turn `..\x` into `../x` and abort), no empty/`.`/`..` segments, nothing over 255 bytes per component.
 */
const SAFE_REL = (p: string) =>
  p.length > 0 && p.length <= 400 && !p.includes("\0") && !p.includes("\\") && !p.startsWith("/")
  && p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== ".." && new TextEncoder().encode(seg).length <= 255);

export function frameSandboxFiles(input: Pick<SandboxInput, "files" | "trusted">): Uint8Array {
  const enc = new TextEncoder();
  const student = input.files
    .filter((f) => SAFE_REL(f.path) && !f.path.split("/").some((seg) => HEAVY_DIRS.has(seg)))
    .map((f) => ({ path: `files/${f.path}`, data: enc.encode(f.content) }));
  const trusted = input.trusted.filter((f) => SAFE_REL(f.path)).map((f) => ({ path: `check/${f.path}`, data: enc.encode(f.content) }));
  const all = [...student, ...trusted];
  if (all.length > SANDBOX_LIMITS.files) throw new SandboxInputError(`too many files to grade (${all.length}; limit ${SANDBOX_LIMITS.files}). Remove build output or unused folders.`);
  let total = 0;
  for (const f of all) {
    if (f.data.length > SANDBOX_LIMITS.file) throw new SandboxInputError(`a file is larger than ${SANDBOX_LIMITS.file / 1024 / 1024} MB (${f.path.replace(/^files\//, "")})`);
    total += f.data.length;
  }
  if (total > SANDBOX_LIMITS.total) throw new SandboxInputError(`your files are larger than ${SANDBOX_LIMITS.total / 1024 / 1024} MB together`);
  return frameFiles(all);
}

/** Sandbox ids this process is using right now: the reaper never touches them. */
const active = new Set<string>();

export class DockerSandbox {
  private bin: string;
  private checked: Promise<void> | null = null;

  constructor(private opts: DockerSandboxOptions) {
    this.bin = opts.bin ?? "docker";
  }

  // ---- the argv shapes (see header) ----
  private runtimeArgs() {
    return this.opts.runtime ? ["--runtime", this.opts.runtime] : [];
  }
  private labels(id: string) {
    return ["--label", `${SANDBOX_LABEL}=${id}`];
  }
  volumeArgv(id: string): string[] {
    return ["volume", "create", ...this.labels(id), `${SANDBOX_PREFIX}${id}`];
  }
  loaderArgv(id: string): string[] {
    return [
      "run", "-i", "--name", `${SANDBOX_PREFIX}${id}-load`, ...this.labels(id),
      "--network", "none", ...this.runtimeArgs(),
      "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--pids-limit", "64", "--memory", "256m", "--memory-swap", "256m", "--cpus", "1",
      "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m", "--log-driver", "none",
      "-v", `${SANDBOX_PREFIX}${id}:${SANDBOX_ROOT}`,
      this.opts.image, "sh", "-c", `mkdir -p ${SANDBOX_ROOT}/files ${SANDBOX_ROOT}/check && exec lab-transfer ${SANDBOX_ROOT} put .`,
    ];
  }
  runnerArgv(id: string, input: SandboxInput): string[] {
    const memory = input.limits?.memory ?? DEFAULTS.memory;
    return [
      "run", "--name", `${SANDBOX_PREFIX}${id}-run`, ...this.labels(id),
      "--hostname", "sandbox", "--network", "none", ...this.runtimeArgs(),
      "--user", "1001:1001", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--pids-limit", String(input.limits?.pids ?? DEFAULTS.pids),
      "--memory", memory, "--memory-swap", memory, "--cpus", input.limits?.cpus ?? DEFAULTS.cpus,
      "--ulimit", "nofile=1024:1024", "--ulimit", "core=0",
      "--read-only", "--tmpfs", `/tmp:rw,exec,nosuid,nodev,size=${input.limits?.tmpfs ?? DEFAULTS.tmpfs}`,
      "--log-driver", "none", "--stop-timeout", "1",
      "-v", `${SANDBOX_PREFIX}${id}:${SANDBOX_ROOT}:ro`,
      "-w", `${SANDBOX_ROOT}/files`,
      "-e", "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "-e", "HOME=/tmp", "-e", "PORT=3000", "-e", "LANG=C.UTF-8",
      this.opts.image, ...input.argv,
    ];
  }

  private async docker(args: string[], stdin?: Uint8Array, timeoutMs = 60_000) {
    const proc = Bun.spawn([this.bin, ...args], {
      stdout: "pipe", stderr: "pipe", stdin: stdin ? new Blob([stdin as BlobPart]) : "ignore",
    });
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* done */ } }, timeoutMs);
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return { stdout, stderr, exitCode };
  }

  /** Refuse to run with a weaker runtime than configured (e.g. gVisor requested but not registered). */
  private async assertRuntime() {
    const want = this.opts.requireRuntime;
    if (!want) return;
    this.checked ??= (async () => {
      const r = await this.docker(["info", "--format", "{{json .Runtimes}}"], undefined, 15_000);
      if (r.exitCode !== 0 || !r.stdout.includes(`"${want}"`)) {
        this.checked = null;
        throw new SandboxUnavailableError(`runtime "${want}" is not registered with Docker; refusing to run a check with weaker isolation`);
      }
    })();
    await this.checked;
  }

  async run(input: SandboxInput): Promise<SandboxResult> {
    const framed = frameSandboxFiles(input); // throws SandboxInputError before anything touches Docker
    await this.assertRuntime();
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    const vol = `${SANDBOX_PREFIX}${id}`;
    active.add(id);
    try {
      const v = await this.docker(this.volumeArgv(id));
      if (v.exitCode !== 0) throw new SandboxUnavailableError(`sandbox volume: ${v.stderr.trim()}`);
      const load = await this.docker(this.loaderArgv(id), framed);
      // lab-transfer exits 2 for input it refuses (its `die`): the student's tree. Anything else is the platform.
      if (load.exitCode === 2) throw new SandboxInputError(`your files could not be loaded for grading: ${load.stderr.trim().split("\n").pop()?.slice(0, 200) ?? "refused"}`);
      if (load.exitCode !== 0) throw new SandboxUnavailableError(`sandbox load failed: ${(load.stderr || load.stdout).trim().slice(0, 300)}`);
      return await this.runCheck(id, input);
    } finally {
      await Promise.allSettled([
        this.docker(["rm", "-f", "-v", `${vol}-run`], undefined, 20_000),
        this.docker(["rm", "-f", "-v", `${vol}-load`], undefined, 20_000),
      ]);
      await this.docker(["volume", "rm", "-f", vol], undefined, 20_000).catch(() => {});
      active.delete(id);
    }
  }

  /**
   * Remove sandbox containers and volumes (label rfy.sandbox) that no running grade in this process owns and that are
   * at least `minAgeMs` old: leftovers of an API crash/restart or a docker call that failed mid-cleanup.
   * Runs at API start and periodically; never touches anything without the label.
   */
  async reap(minAgeMs = 10 * 60_000): Promise<{ containers: number; volumes: number }> {
    const out = { containers: 0, volumes: 0 };
    const now = Date.now();
    const old = (iso: string) => { const t = Date.parse(iso.trim()); return Number.isFinite(t) && now - t >= minAgeMs; };
    const lines = (r: { stdout: string }) => r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    const mine = (id: string) => active.has(id);
    const ps = await this.docker(["ps", "-a", "--filter", `label=${SANDBOX_LABEL}`, "--format", `{{.Names}}\t{{.Label "${SANDBOX_LABEL}"}}`], undefined, 20_000);
    for (const l of ps.exitCode === 0 ? lines(ps) : []) {
      const [name, id] = l.split("\t");
      if (!name?.startsWith(SANDBOX_PREFIX) || !id || mine(id)) continue;
      const created = await this.docker(["inspect", "--format", "{{.Created}}", name], undefined, 15_000);
      if (created.exitCode !== 0 || !old(created.stdout)) continue;
      if ((await this.docker(["rm", "-f", "-v", name], undefined, 20_000)).exitCode === 0) out.containers++;
    }
    const vl = await this.docker(["volume", "ls", "--filter", `label=${SANDBOX_LABEL}`, "--format", `{{.Name}}\t{{.Label "${SANDBOX_LABEL}"}}`], undefined, 20_000);
    for (const l of vl.exitCode === 0 ? lines(vl) : []) {
      const [name, id] = l.split("\t");
      if (!name?.startsWith(SANDBOX_PREFIX) || !id || mine(id)) continue;
      const created = await this.docker(["volume", "inspect", "--format", "{{.CreatedAt}}", name], undefined, 15_000);
      if (created.exitCode !== 0 || !old(created.stdout)) continue;
      if ((await this.docker(["volume", "rm", "-f", name], undefined, 20_000)).exitCode === 0) out.volumes++;
    }
    return out;
  }

  private async runCheck(id: string, input: SandboxInput): Promise<SandboxResult> {
    const name = `${SANDBOX_PREFIX}${id}-run`;
    const outCap = input.limits?.stdoutBytes ?? DEFAULTS.stdoutBytes;
    const errCap = input.limits?.stderrBytes ?? DEFAULTS.stderrBytes;
    const proc = Bun.spawn([this.bin, ...this.runnerArgv(id, input)], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    let timedOut = false;
    let overflow = false;
    const kill = () => { void this.docker(["kill", name], undefined, 20_000).catch(() => {}); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, input.timeoutMs ?? DEFAULTS.timeoutMs);

    // Read at most `cap` bytes; past that, keep draining (so the child never blocks) but discard, and kill the container.
    const collect = async (stream: ReadableStream<Uint8Array>, cap: number) => {
      const chunks: Uint8Array[] = [];
      let kept = 0;
      let seen = 0;
      const reader = stream.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += value.length;
        if (kept < cap) {
          const take = value.subarray(0, cap - kept);
          chunks.push(take);
          kept += take.length;
        }
        if (seen > cap && !overflow) {
          overflow = true;
          kill();
        }
      }
      return new TextDecoder().decode(Buffer.concat(chunks));
    };

    const hardStop = setTimeout(() => { try { proc.kill(); } catch { /* done */ } }, (input.timeoutMs ?? DEFAULTS.timeoutMs) + 15_000);
    const [stdout, stderr, exitCode] = await Promise.all([
      collect(proc.stdout as ReadableStream<Uint8Array>, outCap),
      collect(proc.stderr as ReadableStream<Uint8Array>, errCap),
      proc.exited,
    ]);
    clearTimeout(timer);
    clearTimeout(hardStop);
    const st = await this.docker(["inspect", "--format", "{{.State.OOMKilled}}", name], undefined, 15_000);
    return { exitCode, stdout, stderr, timedOut, oomKilled: st.stdout.trim() === "true", outputTruncated: overflow };
  }
}
