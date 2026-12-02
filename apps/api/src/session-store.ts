/**
 * Session persistence. The session store is in memory; without this an API restart or
 * crash makes the reconciler delete every learner's workspace as an "orphan". We flush
 * the live records to ${DATA_DIR}/sessions.json (0600: it holds owner keys) every few
 * seconds and on shutdown, and reload them on boot before the reconciler runs.
 */
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { exportPlaygrounds, importPlaygrounds, type PlaygroundRecord } from "./playgrounds";

const file = () => process.env.SESSIONS_FILE ?? `${process.env.DATA_DIR ?? "/tmp/labs-data"}/sessions.json`;

export type SessionLoadStatus = "unloaded" | "ok" | "missing" | "corrupt";

let lastLoadStatus: SessionLoadStatus = "unloaded";
let lastLoadError: string | null = null;

export function sessionStoreStatus(): { status: SessionLoadStatus; error: string | null } {
  return { status: lastLoadStatus, error: lastLoadError };
}

export function isSessionStoreCorrupt(): boolean {
  return lastLoadStatus === "corrupt";
}

export function resetSessionStoreState(): void {
  lastLoadStatus = "unloaded";
  lastLoadError = null;
}

export function saveSessions(): number {
  const f = file();
  const recs = exportPlaygrounds();
  mkdirSync(dirname(f), { recursive: true });
  const tmp = `${f}.tmp.${process.pid}`;
  const payload = JSON.stringify({ v: 1, savedAt: new Date().toISOString(), sessions: recs });
  const fd = openSync(tmp, "w", 0o600);
  try {
    writeSync(fd, payload, null, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, f);
  return recs.length;
}

/**
 * Best-effort immediate atomic flush for workspace create/destroy paths.
 * Refuses to overwrite a corrupt sessions.json with an empty session list so
 * forensic evidence is preserved and the reconciler stays guarded.
 */
export function flushSessions(): boolean {
  if (lastLoadStatus === "corrupt" && exportPlaygrounds().length === 0) {
    return false;
  }
  try {
    saveSessions();
    return true;
  } catch (e) {
    console.error("session flush failed:", (e as Error).message);
    return false;
  }
}

export function loadSessions(): number {
  const f = file();
  if (!existsSync(f)) {
    lastLoadStatus = "missing";
    lastLoadError = null;
    return 0;
  }
  try {
    const data = JSON.parse(readFileSync(f, "utf8")) as { v?: unknown; sessions?: unknown };
    if (!data || typeof data !== "object" || data.v !== 1 || !Array.isArray(data.sessions)) {
      throw new Error("invalid sessions.json schema (expected {v: 1, sessions: []})");
    }
    lastLoadStatus = "ok";
    lastLoadError = null;
    return importPlaygrounds(data.sessions as PlaygroundRecord[]);
  } catch (e) {
    const msg = (e as Error).message;
    lastLoadStatus = "corrupt";
    lastLoadError = msg;
    console.error(`could not load sessions file (${msg}); starting empty — reconciler will refuse to destroy workspaces`);
    try {
      copyFileSync(f, `${f}.corrupt.${Date.now()}`);
    } catch {
      /* best effort backup */
    }
    return 0;
  }
}

/** Flush periodically and on SIGTERM/SIGINT. Returns a stop function (tests). */
export function startSessionPersistence(everyMs = 5000): () => void {
  const flush = () => {
    flushSessions();
  };
  const t = setInterval(flush, everyMs);
  const onSignal = () => {
    flush();
    process.exit(0);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  return () => {
    clearInterval(t);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  };
}
