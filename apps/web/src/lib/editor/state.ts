/** Builds the CodeMirror state for one open file and keeps the pieces that must not live in the lab page:
 *  per-file language/indent/mode, lazy language loading, settings compartments, status reporting, scroll memory. */
import { Compartment, EditorState, Prec, type Extension, type StateEffect } from "@codemirror/state";
import { EditorView, ViewPlugin, placeholder, highlightTrailingWhitespace, highlightWhitespace, keymap, type ViewUpdate } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { completeAnyWord } from "@codemirror/autocomplete";
import { indentUnit } from "@codemirror/language";
import { indentWithTab, simplifySelection, temporarilySetTabFocusMode } from "@codemirror/commands";
import { gotoLine } from "@codemirror/search";
import { diagnosticCount } from "@codemirror/lint";
import { classifyFile, detectEol } from "./guard";
import { detectLanguage, indentFor, languageLabel, loadLanguage } from "./languages";
import { lintExtension, lintKindFor } from "./lint";
import { pasteReindent } from "./paste";
import { resolveIndent, type EditorSettings } from "./settings";
import { fileInfo, fileInfoFacet, type FileInfo } from "./info";

export { fileInfo, type FileInfo };

const EMPTY: Extension = [];
const langComp = new Compartment();
const indentComp = new Compartment();
const wrapComp = new Compartment();
const wsComp = new Compartment();

export const languageExtension = (id: string): Promise<Extension> => loadLanguage(id);

const indentExt = (info: Pick<FileInfo, "indent">): Extension => [indentUnit.of(info.indent.tabs ? "\t" : " ".repeat(info.indent.size)), EditorState.tabSize.of(info.indent.size)];
const wrapExt = (s: EditorSettings, mode: FileInfo["mode"]): Extension => (s.wrap && mode !== "large" ? EditorView.lineWrapping : EMPTY);
const wsExt = (s: EditorSettings): Extension => (s.whitespace ? [highlightWhitespace(), highlightTrailingWhitespace()] : highlightTrailingWhitespace());
const indentOf = (lang: string, s: EditorSettings) => resolveIndent(s.indent, indentFor(lang), lang === "makefile");

/** Starts the lazy language import the first time a view shows this state, and swaps the result in. Loaded languages are cached. */
const languageLoader = ViewPlugin.fromClass(class {
  constructor(view: EditorView) {
    const { lang } = fileInfo(view.state);
    if (lang === "text") return;
    void languageExtension(lang).then((ext) => {
      // the view may have moved to another file or been destroyed meanwhile
      if (!view.dom.isConnected || fileInfo(view.state).lang !== lang || langComp.get(view.state) !== EMPTY) return;
      view.dispatch({ effects: langComp.reconfigure(ext) });
    });
  }
});

export interface EditorStatus { line: number; col: number; lines: number; selections: number; selected: number; problems: number; info: FileInfo; langLabel: string }
export function computeStatus(state: EditorState): EditorStatus {
  const base = fileInfo(state);
  const unit = state.facet(indentUnit), tabs = unit.includes("\t"); // live values: settings can change them after the file opened
  const info: FileInfo = { ...base, indent: { size: tabs ? state.tabSize : unit.length, tabs } };
  const main = state.selection.main, line = state.doc.lineAt(main.head);
  let selected = 0;
  for (const r of state.selection.ranges) selected += r.to - r.from;
  return { line: line.number, col: main.head - line.from + 1, lines: state.doc.lines, selections: state.selection.ranges.length, selected, problems: diagnosticCount(state), info, langLabel: languageLabel(info.lang) };
}

type Listener = (s: EditorStatus) => void;
const listeners = new Set<Listener>();
export function onEditorStatus(cb: Listener, view: EditorView | null): () => void {
  listeners.add(cb);
  if (view) cb(computeStatus(view.state));
  return () => listeners.delete(cb);
}
const statusPlugin = ViewPlugin.fromClass(class {
  constructor(v: EditorView) { this.emit(v); }
  update(u: ViewUpdate) { if (u.selectionSet || u.docChanged || u.transactions.length) this.emit(u.view); }
  emit(v: EditorView) { if (listeners.size) { const s = computeStatus(v.state); for (const l of listeners) l(s); } }
});

