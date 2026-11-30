import { describe, expect, test } from "bun:test";
import { classifyFile, detectEol, LARGE_CHARS, READONLY_CHARS } from "./guard";

describe("classifyFile", () => {
  test("small text is normal", () => expect(classifyFile("a.py", "print(1)\n", false)).toEqual({ mode: "normal" }));
  test("image extensions are a placeholder, never text", () => { expect(classifyFile("logo.png", "\u0089PNG", false).mode).toBe("binary"); expect(classifyFile("a.PDF", "", false).mode).toBe("binary"); });
  test("svg stays editable text", () => expect(classifyFile("a.svg", "<svg/>", false).mode).toBe("normal"));
  test("NUL bytes mean binary even with a text extension", () => expect(classifyFile("data.txt", "ab\u0000cd", false).mode).toBe("binary"));
  test("truncated content is read-only so autosave can never cut the file", () => {
    const r = classifyFile("big.log", "x", true);
    expect(r.mode).toBe("readonly"); expect(r.reason).toMatch(/too large|first/i);
  });
  test("over the read-only limit", () => expect(classifyFile("a.txt", "x".repeat(READONLY_CHARS + 1), false).mode).toBe("readonly"));
  test("over the large limit keeps editing but flags reduced features", () => expect(classifyFile("a.txt", "x\n".repeat(LARGE_CHARS), false).mode).toBe("large"));
  test("a minified single line is large", () => expect(classifyFile("a.min.js", "a".repeat(20000), false).mode).toBe("large"));
  test("only the head is scanned for NUL", () => expect(classifyFile("a.txt", "a".repeat(20000) + "\u0000", false).mode).not.toBe("binary"));
});

describe("detectEol", () => {
  test("lf", () => expect(detectEol("a\nb\n")).toBe("LF"));
  test("crlf", () => expect(detectEol("a\r\nb\r\n")).toBe("CRLF"));
  test("no newline is LF", () => expect(detectEol("abc")).toBe("LF"));
  test("mixed counts the first", () => expect(detectEol("a\r\nb\nc\n")).toBe("CRLF"));
});
