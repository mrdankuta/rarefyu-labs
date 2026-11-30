import { describe, expect, test } from "bun:test";
import { formatJson } from "./format";

describe("formatJson", () => {
  test("pretty prints with 2 spaces and keeps key order and a trailing newline", () => {
    const r = formatJson('{"b":1,"a":[1,2,{"c":null}]}\n', 2);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toBe('{\n  "b": 1,\n  "a": [\n    1,\n    2,\n    {\n      "c": null\n    }\n  ]\n}\n');
  });
  test("no trailing newline stays without", () => { const r = formatJson("[1]", 2); if (r.ok) expect(r.text).toBe("[\n  1\n]"); else throw new Error("x"); });
  test("tabs", () => { const r = formatJson('{"a":1}', "\t"); if (r.ok) expect(r.text).toBe('{\n\t"a": 1\n}'); else throw new Error("x"); });
  test("invalid reports the error", () => { const r = formatJson('{"a":}', 2); expect(r.ok).toBe(false); if (!r.ok) expect(r.error.length).toBeGreaterThan(0); });
  test("refuses when numbers would change (precision loss)", () => {
    const r = formatJson('{"id": 12345678901234567890}', 2);
    expect(r.ok).toBe(false); if (!r.ok) expect(r.error).toMatch(/number/i);
  });
  test("keeps escapes and unicode in strings", () => { const r = formatJson('{"a":"x\\n\\u00e9"}', 2); expect(r.ok).toBe(true); });
  test("already formatted is a no-op", () => { const t = '{\n  "a": 1\n}\n'; const r = formatJson(t, 2); if (r.ok) expect(r.text).toBe(t); else throw new Error("x"); });
});
