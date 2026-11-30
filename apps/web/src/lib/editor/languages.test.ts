import { describe, expect, test } from "bun:test";
import { detectLanguage, indentFor, LANGUAGES } from "./languages";

describe("detectLanguage by extension", () => {
  const cases: [string, string][] = [
    ["a/b/app.js", "javascript"], ["x.mjs", "javascript"], ["x.cjs", "javascript"], ["x.jsx", "jsx"],
    ["x.ts", "typescript"], ["x.tsx", "tsx"], ["x.py", "python"], ["index.html", "html"], ["a.svelte", "html"],
    ["a.css", "css"], ["a.scss", "scss"], ["a.sass", "sass"], ["a.json", "json"], ["a.md", "markdown"],
    ["q.sql", "sql"], ["c.yml", "yaml"], ["c.yaml", "yaml"], ["a.xml", "xml"], ["a.svg", "xml"],
    ["m.c", "cpp"], ["m.cpp", "cpp"], ["m.h", "cpp"], ["A.java", "java"], ["m.rs", "rust"], ["m.go", "go"],
    ["a.php", "php"], ["run.sh", "shell"], ["run.bash", "shell"], ["c.toml", "toml"], ["x.ini", "properties"],
    ["x.properties", "properties"],
  ];
  for (const [p, id] of cases) test(`${p} -> ${id}`, () => expect(detectLanguage(p)).toBe(id));
  test("case-insensitive", () => expect(detectLanguage("README.MD")).toBe("markdown"));
  test("unknown falls back to text", () => { expect(detectLanguage("notes.xyz")).toBe("text"); expect(detectLanguage("LICENSE")).toBe("text"); });
});

describe("detectLanguage by filename", () => {
  test("Dockerfile variants", () => { expect(detectLanguage("Dockerfile")).toBe("dockerfile"); expect(detectLanguage("app/Dockerfile.dev")).toBe("dockerfile"); expect(detectLanguage("api.dockerfile")).toBe("dockerfile"); });
  test("Makefile", () => { expect(detectLanguage("Makefile")).toBe("makefile"); expect(detectLanguage("sub/GNUmakefile")).toBe("makefile"); });
  test("dotfiles", () => {
    expect(detectLanguage(".env")).toBe("properties"); expect(detectLanguage(".env.local")).toBe("properties");
    expect(detectLanguage(".gitignore")).toBe("shell"); expect(detectLanguage(".bashrc")).toBe("shell");
    expect(detectLanguage(".prettierrc")).toBe("json"); expect(detectLanguage(".babelrc")).toBe("json");
  });
  test("package manifests", () => { expect(detectLanguage("package.json")).toBe("json"); expect(detectLanguage("tsconfig.json")).toBe("json"); });
});

describe("detectLanguage by shebang", () => {
  test("extensionless script", () => {
    expect(detectLanguage("bin/run", "#!/bin/bash")).toBe("shell");
    expect(detectLanguage("bin/run", "#!/usr/bin/env sh")).toBe("shell");
    expect(detectLanguage("bin/tool", "#!/usr/bin/env python3")).toBe("python");
    expect(detectLanguage("bin/tool", "#!/usr/bin/env node")).toBe("javascript");
  });
  test("extension wins over shebang", () => expect(detectLanguage("a.py", "#!/bin/bash")).toBe("python"));
  test("no shebang, no ext", () => expect(detectLanguage("bin/run", "echo hi")).toBe("text"));
});

describe("indentFor", () => {
  test("web languages use 2 spaces", () => { for (const l of ["javascript", "typescript", "html", "css", "json", "yaml"]) expect(indentFor(l)).toEqual({ size: 2, tabs: false }); });
  test("python uses 4", () => expect(indentFor("python")).toEqual({ size: 4, tabs: false }));
  test("go and Makefile use tabs", () => { expect(indentFor("go").tabs).toBe(true); expect(indentFor("makefile").tabs).toBe(true); });
  test("unknown defaults to 2", () => expect(indentFor("text")).toEqual({ size: 2, tabs: false }));
});

test("every detected id has a loader", () => {
  for (const id of Object.keys(LANGUAGES)) expect(typeof LANGUAGES[id].load).toBe("function");
});
