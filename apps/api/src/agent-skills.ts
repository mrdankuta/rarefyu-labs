import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export type CommandSource = "skill" | "command" | "builtin";

export interface PaletteCommand {
  name: string;
  description: string;
  source: CommandSource;
}

export const BUILTIN_COMMANDS: PaletteCommand[] = [
  { name: "new", description: "Start a new conversation", source: "builtin" },
  { name: "clear", description: "Clear the current conversation and start fresh", source: "builtin" },
  { name: "compact", description: "Summarize conversation to free up context window", source: "builtin" },
  { name: "init", description: "Create or update AGENTS.md for this workspace", source: "builtin" },
  { name: "review", description: "Review recent workspace changes for issues and improvements", source: "builtin" },
  { name: "help", description: "Ask the agent what it can help with in this workspace", source: "builtin" },
];

const MAX_SKILLS = 100;
const MAX_SKILL_BYTES = 4096;
const MAX_DESCRIPTION_LEN = 240;
const SAFE_COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

export function normalizeCommandName(raw: unknown, fallback = ""): string | null {
  if (typeof raw !== "string") return fallback && SAFE_COMMAND_NAME.test(fallback) ? fallback : null;
  const trimmed = raw.trim().replace(/^\/+/, "");
  const cand = trimmed || fallback.trim().replace(/^\/+/, "");
  if (!cand || cand.includes("..") || !SAFE_COMMAND_NAME.test(cand)) return null;
  return cand;
}

function normalizeDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_DESCRIPTION_LEN) return clean;
  return `${clean.slice(0, MAX_DESCRIPTION_LEN - 1)}…`;
}

function unquoteYaml(val: string): string {
  const s = val.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

/**
 * Parse YAML frontmatter from a SKILL.md header without external dependencies.
 * Supports single-line values, quoted strings, and block scalars (`>`, `>-`, `|`, `|-`).
 */
export function parseSkillFrontmatter(content: string, fallbackName: string): { name: string; description: string } | null {
  const safeFallback = normalizeCommandName(fallbackName);
  const text = content.replace(/\r\n/g, "\n");
  const match = text.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) {
    return safeFallback ? { name: safeFallback, description: "" } : null;
  }

  const lines = match[1]!.split("\n");
  const fields: Record<string, string> = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const rawVal = kv[2]!.trim();

    if (/^[>|][-+]?$/.test(rawVal)) {
      const blockLines: string[] = [];
      let baseIndent = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const next = lines[j]!;
        if (!next.trim()) {
          blockLines.push("");
          i = j;
          continue;
        }
        const indent = next.search(/\S/);
        if (indent <= 0) break;
        if (baseIndent === -1) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(next.slice(baseIndent));
        i = j;
      }
      fields[key] = blockLines.join(" ").trim();
    } else {
      fields[key] = unquoteYaml(rawVal);
    }
  }

  const name = normalizeCommandName(fields.name, safeFallback ?? "");
  if (!name) return null;
  return {
    name,
    description: normalizeDescription(fields.description),
  };
}

/**
 * Scan a directory of installed skills (`<dir>/<skill-name>/SKILL.md`), reading at most 4KB per file.
 */
export async function scanSkillsDir(dir: string): Promise<PaletteCommand[]> {
  if (!dir) return [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: PaletteCommand[] = [];
  for (const ent of entries) {
    if (out.length >= MAX_SKILLS) break;
    if (ent.name.startsWith(".")) continue;
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const skillFile = join(dir, ent.name, "SKILL.md");
    try {
      const buf = await readFile(skillFile);
      const head = buf.subarray(0, MAX_SKILL_BYTES).toString("utf8");
      const parsed = parseSkillFrontmatter(head, ent.name);
      if (parsed) {
        out.push({ name: parsed.name, description: parsed.description, source: "skill" });
      }
    } catch {
      // Ignore unreadable or missing SKILL.md
    }
  }
  return out;
}

/**
 * Parse OpenCode `/api/command` responses (`{ data: [...] }` or `[...]`).
 */
export function parseUpstreamCommands(body: unknown): PaletteCommand[] {
  const list = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : [];

  const out: PaletteCommand[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = normalizeCommandName(rec.name ?? rec.id);
    if (!name) continue;
    out.push({
      name,
      description: normalizeDescription(rec.description ?? rec.summary ?? ""),
      source: "command",
    });
  }
  return out;
}

/**
 * Merge upstream commands, installed skills, and built-in commands.
 * Precedence: command > skill > builtin, preserving a non-empty description when higher priority lacks one.
 */
export function mergeCommands(
  upstream: PaletteCommand[],
  skills: PaletteCommand[],
  builtins: PaletteCommand[] = BUILTIN_COMMANDS,
): PaletteCommand[] {
  const byName = new Map<string, PaletteCommand>();
  const rank: Record<CommandSource, number> = { builtin: 1, skill: 2, command: 3 };

  for (const item of [...builtins, ...skills, ...upstream]) {
    const name = normalizeCommandName(item.name);
    if (!name) continue;
    const key = name.toLowerCase();
    const desc = normalizeDescription(item.description);
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, { name, description: desc, source: item.source });
      continue;
    }
    if (rank[item.source] >= rank[existing.source]) {
      byName.set(key, {
        name,
        description: desc || existing.description,
        source: item.source,
      });
    } else if (!existing.description && desc) {
      byName.set(key, { ...existing, description: desc });
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}
