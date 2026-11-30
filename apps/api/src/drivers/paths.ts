/** Resolve `rel` strictly inside `base`; throws if it escapes. Pure string logic (no fs). */
export function resolveInside(base: string, rel: string): string {
  if (rel.includes("\0")) throw new Error("invalid path");
  const abs = rel ? `${base}/${rel}` : base;
  const norm = abs
    .split("/")
    .reduce<string[]>((acc, seg) => {
      if (seg === "" || seg === ".") return acc;
      if (seg === "..") acc.pop();
      else acc.push(seg);
      return acc;
    }, [])
    .join("/");
  const full = `/${norm}`;
  if (full !== base && !full.startsWith(`${base}/`)) throw new Error("path escapes workspace");
  return full;
}

/** Home-relative path guard for credential files: no absolute paths, no "..", no empty parts. */
export function assertHomeRel(path: string) {
  if (!path || path.startsWith("/") || path.includes("\0") || path.split("/").some((p) => p === ".." || p === "" || p === "."))
    throw new Error(`invalid home-relative path: ${path}`);
}

export const MAX_DIR_PATH = 1024;
export const MAX_DIR_SEGMENT = 255;
export const MAX_DIR_DEPTH = 16;

/**
 * Strict guard for a NEW folder path (mkdir). Workspace-relative, no "..", ".", empty parts, backslashes or
 * control characters; no hidden (dot) names, since the explorer hides those and the student could not see the folder.
 * Length/depth caps keep a hostile client from building absurd trees.
 */
export function assertNewDirPath(path: string) {
  if (typeof path !== "string" || !path) throw new Error("need a folder name");
  if (path.length > MAX_DIR_PATH) throw new Error("path too long");
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\]/.test(path)) throw new Error("invalid characters in path");
  if (path.startsWith("/")) throw new Error("path must be relative to the workspace");
  const parts = path.split("/");
  if (parts.length > MAX_DIR_DEPTH) throw new Error("folders nested too deeply");
  for (const p of parts) {
    if (p === "" || p === "." || p === "..") throw new Error("invalid folder path");
    if (p.startsWith(".")) throw new Error("hidden (dot) folders are not supported here");
    if (p.length > MAX_DIR_SEGMENT) throw new Error("folder name too long");
  }
}
