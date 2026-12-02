import { normalizeCwd } from "./edits";

export interface WorkspaceEntry {
  path: string;
  type: "file" | "dir";
}

export type CommandSource = "skill" | "command" | "builtin";

export interface PaletteCommand {
  name: string;
  description: string;
  source: CommandSource;
}

export interface MentionTrigger {
  kind: "mention";
  start: number;
  end: number;
  query: string;
}

export interface SlashTrigger {
  kind: "slash";
  start: number;
  end: number;
  query: string;
}

export type ComposerTrigger = MentionTrigger | SlashTrigger;

export interface MentionItem {
  path: string;
  relativePath: string;
  type: "file" | "dir";
  insideCwd: boolean;
}

export const DEFAULT_COMMANDS: PaletteCommand[] = [
  { name: "new", description: "Start a new conversation", source: "builtin" },
  { name: "clear", description: "Clear the current conversation and start fresh", source: "builtin" },
  { name: "compact", description: "Summarize conversation to free up context window", source: "builtin" },
  { name: "init", description: "Create or update AGENTS.md for this workspace", source: "builtin" },
  { name: "review", description: "Review recent workspace changes for issues and improvements", source: "builtin" },
  { name: "help", description: "Ask the agent what it can help with in this workspace", source: "builtin" },
];

const MENTION_PREFIX_OK = /^[\s(\[{"'`,:]$/;

/**
 * Detect whether the cursor is currently inside an `@` mention or a line-start `/` command trigger.
 */
export function detectComposerTrigger(text: string, cursor: number): ComposerTrigger | null {
  const pos = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, pos);

  // 1. `/` trigger at the start of the composer or start of the current line.
  const lineStart = before.lastIndexOf("\n") + 1;
  const linePrefix = before.slice(lineStart);
  const slashMatch = linePrefix.match(/^([ \t]*)\/([^\s]*)$/);
  if (slashMatch) {
    const start = lineStart + slashMatch[1]!.length;
    return { kind: "slash", start, end: pos, query: slashMatch[2]! };
  }

  // 2. `@` trigger anywhere as a standalone token (never inside email addresses like user@example.com).
  let tokenStart = pos;
  while (tokenStart > 0 && !/\s/.test(before[tokenStart - 1]!)) {
    tokenStart--;
  }
  const token = before.slice(tokenStart);
  const atOffset = token.indexOf("@");
  if (atOffset !== -1) {
    const start = tokenStart + atOffset;
    const prevChar = start > 0 ? before[start - 1]! : "";
    if (!prevChar || MENTION_PREFIX_OK.test(prevChar)) {
      return { kind: "mention", start, end: pos, query: before.slice(start + 1) };
    }
  }

  return null;
}

/**
 * Resolve a workspace-root-relative entry path against the active context directory `cwd`.
 */
export function toRelativeMentionPath(workspacePath: string, cwd: string, type: "file" | "dir" = "file"): string {
  const cleanTarget = workspacePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const cleanCwd = normalizeCwd(cwd);

  let rel: string;
  if (!cleanCwd) {
    rel = cleanTarget || ".";
  } else if (!cleanTarget) {
    const depth = cleanCwd.split("/").length;
    rel = Array(depth).fill("..").join("/");
  } else if (cleanTarget === cleanCwd) {
    rel = ".";
  } else if (cleanTarget.startsWith(`${cleanCwd}/`)) {
    rel = cleanTarget.slice(cleanCwd.length + 1);
  } else {
    const fromParts = cleanCwd.split("/");
    const toParts = cleanTarget.split("/");
    let common = 0;
    while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
      common++;
    }
    const ups = Array(fromParts.length - common).fill("..");
    const downs = toParts.slice(common);
    rel = [...ups, ...downs].join("/") || ".";
  }

  if (type === "dir" && !rel.endsWith("/")) {
    return `${rel}/`;
  }
  return rel;
}

/**
 * Case-insensitive fuzzy subsequence score. Returns null when `query` is not a subsequence of `target`.
 */
export function fuzzyScore(query: string, target: string): number | null {
  const q = query.trim().toLowerCase();
  const t = target.toLowerCase();
  if (!q) return 1;
  if (t === q) return 10_000;

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  let firstMatch = -1;

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      if (firstMatch === -1) firstMatch = ti;
      consecutive++;
      const prev = ti > 0 ? t[ti - 1]! : "";
      const isBoundary = ti === 0 || prev === "/" || prev === "-" || prev === "_" || prev === "." || prev === " ";
      score += 10 + consecutive * 6 + (isBoundary ? 14 : 0);
      qi++;
    } else {
      consecutive = 0;
    }
  }

  if (qi < q.length) return null;
  if (t.startsWith(q)) score += 120;
  if (firstMatch >= 0) score -= firstMatch * 0.5;
  score -= t.length * 0.15;
  return score;
}

