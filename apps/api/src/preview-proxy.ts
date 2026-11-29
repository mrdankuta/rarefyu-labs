import { driver } from "./drivers";
import { getPlayground } from "./playgrounds";
import { endSeatWorkspace } from "./lifecycle";
import { verifyPreview } from "./preview";
import { previewOriginConfig, workspaceLabel } from "./preview-origin";
import { seatState } from "./seats";

/** Resolve a signed preview token to the in-workspace address, or a typed error. */
export async function resolvePreviewTarget(
  token: string,
  /** The request's Host: with a separate preview origin, the host label must name the token's workspace. */
  host?: string | null,
): Promise<{ host: string; port: number; sessionId: string } | { error: string; status: 403 | 404 | 502 }> {
  const cfg = previewOriginConfig();
  // On a preview host a bad, expired or foreign link is simply "not found": the host reveals nothing about which it was.
  const denied = cfg ? 404 : 403;
  const v = verifyPreview(token);
  if ("error" in v) return { error: v.error, status: denied };
  if (cfg) {
    const m = cfg.classify(host);
    if (!m || (cfg.mode === "per-workspace" && m.label !== workspaceLabel(v.sessionId))) return { error: "not found", status: 404 };
  }
  const rec = getPlayground(v.sessionId);
  if (!rec || rec.status === "destroyed") return { error: "session gone — reopen the playground", status: 404 };
  // The link was minted for an earlier owner of this seat (it moved to another device since): dead.
  if ((rec.gen ?? 0) !== v.gen) return { error: "this preview link is from another device — reopen the lab", status: denied };
  if (rec.seatId) {
    let st: Awaited<ReturnType<typeof seatState>>;
    try {
      st = await seatState(rec.seatId);
    } catch {
      return { error: "the class service is unreachable right now", status: 502 };
    }
    if (st !== "active") {
      void endSeatWorkspace(rec.id, st === "expired" ? "expired" : "revoked");
      return { error: "session gone — the class seat ended", status: 404 };
    }
  }
  try {
    const a = await driver.address(v.sessionId, v.port);
    return { host: a.host, port: a.port, sessionId: v.sessionId };
  } catch {
    return { error: "workspace is not reachable", status: 502 };
  }
}
