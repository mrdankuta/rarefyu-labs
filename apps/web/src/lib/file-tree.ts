/** Pure path / move / selection / keyboard logic for the lab file explorer (FileTree.svelte). No DOM, no fetch. */

export interface TreeEntry { path: string; type: "file" | "dir"; size: number; mtime: number; collapsed?: boolean }
export interface Row { e: TreeEntry; depth: number }
export interface Move { from: string; to: string }

export const MAX_NAME_PATH = 1024;
export const MAX_SEGMENT = 255;
export const MAX_DEPTH = 16;

export const parentOf = (p: string) => { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); };
export const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
/** True when `p` is `anc` or lives under it. The workspace root ("") contains everything. */
export const isSameOrDescendant = (p: string, anc: string) => anc === "" || p === anc || p.startsWith(`${anc}/`);

// eslint-disable-next-line no-control-regex
const CTRL = /[\x00-\x1f\x7f\\]/;

/**
 * Validate what the student typed for a new entry (or a rename, with `single`). Nested names ("a/b/c.txt") are fine;
 * traversal, dot segments, empty parts, backslashes, control characters and absurd lengths are not.
 * This is UX only: the API validates again and is the real gate.
 */
export function normalizeEntryName(input: string, opts: { single?: boolean } = {}): { ok: true; name: string } | { ok: false; error: string } {
  const name = input.trim().replace(/^\/+|\/+$/g, "");
  if (!name) return { ok: false, error: "type a name" };
  if (name.length > MAX_NAME_PATH) return { ok: false, error: "that path is too long" };
  if (CTRL.test(name)) return { ok: false, error: "that name has characters that are not allowed" };
  const parts = name.split("/");
  if (opts.single && parts.length > 1) return { ok: false, error: "a name cannot contain /. To move it, drag it onto a folder or use Move to…" };
  if (parts.length > MAX_DEPTH) return { ok: false, error: "folders nested too deeply" };
  for (const p of parts) {
    if (p === "" ) return { ok: false, error: "empty folder name in the path" };
    if (p === "." || p === "..") return { ok: false, error: "“.” and “..” are not allowed in a name" };
    if (p.length > MAX_SEGMENT) return { ok: false, error: "a name is too long" };
  }
  return { ok: true, name };
}

const cmp = (a: TreeEntry, b: TreeEntry) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "dir" ? -1 : 1);

/** Visible rows: folders first, then files, descending only into expanded (and not "collapsed"/heavy) folders. */
export function buildRows(entries: TreeEntry[], expanded: Set<string>): Row[] {
  const kids = new Map<string, TreeEntry[]>();
  for (const e of entries) {
    const p = parentOf(e.path);
    const l = kids.get(p);
    if (l) l.push(e); else kids.set(p, [e]);
  }
  const out: Row[] = [];
  const walk = (p: string, depth: number) => {
    for (const e of [...(kids.get(p) ?? [])].sort(cmp)) {
      out.push({ e, depth });
      if (e.type === "dir" && expanded.has(e.path) && !e.collapsed) walk(e.path, depth + 1);
    }
  };
  walk("", 0);
  return out;
}

const badPath = (p: string, allowEmpty: boolean) =>
  (!allowEmpty && !p) || p.startsWith("/") || CTRL.test(p) || p.split("/").some((s) => (s === "" && p !== "") || s === "." || s === "..");

/**
 * Plan moving `sources` into folder `destDir` (workspace-relative; "" = root). Pure: it only reads `entries`.
 * Never plans an overwrite, a folder into itself/its descendant, or a path outside the workspace. A source whose
 * ancestor is also selected rides along with the ancestor. Same-parent drops are silent no-ops.
 */
