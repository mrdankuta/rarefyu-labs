/** Pure helpers for admin actions and the audit panel (#76): the destroy call, its failure messages, audit display. */

export type DestroyOutcome =
  | { ok: true; already: boolean }
  | { ok: false; kind: "signin" | "forbidden" | "limited" | "missing" | "server" | "network"; message: string };

/** Fired on `document` after an admin action succeeded, so the table and the audit panel refetch (no optimistic edits). */
export const ADMIN_CHANGED = "rfy-admin-changed";
export const notifyAdminChanged = () => document.dispatchEvent(new CustomEvent(ADMIN_CHANGED));

/** POST /api/dash/workspaces/:id/destroy with the browser's cookie. Never throws: every failure is a described outcome. */
export async function destroyWorkspace(id: string, f: typeof fetch = fetch): Promise<DestroyOutcome> {
  let res: Response;
  try {
    res = await f(`/api/dash/workspaces/${encodeURIComponent(id)}/destroy`, { method: "POST", headers: { accept: "application/json" }, cache: "no-store" });
  } catch {
    return { ok: false, kind: "network", message: "Could not reach the server. Nothing was changed that we know of; check the table and try again." };
  }
  if (res.ok) {
    const b = (await res.json().catch(() => ({}))) as { already?: boolean };
    return { ok: true, already: b.already === true };
  }
  if (res.status === 401) return { ok: false, kind: "signin", message: "Your session ended. Sign in again." };
  if (res.status === 403) return { ok: false, kind: "forbidden", message: "Refused (403). This account may no longer be an administrator, or the page was opened from another site." };
  if (res.status === 500 && (await res.json().catch(() => ({})) as { code?: string }).code === "audit_unavailable") return { ok: false, kind: "server", message: "The audit log could not be written, so nothing was destroyed. Check disk space on the data volume." };
  if (res.status === 404) return { ok: false, kind: "missing", message: "This server has no record of that workspace (it may have been cleared by an API restart)." };
  if (res.status === 429) {
    const s = Number(res.headers.get("retry-after"));
    return { ok: false, kind: "limited", message: `Too many requests. ${Number.isFinite(s) && s > 0 ? `Try again in ${Math.ceil(s)} seconds.` : "Wait a moment and try again."}` };
  }
  return { ok: false, kind: "server", message: `The server answered ${res.status}. The workspace may still be running; check the table and try again.` };
}

export interface AuditRow {
  id: string;
  at: string;
  actor: string;
  actorEmail: string | null;
  action: string;
  workspaceId: string | null;
  seatId: string | null;
  detail: Record<string, string | number | boolean>;
}
export interface AuditResponse { entries: AuditRow[]; next: string | null; limit: number }

/** "just now", "5 min ago", "3 h ago", "2 d ago". The panel also shows the absolute time as a tooltip. */
export function relTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  const s = Math.round((now - t) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

/** Who did it, as shown: an admin's email, the operator token, or the raw id when no email was recorded. */
export const actorLabel = (e: Pick<AuditRow, "actor" | "actorEmail">) => (e.actor === "token" ? "operator token" : (e.actorEmail ?? e.actor));

/** What happened, in a few words: the allowlisted detail as `key: value`, result first. */
export function resultLabel(d: AuditRow["detail"]): string {
  const keys = Object.keys(d).sort((a, b) => (a === "result" ? -1 : b === "result" ? 1 : 0));
  return keys.map((k) => (k === "result" ? String(d[k]) : `${k}: ${d[k]}`)).join(" · ") || "—";
}
