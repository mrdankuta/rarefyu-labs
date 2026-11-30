import { describe, expect, test } from "bun:test";
import { DEFAULT_SETTINGS, parseSettings, resolveIndent } from "./settings";

describe("parseSettings", () => {
  test("empty/garbage gives defaults", () => { expect(parseSettings(null)).toEqual(DEFAULT_SETTINGS); expect(parseSettings("{nope")).toEqual(DEFAULT_SETTINGS); expect(parseSettings("[1]")).toEqual(DEFAULT_SETTINGS); });
  test("keeps valid values", () => expect(parseSettings(JSON.stringify({ wrap: true, whitespace: true, indent: "4" }))).toEqual({ wrap: true, whitespace: true, indent: "4" }));
  test("drops invalid values field by field", () => expect(parseSettings(JSON.stringify({ wrap: "yes", whitespace: true, indent: "3" }))).toEqual({ ...DEFAULT_SETTINGS, whitespace: true }));
  test("defaults are conservative", () => expect(DEFAULT_SETTINGS).toEqual({ wrap: false, whitespace: false, indent: "auto" }));
});

describe("resolveIndent", () => {
  test("auto uses the language default", () => { expect(resolveIndent("auto", { size: 4, tabs: false })).toEqual({ size: 4, tabs: false }); expect(resolveIndent("auto", { size: 4, tabs: true })).toEqual({ size: 4, tabs: true }); });
  test("explicit sizes", () => expect(resolveIndent("8", { size: 2, tabs: false })).toEqual({ size: 8, tabs: false }));
  test("tab", () => expect(resolveIndent("tab", { size: 2, tabs: false })).toEqual({ size: 4, tabs: true }));
  test("a Makefile keeps tabs whatever is chosen (make needs them)", () => expect(resolveIndent("2", { size: 4, tabs: true }, true)).toEqual({ size: 4, tabs: true }));
});
