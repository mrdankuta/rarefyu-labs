// Pure request policy for the Docker socket proxy (spec #67). Allow-list only: a request is forwarded when it
// matches one of the shapes DockerDriver (apps/api/src/drivers/docker.ts) produces; everything else is denied.
// Request bodies of create calls are validated field by field; any field not named here must be empty/zero.

export interface PolicyConfig {
  /** The single image workspaces may run (LAB_IMAGE). Pulling/building is never allowed, so it must be preloaded. */
  image: string;
  /** OCI runtime every workspace must use ("runsc" in production). */
  runtime: string;
  /** Host path of the one read-only resolv.conf bind, or undefined for none. */
  resolvConf?: string;
  /** Container user, "uid:gid". */
  user: string;
  maxMemory: number;
  maxNanoCpus: number;
  maxPids: number;
}

export interface Req {
  method: string;
  /** Path without the /vX.YY prefix, already validated: only [A-Za-z0-9/_.-]. */
  path: string;
  query: URLSearchParams;
  /** Parsed JSON body for endpoints that need it. */
  body?: unknown;
}

/** What the engine says about an object: carries our label, does not exist, or exists without it (or could not be asked). */
export type Owner = "ours" | "missing" | "foreign";

/** Asks upstream "does this existing object carry our label?". Names and ids are both looked up: the `rfy-` prefix alone
 *  proves nothing (anything on the box can be called rfy-*; only the label proves the proxy created it). */
export interface Ownership {
  container(ref: string): Promise<Owner>;
  network(ref: string): Promise<Owner>;
  volume(name: string): Promise<Owner>;
  exec(id: string): Promise<boolean>;
}

export type Decision =
  | { ok: true; upgrade?: boolean }
  | { ok: false; reason: string };

export const LABEL = "rfy.workspace";
const NAME = /^rfy-[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/;
const HEX = /^[0-9a-f]{12,64}$/;
const BRIDGE = /^rfyws[0-9a-f]{10}$/;
const HOME = "/home/student";
const deny = (reason: string): Decision => ({ ok: false, reason });
const OK: Decision = { ok: true };

/** Endpoints whose body must be read and validated before forwarding. */
export function needsBody(method: string, path: string): boolean {
  if (method !== "POST") return false;
  return path === "/containers/create" || path === "/networks/create" || path === "/volumes/create" || /^\/containers\/[^/]+\/exec$/.test(path);
}

/** Does this endpoint legitimately hijack the connection (HTTP Upgrade)? */
export function mayUpgrade(method: string, path: string): boolean {
  return method === "POST" && /^\/exec\/[0-9a-f]{12,64}\/start$/.test(path);
}

function onlyKeys(q: URLSearchParams, allowed: string[]): string | null {
  for (const k of q.keys()) if (!allowed.includes(k)) return k;
  return null;
}

/** True for null/false/0/""/[]/{} (and the CLI's harmless -1 swappiness / [0,0] console size handled by validators). */
function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "") return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  return false;
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type Check = (v: unknown) => string | undefined;
/** Every key must have a validator or be empty. Returns the first problem. */
function checkFields(o: Record<string, unknown>, validators: Record<string, Check>, where: string): string | undefined {
  for (const [k, v] of Object.entries(o)) {
    const c = validators[k];
    if (c) { const e = c(v); if (e) return `${where}.${k}: ${e}`; }
    else if (!isEmpty(v)) return `${where}.${k}: not allowed`;
  }
  return undefined;
}

function filterHasOurLabel(raw: string | null): boolean {
  if (!raw) return false;
  let f: unknown;
  try { f = JSON.parse(raw); } catch { return false; }
  if (!isObj(f)) return false;
  const l = f.label;
  const isOurs = (s: string) => s === LABEL || s.startsWith(`${LABEL}=`);
  if (Array.isArray(l)) return l.some((s) => typeof s === "string" && isOurs(s));
  if (isObj(l)) return Object.keys(l).some(isOurs);
  return false;
}

