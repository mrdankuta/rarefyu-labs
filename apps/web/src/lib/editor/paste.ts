/** Re-indent pasted multi-line code to the line it lands on. Only for languages where indentation is cosmetic. */
import { EditorView } from "@codemirror/view";
import { fileInfo } from "./info";

const CURLY = new Set(["javascript", "jsx", "typescript", "tsx", "css", "scss", "sass", "html", "xml", "json", "java", "cpp", "rust", "go", "php", "sql"]);
export const reindentsOnPaste = (lang: string) => CURLY.has(lang);

const lead = (s: string) => /^[ \t]*/.exec(s)![0].length;

/** `base` is the destination line's leading whitespace. Output always uses "\n". */
export function reindentPaste(text: string, base: string): string {
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return text;
  const min = Math.min(...lines.filter((l) => l.trim()).map(lead));
  return lines.map((l, i) => (i === 0 ? l.trimStart() : l.trim() ? base + l.slice(min) : "")).join("\n");
}

export const pasteReindent = EditorView.domEventHandlers({
  paste(e, view) {
    const info = fileInfo(view.state);
    if (info.mode !== "normal" || !reindentsOnPaste(info.lang)) return false;
    const sel = view.state.selection;
    if (sel.ranges.length !== 1) return false;
    const text = e.clipboardData?.getData("text/plain");
    if (!text || !/\r?\n/.test(text)) return false;
    const r = sel.main, line = view.state.doc.lineAt(r.from);
    const before = line.text.slice(0, r.from - line.from);
    if (before.trim()) return false; // pasting mid-line: leave it exactly as copied
    const out = reindentPaste(text, before).split("\n").join(view.state.lineBreak);
    e.preventDefault();
    view.dispatch(view.state.replaceSelection(out), { userEvent: "input.paste", scrollIntoView: true });
    return true;
  },
});
