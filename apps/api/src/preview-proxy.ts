import { driver } from "./drivers";
import { getPlayground } from "./playgrounds";
import { endSeatWorkspace } from "./lifecycle";
import { verifyPreview } from "./preview";
import { seatState } from "./seats";

/** Resolve a signed preview token to the in-workspace address, or a typed error. */
export async function resolvePreviewTarget(
  token: string,
): Promise<{ host: string; port: number; sessionId: string } | { error: string; status: 403 | 404 | 502 }> {
  const v = verifyPreview(token);
  if ("error" in v) return { error: v.error, status: 403 };
  const rec = getPlayground(v.sessionId);
  if (!rec || rec.status === "destroyed") return { error: "session gone — reopen the playground", status: 404 };
  // The link was minted for an earlier owner of this seat (it moved to another device since): dead.
  if ((rec.gen ?? 0) !== v.gen) return { error: "this preview link is from another device — reopen the lab", status: 403 };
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
