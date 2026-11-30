import type { PlaygroundRecord } from "./playgrounds";
import { credentialFiles, installSeatKey, type Seat } from "./seats";

/**
 * Get a rotated seat key into a workspace that already exists, by the same two steps that put the ORIGINAL key there
 * (app.ts claim path): the legacy auth.json + opencode.json files (`credentialFiles`), then OpenCode 2.x's own credential
 * store through `opencode auth import` (`installSeatKey`, here in replace mode: a stored credential id is otherwise
 * skipped as "already present", so the old key would stay). The chat's agent server keeps its credentials in memory, so a
 * running one is stopped; it restarts on the next chat use and reads the new key from the store.
 *
 * Outcomes: "live" (the running workspace has the new key), "next-start" (it could not be reached or is asleep: it is
 * flagged `keyStale` and the wake path in app.ts calls this again; a destroyed workspace needs nothing).
 * The key is never logged and never in a returned value.
 */
export interface RotateDeps {
  injectCredentials(id: string, files: { path: string; content: string }[]): Promise<void>;
  run(id: string, cmd: string, o?: { timeoutMs?: number; stdin?: string }): Promise<{ exitCode: number; stderr: string }>;
  stopAgentServer(id: string): Promise<void>;
}
export type Applied = "live" | "next-start";

export async function applySeatKeyToWorkspace(d: RotateDeps, rec: PlaygroundRecord, seat: Pick<Seat, "key">, forgetAgent?: (id: string) => void): Promise<Applied> {
  if (rec.status === "destroyed") return "next-start";
  if (rec.status === "sleeping") { rec.keyStale = true; return "next-start"; }
  try {
    await d.injectCredentials(rec.id, credentialFiles(seat as Seat));
    const ok = await installSeatKey(d, rec.id, seat, { replace: true });
    if (!ok) { rec.keyStale = true; return "next-start"; }
    await d.stopAgentServer(rec.id).catch(() => {}); // a running chat server holds the old key in memory
    forgetAgent?.(rec.id);
    delete rec.keyStale;
    return "live";
  } catch (err) {
    console.warn(`seat key rotation for ${rec.id} failed: ${(err as Error).name}`); // never the message: could echo the input
    rec.keyStale = true;
    return "next-start";
  }
}
