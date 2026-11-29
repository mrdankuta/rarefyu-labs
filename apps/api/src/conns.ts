import { cookieOfKey, getPlayground } from "./playgrounds";

/**
 * Long-lived connections (terminal / preview / agent websockets, agent SSE streams) are checked once, when they open.
 * To make "revoked", "expired" and "opened on another device" take effect at once, every such connection registers
 * here under its workspace and the session cookie that opened it, and the lifecycle code closes them.
 */
interface Conn {
  sid: string;
  close(): void;
}
const conns = new Map<string, Set<Conn>>();

/** Register a connection that was just admitted for this workspace. Returns the unregister function. */
export function trackConn(workspaceId: string, close: () => void, sid?: string): () => void {
  const rec = getPlayground(workspaceId);
  // Admitted a moment ago by an async gate: the seat may have ended or moved since. Such a connection never stays open
  // (it would be missed by the dropConns that already ran).
  const gone = rec?.status === "destroyed";
  const movedAway = !!rec?.seatId && !!sid && cookieOfKey(rec.ownerKey) !== sid;
  if (gone || movedAway) {
    try { close(); } catch { /* already gone */ }
    return () => {};
  }
  // `sid`: the session cookie the connection was admitted under. Defaults to the workspace's current owner (only right
  // when called in the same tick as the gate check).
  const c: Conn = { sid: sid ?? (rec ? cookieOfKey(rec.ownerKey) : ""), close };
  let set = conns.get(workspaceId);
  if (!set) conns.set(workspaceId, (set = new Set()));
  set.add(c);
  return () => {
    set!.delete(c);
    if (!set!.size && conns.get(workspaceId) === set) conns.delete(workspaceId);
  };
}

/** Close every connection of a workspace, except those opened under `exceptSid` (the session that keeps access). */
export function dropConns(workspaceId: string, exceptSid?: string): number {
  const set = conns.get(workspaceId);
  if (!set) return 0;
  let n = 0;
  for (const c of [...set]) {
    if (exceptSid && c.sid === exceptSid) continue;
    set.delete(c);
    n++;
    try { c.close(); } catch { /* already gone */ }
  }
  if (!set.size) conns.delete(workspaceId);
  return n;
}