/**
 * Docker's Go decoder matches JSON keys case-insensitively (and folds a few non-ASCII letters), with the last duplicate
 * winning, while this policy reads exact keys. So `{"Runtime":"runsc","runtime":""}` would pass here and run with the
 * default runtime there. Refuse any object that has a non-ASCII key or two keys equal ignoring case, at any depth.
 */
export function ambiguousKeys(v: unknown, depth = 0): string | undefined {
  if (depth > 24) return "JSON nested too deeply";
  if (Array.isArray(v)) {
    for (const x of v) { const e = ambiguousKeys(x, depth + 1); if (e) return e; }
  } else if (v !== null && typeof v === "object") {
    const seen = new Set<string>();
    for (const [k, x] of Object.entries(v as object)) {
      if (!/^[\x20-\x7e]*$/.test(k)) return "non-ASCII JSON key";
      const l = k.toLowerCase();
      if (seen.has(l)) return "case-variant duplicate JSON key";
      seen.add(l);
      const e = ambiguousKeys(x, depth + 1);
      if (e) return e;
    }
  }
  return undefined;
}

function wsId(name: string): string { return name.slice(4); }

// ---------------------------------------------------------------------------------------------------------------

function checkContainerCreate(cfg: PolicyConfig, q: URLSearchParams, body: unknown): Decision {
  const bad = onlyKeys(q, ["name"]);
  if (bad) return deny(`create: query ${bad} not allowed`);
  const name = q.get("name") ?? "";
  if (!NAME.test(name) || name.endsWith("-home")) return deny("create: name must be rfy-<id>");
  const id = wsId(name);
  if (!isObj(body)) return deny("create: body must be an object");
  const homeVol = `${name}-home`;

  const host: Record<string, Check> = {
    Binds: (v) => {
      if (!Array.isArray(v) || v.length === 0 || v.length > 2) return "unexpected binds";
      let seenHome = false;
      for (const b of v) {
        if (b === `${homeVol}:${HOME}`) { seenHome = true; continue; }
        if (cfg.resolvConf && b === `${cfg.resolvConf}:/etc/resolv.conf:ro`) continue;
        return "only the workspace home volume and the read-only resolv.conf may be mounted";
      }
      return seenHome ? undefined : "home volume missing";
    },
    NetworkMode: (v) => (v === name ? undefined : "must be the workspace's own network"),
    Runtime: (v) => (v === cfg.runtime ? undefined : `runtime must be ${cfg.runtime}`),
    CapDrop: (v) => (Array.isArray(v) && v.length === 1 && v[0] === "ALL" ? undefined : "must drop ALL"),
    SecurityOpt: (v) =>
      Array.isArray(v) && v.length > 0 && v.every((s) => s === "no-new-privileges" || s === "no-new-privileges:true" || s === "no-new-privileges=true")
        ? undefined : "only no-new-privileges allowed",
    ReadonlyRootfs: (v) => (v === true ? undefined : "must be read-only"),
    Tmpfs: (v) => (isObj(v) && Object.keys(v).length === 1 && typeof v["/tmp"] === "string" && /^(exec,)?size=\d+[kmg]?$/i.test(v["/tmp"] as string) ? undefined : "only /tmp"),
    Memory: (v) => (Number.isInteger(v) && (v as number) > 0 && (v as number) <= cfg.maxMemory ? undefined : "memory limit required"),
    NanoCpus: (v) => (Number.isInteger(v) && (v as number) > 0 && (v as number) <= cfg.maxNanoCpus ? undefined : "cpu limit required"),
    PidsLimit: (v) => (Number.isInteger(v) && (v as number) > 0 && (v as number) <= cfg.maxPids ? undefined : "pids limit required"),
    CgroupnsMode: (v) => (v === "" || v === "private" ? undefined : "no host cgroup namespace"),
    RestartPolicy: (v) => (isObj(v) && (v.Name === "no" || v.Name === "" || v.Name === undefined) && !v.MaximumRetryCount ? undefined : "no restart policy"),
    LogConfig: (v) => (isObj(v) && !v.Type && isEmpty(v.Config) ? undefined : "default logging only"),
    MemorySwappiness: (v) => (v === -1 || v === 0 || v === null ? undefined : "no"),
    ConsoleSize: (v) => (Array.isArray(v) && v.every((n) => n === 0) ? undefined : "no"),
    // `[]` is NOT the same as null here: an empty list switches the default /proc masks off (`--security-opt systempaths=unconfined`).
    MaskedPaths: (v) => (v === null ? undefined : "must be unset"),
    ReadonlyPaths: (v) => (v === null ? undefined : "must be unset"),
  };
  // Privileged/PidMode/IpcMode/UTSMode/UsernsMode/CgroupParent/CapAdd/Devices/DeviceCgroupRules/DeviceRequests/Mounts/
  // VolumesFrom/PortBindings/PublishAllPorts/Sysctls/ExtraHosts/Links/MaskedPaths/ReadonlyPaths/... have no validator:
  // they must be empty, so any non-empty value is refused.
  for (const need of ["Binds", "NetworkMode", "Runtime", "CapDrop", "SecurityOpt", "ReadonlyRootfs", "Tmpfs", "Memory", "NanoCpus", "PidsLimit"]) {
    if (!(body.HostConfig && isObj(body.HostConfig) && need in body.HostConfig)) return deny(`create: HostConfig.${need} is required`);
  }

  const top: Record<string, Check> = {
    Image: (v) => (v === cfg.image ? undefined : "image not allowed"),
    User: (v) => (v === cfg.user ? undefined : `user must be ${cfg.user}`),
    Cmd: (v) => (Array.isArray(v) && v.length === 2 && v[0] === "sleep" && v[1] === "infinity" ? undefined : "command not allowed"),
    Hostname: (v) => (typeof v === "string" && /^[a-z0-9-]{0,63}$/.test(v) ? undefined : "bad hostname"),
    Env: (v) => (v === null || Array.isArray(v) && v.length <= 16 && v.every((s) => typeof s === "string" && s.length < 512) ? undefined : "bad env"),
    Labels: (v) => (isObj(v) && Object.keys(v).length === 1 && v[LABEL] === id ? undefined : `labels must be exactly ${LABEL}=<id>`),
    HostConfig: (v) => (isObj(v) ? checkFields(v, host, "HostConfig") : "bad HostConfig"),
    NetworkingConfig: (v) => {
      if (!isObj(v)) return "bad";
      const ep = v.EndpointsConfig;
      if (ep === undefined || ep === null || isEmpty(ep)) return isEmpty(Object.fromEntries(Object.entries(v).filter(([k]) => k !== "EndpointsConfig"))) ? undefined : "bad";
      if (!isObj(ep)) return "bad";
      return Object.keys(ep).every((k) => k === name) && Object.values(ep).every((e) => isEmpty(e) || (isObj(e) && Object.entries(e).every(([k, x]) => isEmpty(x) || k === "NetworkID" || k === "Aliases")))
        ? undefined : "only the workspace network";
    },
  };
  const err = checkFields(body, top, "create");
  return err ? deny(err) : OK;
}

