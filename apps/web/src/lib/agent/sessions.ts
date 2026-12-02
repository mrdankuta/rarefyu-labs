import type { SessionInfo } from "./api";

/** True when a session is a primary conversation rather than a subagent child session. */
export function isTopLevelSession(s: SessionInfo): boolean {
  return !(s.parentID ?? s.parentId);
}

/** Filter out child subagent sessions and sort newest-first by updated (falling back to created) timestamp. */
export function filterTopLevelSessions(sessions: SessionInfo[]): SessionInfo[] {
  return sessions
    .filter(isTopLevelSession)
    .slice()
    .sort((a, b) => (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0));
}

/** Display title for a session, falling back to a plain label when untitled. */
export function sessionDisplayTitle(s: Pick<SessionInfo, "title"> | undefined | null): string {
  const t = typeof s?.title === "string" ? s.title.trim() : "";
  return t || "Untitled conversation";
}

/** Compact relative timestamp (e.g. "Just now", "5m ago", "2h ago", "3d ago", or "Dec 2"). */
export function formatRelativeTime(ms: number | undefined, now = Date.now()): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 45) return "Just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
