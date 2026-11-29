import type { PlaygroundRecord } from "./playgrounds";

/**
 * Recently ended workspaces, for the admin table's "include ended" switch (#72).
 *
 * Memory only: the list vanishes when the API restarts (history in durable storage is a separate spec). It is capped at
 * MAX_ENDED entries; the oldest ended one is evicted first. An entry is added the first time a workspace is seen
 * destroyed (expiry sweep, kill switch, seat revoke/expire, admin or owner destroy, reconciler "lost"), so recording
 * twice is harmless. It holds the same record object the session store holds: nothing is copied, and nothing here is
 * ever sent to a client directly (admin-workspaces.ts projects an explicit field allowlist).
 */
export const MAX_ENDED = 200;

const ended = new Map<string, { rec: PlaygroundRecord; endedAt: number }>(); // insertion order = ended order

export function recordEnded(rec: PlaygroundRecord, now = Date.now()): void {
  if (ended.has(rec.id)) return;
  ended.set(rec.id, { rec, endedAt: now });
  while (ended.size > MAX_ENDED) ended.delete(ended.keys().next().value as string);
}

export const listEnded = () => [...ended.values()];
export const clearEnded = () => ended.clear();
