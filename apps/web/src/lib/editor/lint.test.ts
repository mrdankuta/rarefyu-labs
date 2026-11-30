import { describe, expect, test } from "bun:test";
import { EditorState } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { json } from "@codemirror/lang-json";
import { lintKindFor, syntaxDiagnostics, jsonDiagnostics } from "./lint";

const st = (doc: string, lang: any) => EditorState.create({ doc, extensions: [lang] });

describe("syntaxDiagnostics", () => {
  test("valid JS has none", () => expect(syntaxDiagnostics(st("const a = [1, 2];\nfunction f(x) { return x + 1 }\n", javascript()))).toEqual([]));
  test("valid python has none", () => expect(syntaxDiagnostics(st("def f(x):\n    return x\n", python()))).toEqual([]));
  test("unclosed paren in JS is flagged on the right line", () => {
    const d = syntaxDiagnostics(st("const a = 1;\nconsole.log(a;\nconst b = 2;\n", javascript()));
    expect(d.length).toBeGreaterThan(0);
    expect(d[0].severity).toBe("error");
    expect(d[0].from).toBeGreaterThanOrEqual(13); expect(d[0].from).toBeLessThan(27);
    expect(d[0].to).toBeGreaterThan(d[0].from);
  });
  test("python missing colon", () => expect(syntaxDiagnostics(st("def f(x)\n    return x\n", python())).length).toBeGreaterThan(0));
  test("capped", () => expect(syntaxDiagnostics(st(")".repeat(500), javascript())).length).toBeLessThanOrEqual(50));
  test("no language, no diagnostics", () => expect(syntaxDiagnostics(EditorState.create({ doc: "((( ???" }))).toEqual([]));
});

describe("jsonDiagnostics", () => {
  test("valid", () => expect(jsonDiagnostics(st('{"a": [1, 2]}', json()))).toEqual([]));
  test("trailing comma points into the doc", () => {
    const d = jsonDiagnostics(st('{"a": 1,}', json()));
    expect(d.length).toBe(1); expect(d[0].from).toBeLessThanOrEqual(9); expect(d[0].message.length).toBeGreaterThan(0);
  });
  test("empty file is not an error", () => expect(jsonDiagnostics(st("  \n", json()))).toEqual([]));
});

describe("lintKindFor", () => {
  test("json", () => { expect(lintKindFor("a/package.json", "json")).toBe("json"); expect(lintKindFor(".babelrc", "json")).toBe("none"); });
  test("jsonc-style configs are not linted as strict JSON", () => { expect(lintKindFor("tsconfig.json", "json")).toBe("none"); expect(lintKindFor("x.jsonc", "json")).toBe("none"); });
  test("grammar-based languages", () => { for (const l of ["javascript", "typescript", "python", "css", "java", "rust", "go", "cpp"]) expect(lintKindFor("f", l)).toBe("syntax"); });
  test("template-ish html (svelte/vue) and markdown are not linted", () => { expect(lintKindFor("a.svelte", "html")).toBe("none"); expect(lintKindFor("a.vue", "html")).toBe("none"); expect(lintKindFor("a.md", "markdown")).toBe("none"); expect(lintKindFor("a.html", "html")).toBe("syntax"); });
  test("stream languages and text", () => { expect(lintKindFor("a.sh", "shell")).toBe("none"); expect(lintKindFor("a", "text")).toBe("none"); });
});