const focusTheme = EditorView.theme({
  "&.cm-focused": { outline: "2px solid var(--accent)", outlineOffset: "-2px" },
  ".cm-trailingSpace": { backgroundColor: "color-mix(in srgb, var(--danger, #d33) 30%, transparent)" },
  ".cm-highlightSpace": { backgroundImage: "radial-gradient(circle at 50% 55%, var(--faint, #888) 12%, transparent 24%)" },
  ".cm-highlightTab": { backgroundSize: "auto 100%", backgroundPosition: "right 90%" },
});

export interface CreateOpts {
  path: string; doc: string; truncated: boolean; settings: EditorSettings;
  onSave: () => void;
  /** the page's theme compartment contents, so its theme switching keeps working */
  themeExt: Extension;
  /** extra extensions from the page (dirty tracking, autosave) */
  extra?: Extension;
}

export function createEditorState(o: CreateOpts): EditorState {
  const guard = classifyFile(o.path, o.doc, o.truncated);
  const binary = guard.mode === "binary";
  const doc = binary ? "" : o.doc;
  const first = doc.slice(0, doc.indexOf("\n") < 0 ? 200 : Math.min(doc.indexOf("\n"), 200)).replace(/\r$/, "");
  const lang = binary ? "text" : detectLanguage(o.path, first);
  const info: FileInfo = { path: o.path, lang, mode: guard.mode, reason: guard.reason, eol: binary ? "LF" : detectEol(doc), indent: indentOf(lang, o.settings) };
  const readOnly = guard.mode === "readonly" || binary;
  const light = guard.mode !== "normal"; // large, read-only and binary files skip lint and completion
  return EditorState.create({
    doc,
    extensions: [
      Prec.high(keymap.of([
        { key: "Mod-s", run: () => { o.onSave(); return true; }, preventDefault: true },
        { key: "Mod-g", run: gotoLine, preventDefault: true },
        // Esc then Tab leaves the editor instead of indenting (keyboard users and screen readers would otherwise be trapped); Ctrl-m toggles it.
        { key: "Escape", run: (v) => { temporarilySetTabFocusMode(v); return false; } },
        { key: "Escape", run: simplifySelection },
        indentWithTab,
      ])),
      basicSetup,
      fileInfoFacet.of(info),
      info.eol === "CRLF" ? EditorState.lineSeparator.of("\r\n") : [],
      EditorState.readOnly.of(readOnly),
      langComp.of(EMPTY),
      indentComp.of(indentExt(info)),
      wrapComp.of(wrapExt(o.settings, guard.mode)),
      wsComp.of(light ? EMPTY : wsExt(o.settings)),
      light ? [] : [lintExtension(lintKindFor(o.path, lang)), EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }])],
      binary ? placeholder(() => { const d = document.createElement("div"); d.textContent = "Binary file: it can't be shown or edited as text. Use the download button in the file tree to get it."; return d; }) : [],
      pasteReindent,
      languageLoader,
      statusPlugin,
      focusTheme,
      EditorView.contentAttributes.of({ "aria-label": `Code editor: ${o.path}${readOnly ? " (read only)" : ""}` }),
      o.themeExt,
      o.extra ?? [],
    ],
  });
}

export const placeholderState = (themeExt: Extension): EditorState => EditorState.create({ doc: "", extensions: [basicSetup, EditorState.readOnly.of(true), EditorView.contentAttributes.of({ "aria-label": "Code editor: no file open" }), themeExt, statusPlugin, fileInfoFacet.of({ path: "", lang: "text", mode: "normal", eol: "LF", indent: { size: 2, tabs: false } })] });

/** Re-applies the student's settings to whichever file is showing (every state picks them up when it becomes active). */
export function applySettings(view: EditorView, s: EditorSettings): void {
  const info = fileInfo(view.state);
  const next: FileInfo = { ...info, indent: indentOf(info.lang, s) };
  view.dispatch({ effects: [indentComp.reconfigure(indentExt(next)), wrapComp.reconfigure(wrapExt(s, info.mode)), wsComp.reconfigure(info.mode !== "normal" ? EMPTY : wsExt(s))] });
}

const scrolls = new WeakMap<EditorState, StateEffect<unknown>>();
/** Switch tabs: remember where the outgoing file was scrolled, show the incoming state, restore its scroll and settings. */
export function swapState(view: EditorView, next: EditorState, s: EditorSettings): void {
  scrolls.set(view.state, view.scrollSnapshot());
  view.setState(next);
  const snap = scrolls.get(next);
  const effects: StateEffect<unknown>[] = snap ? [snap] : [];
  if (fileInfo(next).path) view.dispatch({ effects });
  if (fileInfo(next).path) applySettings(view, s);
}
