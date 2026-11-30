/** Cheap, safe diagnostics: strict-JSON parse errors and error nodes left by the language parser. No network, no eval. */
import { ensureSyntaxTree } from "@codemirror/language";
import { linter, lintGutter, type Diagnostic } from "@codemirror/lint";
import type { EditorState, Extension } from "@codemirror/state";

export type LintKind = "json" | "syntax" | "none";
const MAX = 50;
const GRAMMAR = new Set(["javascript", "jsx", "typescript", "tsx", "python", "css", "scss", "sass", "html", "xml", "java", "cpp", "rust", "go", "php", "yaml", "sql", "json"]);

export function lintKindFor(path: string, langId: string): LintKind {
  const base = (path.split("/").pop() ?? path).toLowerCase();
  if (langId === "json") return /\.json$/.test(base) && !/^(tsconfig|jsconfig)([.-].*)?\.json$/.test(base) ? "json" : "none";
  if (langId === "html" && /\.(svelte|vue)$/.test(base)) return "none"; // template syntax is not HTML
  return GRAMMAR.has(langId) ? "syntax" : "none";
}

export function syntaxDiagnostics(state: EditorState): Diagnostic[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 100);
  if (!tree) return []; // parser has not reached the end of a big doc: stay quiet rather than guess
  const out: Diagnostic[] = [];
  const seenLines = new Set<number>();
  tree.iterate({
    enter: (n) => {
      if (out.length >= MAX) return false;
      if (!n.type.isError) return;
      const line = state.doc.lineAt(n.from);
      if (seenLines.has(line.number)) return; // one marker per line is enough to find the problem
      seenLines.add(line.number);
      const from = Math.min(n.from, state.doc.length);
      const to = Math.min(Math.max(n.to, from + 1), line.to > from ? line.to : state.doc.length);
      out.push({ from, to: Math.max(to, Math.min(from + 1, state.doc.length)), severity: "error", message: "Syntax error: check this line and the one before it for a missing bracket, quote, colon or comma." });
    },
  });
  return out;
}

export function jsonDiagnostics(state: EditorState): Diagnostic[] {
  const text = state.doc.toString();
  if (!text.trim()) return [];
  try { JSON.parse(text); return []; } catch (e) {
    const msg = (e as Error).message;
    const at = syntaxDiagnostics(state)[0]; // the parser knows where; engines word (and place) the error differently
    if (at) return [{ ...at, message: `Invalid JSON: ${msg}` }];
    const m = /position (\d+)/.exec(msg);
    const pos = Math.min(m ? Number(m[1]) : state.doc.length, state.doc.length);
    return [{ from: Math.max(0, Math.min(pos, state.doc.length - 1)), to: Math.max(pos, Math.min(state.doc.length, pos + 1)), severity: "error", message: `Invalid JSON: ${msg}` }];
  }
}

export function lintExtension(kind: LintKind): Extension {
  if (kind === "none") return [];
  return [lintGutter(), linter((v) => (kind === "json" ? jsonDiagnostics(v.state) : syntaxDiagnostics(v.state)), { delay: 600 })];
}