export function planMove(sources: string[], destDir: string, entries: TreeEntry[]): { moves: Move[]; problems: string[] } {
  const moves: Move[] = [];
  const problems: string[] = [];
  if (badPath(destDir, true)) return { moves, problems: ["not a valid destination"] };
  const byPath = new Map(entries.map((e) => [e.path, e]));
  if (destDir && byPath.get(destDir)?.type === "file") return { moves, problems: ["destination is a file, not a folder"] };
  const uniq = [...new Set(sources)];
  const top = uniq.filter((s) => !uniq.some((o) => o !== s && o && s.startsWith(`${o}/`)));
  const taken = new Set<string>();
  for (const from of top) {
    if (badPath(from, false)) { problems.push(`“${from || "(empty)"}” is not a valid path`); continue; }
    const src = byPath.get(from);
    if (!src) { problems.push(`“${baseName(from)}” no longer exists`); continue; }
    if (src.type === "dir" && isSameOrDescendant(destDir, from)) { problems.push(`cannot move “${baseName(from)}” into itself`); continue; }
    if (parentOf(from) === destDir) continue;
    const to = joinPath(destDir, baseName(from));
    if (byPath.has(to) || taken.has(to)) { problems.push(`${destDir ? `“${destDir}”` : "the workspace root"} already has “${baseName(from)}”, so it was not moved`); continue; }
    taken.add(to);
    moves.push({ from, to });
  }
  return { moves, problems };
}

/** Where a path ends up after `moves` (a moved folder carries its descendants). Longest matching source wins. */
export function remapPath(p: string, moves: Move[]): string {
  let best: Move | null = null;
  for (const m of moves) if ((p === m.from || p.startsWith(`${m.from}/`)) && (!best || m.from.length > best.from.length)) best = m;
  return best ? best.to + p.slice(best.from.length) : p;
}
export const remapSet = (s: Set<string>, moves: Move[]) => new Set([...s].map((p) => remapPath(p, moves)));

export interface Sel { sel: Set<string>; anchor: string | null }
/** Explorer click semantics: plain = just this; Ctrl/Cmd = toggle; Shift = visible range from the anchor. */
export function selectClick(cur: Sel, path: string, mods: { ctrl?: boolean; shift?: boolean }, visible: string[]): Sel {
  if (mods.shift && cur.anchor && visible.includes(cur.anchor) && visible.includes(path)) {
    const a = visible.indexOf(cur.anchor), b = visible.indexOf(path);
    return { sel: new Set(visible.slice(Math.min(a, b), Math.max(a, b) + 1)), anchor: cur.anchor };
  }
  if (mods.ctrl) {
    const n = new Set(cur.sel);
    if (n.has(path)) n.delete(path); else n.add(path);
    return { sel: n, anchor: path };
  }
  return { sel: new Set([path]), anchor: path };
}

/** Folder a drop on this row lands in: a folder is itself, a file is its parent, empty space is the root. */
export const targetDirFor = (e: TreeEntry | null, _path?: string) => (!e ? "" : e.type === "dir" ? e.path : parentOf(e.path));

export interface FocusAction { focus?: string; expand?: string; collapse?: string; open?: string }
/** WAI-ARIA tree keyboard model over the visible rows. Returns what the component should do; {} = nothing. */
export function nextFocus(key: string, rows: Row[], expanded: Set<string>, cur: string | null): FocusAction {
  if (!rows.length) return {};
  const i = cur ? rows.findIndex((r) => r.e.path === cur) : -1;
  const at = (n: number) => rows[Math.max(0, Math.min(rows.length - 1, n))].e.path;
  const row = i >= 0 ? rows[i] : null;
  const open = !!row && row.e.type === "dir" && expanded.has(row.e.path) && !row.e.collapsed;
  switch (key) {
    case "ArrowDown": return { focus: at(i < 0 ? 0 : i + 1) };
    case "ArrowUp": return { focus: at(i < 0 ? 0 : i - 1) };
    case "Home": return { focus: at(0) };
    case "End": return { focus: at(rows.length - 1) };
    case "ArrowRight":
      if (!row || row.e.type !== "dir" || row.e.collapsed) return {};
      return open ? (rows[i + 1] && rows[i + 1].depth > row.depth ? { focus: rows[i + 1].e.path } : {}) : { expand: row.e.path };
    case "ArrowLeft": {
      if (!row) return {};
      if (open) return { collapse: row.e.path };
      const par = parentOf(row.e.path);
      return par && rows.some((r) => r.e.path === par) ? { focus: par } : {};
    }
    case "Enter":
      if (!row) return {};
      if (row.e.type === "file") return { open: row.e.path };
      if (row.e.collapsed) return {};
      return open ? { collapse: row.e.path } : { expand: row.e.path };
    default: return {};
  }
}