function checkExecCreate(body: unknown): Decision {
  if (!isObj(body)) return deny("exec: body must be an object");
  const v: Record<string, Check> = {
    Cmd: (c) => (Array.isArray(c) && c.length > 0 && c.every((s) => typeof s === "string") ? undefined : "Cmd required"),
    WorkingDir: (c) => (typeof c === "string" && (c === "" || c.startsWith("/")) ? undefined : "bad dir"),
    Tty: (c) => (typeof c === "boolean" ? undefined : "bad"),
    AttachStdin: (c) => (typeof c === "boolean" ? undefined : "bad"),
    AttachStdout: (c) => (typeof c === "boolean" ? undefined : "bad"),
    AttachStderr: (c) => (typeof c === "boolean" ? undefined : "bad"),
    // `docker exec -t` sends the initial terminal size.
    ConsoleSize: (c) => (c === null || (Array.isArray(c) && c.length === 2 && c.every((n) => Number.isInteger(n) && n >= 0 && n <= 10000)) ? undefined : "bad size"),
  };
  // User, Privileged, Env, DetachKeys must be empty.
  if (!("Cmd" in body)) return deny("exec: Cmd required");
  const err = checkFields(body, v, "exec");
  return err ? deny(err) : OK;
}

function checkNetworkCreate(body: unknown): Decision {
  if (!isObj(body)) return deny("network: body must be an object");
  const name = body.Name;
  if (typeof name !== "string" || !NAME.test(name) || name.endsWith("-home")) return deny("network: name must be rfy-<id>");
  const id = wsId(name);
  const v: Record<string, Check> = {
    Name: () => undefined,
    CheckDuplicate: (c) => (typeof c === "boolean" ? undefined : "bad"),
    Driver: (c) => (c === "bridge" || c === "" ? undefined : "bridge driver only"),
    Labels: (c) => (isObj(c) && Object.keys(c).length === 1 && c[LABEL] === id ? undefined : `labels must be exactly ${LABEL}=<id>`),
    Options: (c) => {
      if (!isObj(c)) return "bridge name option required";
      const keys = Object.keys(c);
      return keys.length === 1 && keys[0] === "com.docker.network.bridge.name" && typeof c[keys[0]!] === "string" && BRIDGE.test(c[keys[0]!] as string)
        ? undefined : "only com.docker.network.bridge.name=rfyws<10 hex> allowed";
    },
    IPAM: (c) => (isObj(c) && Object.entries(c).every(([k, x]) => isEmpty(x) || (k === "Driver" && (x === "default" || x === ""))) ? undefined : "default IPAM only"),
    EnableIPv4: (c) => (c === true || c === null ? undefined : "bad"),
  };
  if (!("Labels" in body) || !("Options" in body)) return deny("network: labels and bridge name option required");
  const err = checkFields(body, v, "network");
  return err ? deny(err) : OK;
}

