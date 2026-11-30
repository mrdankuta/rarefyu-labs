import { describe, expect, test } from "bun:test";
import { EditorSelection } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import { createEditorState, fileInfo, computeStatus, languageExtension } from "./state";
import { DEFAULT_SETTINGS } from "./settings";

const mk = (path: string, doc: string, o: { truncated?: boolean; settings?: Partial<typeof DEFAULT_SETTINGS> } = {}) =>
  createEditorState({ path, doc, truncated: o.truncated ?? false, settings: { ...DEFAULT_SETTINGS, ...o.settings }, onSave: () => {}, themeExt: [] });

describe("createEditorState", () => {
  test("records language, mode and eol for the status bar", () => {
    const i = fileInfo(mk("a.py", "x = 1\n"));
    expect(i).toMatchObject({ path: "a.py", lang: "python", mode: "normal", eol: "LF" });
  });
  test("indent unit follows the language: 4 for python, 2 for js", () => {
    expect(mk("a.py", "").facet(indentUnit)).toBe("    ");
    expect(mk("a.js", "").facet(indentUnit)).toBe("  ");
    expect(mk("main.go", "").facet(indentUnit)).toBe("\t");
  });
  test("user indent choice overrides auto", () => expect(mk("a.py", "", { settings: { indent: "2" } }).facet(indentUnit)).toBe("  "));
  test("detects shebang for extensionless files", () => expect(fileInfo(mk("bin/run", "#!/bin/bash\necho\n")).lang).toBe("shell"));
  test("truncated and huge files are read-only", () => {
    expect(mk("big.txt", "x", { truncated: true }).readOnly).toBe(true);
    expect(mk("a.txt", "x".repeat(1_000_001)).readOnly).toBe(true);
    expect(mk("a.txt", "x").readOnly).toBe(false);
  });
  test("binary shows an empty read-only doc", () => {
    const s = mk("pic.png", "\u0089PNG\r\n");
    expect(s.doc.length).toBe(0); expect(s.readOnly).toBe(true); expect(fileInfo(s).mode).toBe("binary");
  });
  test("CRLF files round-trip byte for byte", () => {
    const text = "a\r\nb\r\n";
    const s = mk("a.txt", text);
    expect(fileInfo(s).eol).toBe("CRLF");
    expect(s.doc.lines).toBe(3);
    expect(s.sliceDoc()).toBe(text);
  });
});

describe("computeStatus", () => {
  test("line and column are 1-based, tabs count as one column", () => {
    const s = mk("a.txt", "ab\n\tcd").update({ selection: { anchor: 6 } }).state;
    expect(computeStatus(s)).toMatchObject({ line: 2, col: 4, lines: 2, selections: 1, selected: 0 });
  });
  test("selection count and characters", () => {
    const s0 = mk("a.txt", "hello world");
    const s = s0.update({ selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(6, 11)], 1) }).state;
    expect(computeStatus(s)).toMatchObject({ selections: 2, selected: 10 });
  });
});

describe("applySettings / status indent", () => {
  test("status reports the live indent, not the one the file opened with", () => {
    const s = mk("a.py", "x\n");
    expect(computeStatus(s).info.indent).toEqual({ size: 4, tabs: false });
    const g = mk("a.go", "x\n");
    expect(computeStatus(g).info.indent.tabs).toBe(true);
  });
});

describe("languageExtension", () => {
  test("loads lazily and resolves to something for known languages, [] for text", async () => {
    expect(await languageExtension("text")).toEqual([]);
    expect((await languageExtension("python") as any[]).length).not.toBe(0);
  });
});
