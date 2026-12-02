import { normalizeCwd } from "./edits";

// Latest chat session id and context directory per workspace, in localStorage (try/catch: private mode / blocked storage must not break chat).
export const sessionKey = (workspaceId: string) => `rfy_chat_session:${workspaceId}`;
export const cwdKey = (workspaceId: string) => `rfy_chat_cwd:${workspaceId}`;

type S = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const def = (): S | undefined => { try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; } };

export function readSessionId(ws: string, s: S | undefined = def()): string | null {
  try { const v = s?.getItem(sessionKey(ws)); return v && /^ses_[\w-]+$/.test(v) ? v : null; } catch { return null; }
}
export function writeSessionId(ws: string, id: string | null, s: S | undefined = def()) {
  try { if (id) s?.setItem(sessionKey(ws), id); else s?.removeItem(sessionKey(ws)); } catch { /* storage blocked */ }
}

export function readCwd(ws: string, s: S | undefined = def()): string {
  try { return normalizeCwd(s?.getItem(cwdKey(ws))); } catch { return ""; }
}
export function writeCwd(ws: string, cwd: string | null, s: S | undefined = def()) {
  try {
    const clean = normalizeCwd(cwd);
    if (clean) s?.setItem(cwdKey(ws), clean);
    else s?.removeItem(cwdKey(ws));
  } catch { /* storage blocked */ }
}