function checkVolumeCreate(body: unknown): Decision {
  if (!isObj(body)) return deny("volume: body must be an object");
  const name = body.Name;
  if (typeof name !== "string" || !/^rfy-[A-Za-z0-9][A-Za-z0-9_.-]{0,100}-home$/.test(name)) return deny("volume: name must be rfy-<id>-home");
  const id = name.slice(4, -5);
  const v: Record<string, Check> = {
    Name: () => undefined,
    Driver: (c) => (c === "local" || c === "" ? undefined : "local driver only"),
    Labels: (c) => (isObj(c) && Object.keys(c).length === 1 && c[LABEL] === id ? undefined : `labels must be exactly ${LABEL}=<id>`),
  };
  // DriverOpts (bind/device mounts) and ClusterVolumeSpec must be empty.
  if (!("Labels" in body)) return deny("volume: label required");
  const err = checkFields(body, v, "volume");
  return err ? deny(err) : OK;
}

// ---------------------------------------------------------------------------------------------------------------

// A name that does not exist yet is forwarded so the engine answers 404 itself (idempotent rm/stop keep working);
// one that exists must carry the label. A hex id must exist and carry it.
async function ownedContainer(ref: string, own: Ownership): Promise<boolean> {
  if (NAME.test(ref)) return (await own.container(ref)) !== "foreign";
  return HEX.test(ref) && (await own.container(ref)) === "ours";
}
async function ownedNetwork(ref: string, own: Ownership): Promise<boolean> {
  if (NAME.test(ref)) return (await own.network(ref)) !== "foreign";
  return HEX.test(ref) && (await own.network(ref)) === "ours";
}

