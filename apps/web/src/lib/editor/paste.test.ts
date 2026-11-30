import { describe, expect, test } from "bun:test";
import { reindentPaste, reindentsOnPaste } from "./paste";

describe("reindentPaste", () => {
  test("single line is untouched", () => expect(reindentPaste("foo()", "    ")).toBe("foo()"));
  test("zero-indent snippet takes the destination indent on every line", () =>
    expect(reindentPaste("if (a) {\n  b();\n}", "    ")).toBe("if (a) {\n      b();\n    }"));
  test("whole-line copy with its own indent is rebased", () =>
    expect(reindentPaste("    if (a) {\n      b();\n    }", "  ")).toBe("if (a) {\n    b();\n  }"));
  test("blank lines stay empty (no trailing spaces)", () => expect(reindentPaste("a\n\nb", "  ")).toBe("a\n\n  b"));
  test("a destination at column 0 changes nothing for zero-indent text", () => expect(reindentPaste("a\n  b", "")).toBe("a\n  b"));
  test("keeps CRLF-free output (caller joins with the state's line break)", () => expect(reindentPaste("a\r\nb", "  ")).toBe("a\n  b"));
});

describe("reindentsOnPaste", () => {
  test("brace/tag languages yes", () => { for (const l of ["javascript", "typescript", "css", "html", "java", "go", "json", "rust"]) expect(reindentsOnPaste(l)).toBe(true); });
  test("whitespace-significant or unknown formats no", () => { for (const l of ["python", "yaml", "makefile", "markdown", "text", "dockerfile", "toml", "properties", "shell"]) expect(reindentsOnPaste(l)).toBe(false); });
});
