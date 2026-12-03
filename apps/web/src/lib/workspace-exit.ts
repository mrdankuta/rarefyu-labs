export interface ExitCopy {
  buttonLabel: string;
  leaveTitle: string;
  leaveDesc: string;
  hibernateTitle: string;
  hibernateDesc: string;
  deleteMenuLabel: string;
  deleteDialogTitle: string;
  deleteDialogWarning: string;
  deleteConfirmButton: string;
}

/** Returns true only when the user typed "DELETE" (case-insensitive, trimmed). */
export function isDeleteConfirmationValid(input: string): boolean {
  return input.trim().toUpperCase() === "DELETE";
}

/** Copy for the Leave / Hibernate menu and permanent deletion confirmation dialog. */
export function exitCopy(isSeat: boolean): ExitCopy {
  return {
    buttonLabel: "Leave / Hibernate ▾",
    leaveTitle: "Leave workspace",
    leaveDesc: isSeat
      ? "Return to the home page. Your workspace stays running and you can re-enter your class code anytime."
      : "Return to the home page. Your playground stays running until its timer expires.",
    hibernateTitle: "Hibernate & leave",
    hibernateDesc: isSeat
      ? "Pause the container to save resources. Your home volume and all files stay intact — re-enter your class code to resume."
      : "Pause the container while keeping your files intact until its timer expires.",
    deleteMenuLabel: "Delete workspace permanently…",
    deleteDialogTitle: "Permanently delete this workspace?",
    deleteDialogWarning: isSeat
      ? "This permanently deletes the container, your home volume, and all files inside this workspace. Re-entering your class code later will start a brand-new empty workspace. This cannot be undone."
      : "This permanently deletes the container, your home volume, and all files inside this workspace. This cannot be undone.",
    deleteConfirmButton: "Delete permanently",
  };
}

export type ExitActionResult = { ok: true } | { ok: false; error: string };

async function readError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.trim()) return body.error;
  } catch {
    /* ignore non-JSON body */
  }
  return `${fallback} (HTTP ${res.status})`;
}

/** Pause the workspace container without deleting its home volume or files. */
export async function hibernateWorkspace(
  api: string,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ExitActionResult> {
  try {
    const res = await fetchImpl(`${api}/api/playgrounds/${id}/hibernate`, { method: "POST" });
    if (!res.ok) return { ok: false, error: await readError(res, "Could not hibernate workspace") };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Could not reach the server (${(e as Error).message}).` };
  }
}

/** Returns true when an HTTP status indicates the workspace no longer exists. */
export function isWorkspaceGoneStatus(status: number): boolean {
  return status === 404 || status === 410;
}

/** Permanently destroy the workspace container, home volume, and all files. */
export async function deleteWorkspacePermanently(
  api: string,
  id: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ExitActionResult> {
  try {
    const res = await fetchImpl(`${api}/api/playgrounds/${id}`, { method: "DELETE" });
    if (res.ok || isWorkspaceGoneStatus(res.status)) return { ok: true };
    return { ok: false, error: await readError(res, "Could not delete workspace") };
  } catch (e) {
    return { ok: false, error: `Could not reach the server (${(e as Error).message}).` };
  }
}
