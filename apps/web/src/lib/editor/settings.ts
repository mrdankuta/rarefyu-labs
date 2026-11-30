/** Editor preferences the student can change. Font size and auto-save stay owned by the lab page (shared with the terminal / existing key). */
export type IndentChoice = "auto" | "2" | "4" | "8" | "tab";
export interface EditorSettings { wrap: boolean; whitespace: boolean; indent: IndentChoice }
export const DEFAULT_SETTINGS: EditorSettings = { wrap: false, whitespace: false, indent: "auto" };
export const INDENT_CHOICES: IndentChoice[] = ["auto", "2", "4", "8", "tab"];
const KEY = "rfy_editor_settings";

export function parseSettings(raw: string | null): EditorSettings {
  const out = { ...DEFAULT_SETTINGS };
  if (!raw) return out;
  let o: unknown;
  try { o = JSON.parse(raw); } catch { return out; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return out;
  const r = o as Record<string, unknown>;
  if (typeof r.wrap === "boolean") out.wrap = r.wrap;
  if (typeof r.whitespace === "boolean") out.whitespace = r.whitespace;
  if (typeof r.indent === "string" && (INDENT_CHOICES as string[]).includes(r.indent)) out.indent = r.indent as IndentChoice;
  return out;
}

/** `strictTabs`: the file type requires tab indentation (Makefile), so the preference does not apply. */
export function resolveIndent(choice: IndentChoice, lang: { size: number; tabs: boolean }, strictTabs = false): { size: number; tabs: boolean } {
  if (strictTabs || choice === "auto") return { ...lang };
  if (choice === "tab") return { size: 4, tabs: true };
  return { size: Number(choice), tabs: false };
}

let current: EditorSettings = { ...DEFAULT_SETTINGS };
export const getSettings = (): EditorSettings => current;
export function setSettings(s: EditorSettings): void {
  current = { ...s };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* storage blocked */ }
}
export function loadSettings(): EditorSettings {
  let raw: string | null = null;
  try { raw = localStorage.getItem(KEY); } catch { /* storage blocked */ }
  current = parseSettings(raw);
  return current;
}