/** Decide one request. Never throws on malformed input: returns a denial. */
export async function decide(cfg: PolicyConfig, own: Ownership, r: Req): Promise<Decision> {
  const { method, path: p, query: q } = r;
  const seg = p.split("/").slice(1); // "" for "/"
  const only = (keys: string[]) => { const bad = onlyKeys(q, keys); return bad ? deny(`query ${bad} not allowed`) : null; };

  // --- engine info ---
  if (p === "/_ping" && (method === "GET" || method === "HEAD")) return only([]) ?? OK;
  if ((p === "/info" || p === "/version") && method === "GET") return only([]) ?? OK;

  // --- containers ---
  if (seg[0] === "containers") {
    if (seg.length === 2 && seg[1] === "json" && method === "GET") {
      const e = only(["all", "filters"]); if (e) return e;
      return filterHasOurLabel(q.get("filters")) ? OK : deny("list must filter on the workspace label");
    }
    if (seg.length === 2 && seg[1] === "create" && method === "POST") return checkContainerCreate(cfg, q, r.body);
    if (seg.length >= 2) {
      const ref = seg[1]!;
      const act = seg[2];
      const shape = (m: string, n: number, keys: string[]) => method === m && seg.length === n ? only(keys) ?? OK : null;
      let base: Decision | null = null;
      if (seg.length === 2) base = shape("DELETE", 2, ["force", "v"]);
      else if (act === "json") base = shape("GET", 3, []);
      else if (act === "start") base = shape("POST", 3, []);
      else if (act === "stop") base = shape("POST", 3, ["t"]);
      else if (act === "wait") base = shape("POST", 3, ["condition"]);
      else if (act === "logs") base = shape("GET", 3, ["follow", "stdout", "stderr", "since", "until", "timestamps", "tail"]);
      else if (act === "exec") base = method === "POST" && seg.length === 3 ? (only([]) ?? checkExecCreate(r.body)) : null;
      if (!base) return deny(`${method} ${p} not allowed`);
      if (!base.ok) return base;
      if (!(await ownedContainer(ref, own))) return deny("not a workspace container");
      return OK;
    }
  }

  // --- `docker inspect rfy-<name>` tries the container, then falls back to an image of that name. No image can have
  // such a name through the proxy (pull/build/tag are denied), so this only ever returns the engine's 404. ---
  if (seg[0] === "images" && seg.length === 3 && seg[2] === "json" && method === "GET" && NAME.test(seg[1]!)) return only([]) ?? OK;

  // --- exec instances (hijacked streams) ---
  if (seg[0] === "exec" && seg.length === 3 && HEX.test(seg[1]!)) {
    const act = seg[2];
    const ok = (act === "start" && method === "POST" && !q.size) || (act === "json" && method === "GET" && !q.size) ||
      (act === "resize" && method === "POST" && !onlyKeys(q, ["h", "w"]));
    if (!ok) return deny(`${method} ${p} not allowed`);
    if (!(await own.exec(seg[1]!))) return deny("not an exec in a workspace container");
    return act === "start" ? { ok: true, upgrade: true } : OK;
  }

  // --- networks ---
  if (seg[0] === "networks") {
    if (seg.length === 1 && method === "GET") {
      const e = only(["filters"]); if (e) return e;
      return filterHasOurLabel(q.get("filters")) ? OK : deny("list must filter on the workspace label");
    }
    if (seg.length === 2 && seg[1] === "create" && method === "POST") return only([]) ?? checkNetworkCreate(r.body);
    if (seg.length === 2 && (method === "GET" || method === "DELETE")) {
      const e = only(method === "GET" ? ["verbose", "scope"] : []); if (e) return e;
      return (await ownedNetwork(seg[1]!, own)) ? OK : deny("not a workspace network");
    }
  }

  // --- volumes ---
  if (seg[0] === "volumes") {
    if (seg.length === 1 && method === "GET") {
      const e = only(["filters"]); if (e) return e;
      return filterHasOurLabel(q.get("filters")) ? OK : deny("list must filter on the workspace label");
    }
    if (seg.length === 2 && seg[1] === "create" && method === "POST") return only([]) ?? checkVolumeCreate(r.body);
    if (seg.length === 2 && (method === "GET" || method === "DELETE")) {
      const e = only(method === "DELETE" ? ["force"] : []); if (e) return e;
      // GET accepts any rfy-* name (`docker inspect rfy-<id>` falls back to a volume of that name); DELETE only -home volumes.
      const okName = method === "GET" ? NAME.test(seg[1]!) : /^rfy-[A-Za-z0-9][A-Za-z0-9_.-]{0,100}-home$/.test(seg[1]!);
      if (!okName) return deny("not a workspace volume");
      return (await own.volume(seg[1]!)) !== "foreign" ? OK : deny("not a workspace volume");
    }
  }

  return deny(`${method} ${p} is not allowed`);
}