function baseNameOf(p: string): string {
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx === -1 ? clean : clean.slice(idx + 1);
}

/**
 * Filter and rank workspace files & folders for `@` autocomplete, resolving paths relative to `cwd`.
 */
export function filterMentions(
  entries: WorkspaceEntry[],
  query: string,
  cwd: string,
  limit = 12,
): MentionItem[] {
  const q = query.trim();
  const scored: { item: MentionItem; score: number }[] = [];

  for (const ent of entries) {
    const cleanPath = ent.path.replace(/^\/+|\/+$/g, "");
    if (!cleanPath) continue;
    const relativePath = toRelativeMentionPath(cleanPath, cwd, ent.type);
    const insideCwd = !relativePath.startsWith("../");
    const relScore = fuzzyScore(q, relativePath);
    const baseScore = fuzzyScore(q, baseNameOf(cleanPath));
    const best = relScore !== null && baseScore !== null
      ? Math.max(relScore, baseScore + 8)
      : (relScore ?? (baseScore !== null ? baseScore + 8 : null));
    if (best === null) continue;

    // Prefer entries inside the active context directory when scores are close.
    const total = best + (insideCwd ? 40 : 0) + (ent.type === "file" ? 2 : 0);
    scored.push({
      item: { path: cleanPath, relativePath, type: ent.type, insideCwd },
      score: total,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.item.insideCwd !== b.item.insideCwd) return a.item.insideCwd ? -1 : 1;
    return a.item.relativePath.localeCompare(b.item.relativePath);
  });

  return scored.slice(0, limit).map((s) => s.item);
}

/**
 * Filter and rank skills & commands for `/` palette autocomplete.
 */
export function filterCommands(
  commands: PaletteCommand[],
  query: string,
  limit = 12,
): PaletteCommand[] {
  const q = query.trim();
  const scored: { cmd: PaletteCommand; score: number }[] = [];

  for (const cmd of commands) {
    const nameScore = fuzzyScore(q, cmd.name);
    const descScore = q ? fuzzyScore(q, cmd.description) : null;
    if (nameScore === null && descScore === null) continue;
    const best = nameScore !== null ? nameScore + 50 : descScore! * 0.4;
    scored.push({ cmd, score: best });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.cmd.name.localeCompare(b.cmd.name);
  });

  return scored.slice(0, limit).map((s) => s.cmd);
}

/**
 * Insert the selected relative `@` mention into the composer text and return updated text & cursor position.
 */
export function applyMentionSelection(
  text: string,
  trigger: MentionTrigger,
  relativePath: string,
): { text: string; cursor: number } {
  const formatted = /\s/.test(relativePath) ? `@"${relativePath}"` : `@${relativePath}`;
  const after = text.slice(trigger.end);
  const needsSpace = !after || !/^\s/.test(after);
  const insertion = needsSpace ? `${formatted} ` : formatted;
  const nextText = text.slice(0, trigger.start) + insertion + after;
  return { text: nextText, cursor: trigger.start + insertion.length };
}

/**
 * Insert the selected `/` command or skill into the composer text and return updated text & cursor position.
 */
export function applyCommandSelection(
  text: string,
  trigger: SlashTrigger,
  commandName: string,
): { text: string; cursor: number } {
  const cleanName = commandName.trim().replace(/^\/+/, "");
  const formatted = `/${cleanName}`;
  const after = text.slice(trigger.end);
  const needsSpace = !after || !/^\s/.test(after);
  const insertion = needsSpace ? `${formatted} ` : formatted;
  const nextText = text.slice(0, trigger.start) + insertion + after;
  return { text: nextText, cursor: trigger.start + insertion.length };
}
