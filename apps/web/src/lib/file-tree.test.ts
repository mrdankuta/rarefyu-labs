import { describe, expect, test } from "bun:test";
import {
  baseName, buildRows, isSameOrDescendant, joinPath, nextFocus, normalizeEntryName, parentOf, planMove, remapPath, remapSet, selectClick, targetDirFor, type TreeEntry,
} from "./file-tree";

const f = (path: string): TreeEntry => ({ path, type: "file", size: 1, mtime: 0 });
const d = (path: string): TreeEntry => ({ path, type: "dir", size: 0, mtime: 0 });
const T: TreeEntry[] = [d("src"), d("src/lib"), f("src/lib/a.ts"), f("src/main.ts"), d("docs"), f("docs/readme.md"), f("top.txt"), d("empty")];

describe("path helpers", () => {
  test("parentOf / baseName / joinPath", () => {
    expect(parentOf("a/b/c.txt")).toBe("a/b");
    expect(parentOf("c.txt")).toBe("");
    expect(baseName("a/b/c.txt")).toBe("c.txt");
    expect(joinPath("", "x")).toBe("x");
    expect(joinPath("a/b", "x")).toBe("a/b/x");
  });
  test("isSameOrDescendant is segment-aware", () => {
    expect(isSameOrDescendant("src", "src")).toBe(true);
    expect(isSameOrDescendant("src/lib", "src")).toBe(true);
    expect(isSameOrDescendant("src2", "src")).toBe(false);
    expect(isSameOrDescendant("anything", "")).toBe(true);
  });
});

describe("normalizeEntryName", () => {
  test("trims, strips edge slashes, keeps nesting", () => {
    expect(normalizeEntryName("  a/b/c.txt ")).toEqual({ ok: true, name: "a/b/c.txt" });
    expect(normalizeEntryName("/a/b/")).toEqual({ ok: true, name: "a/b" });
    expect(normalizeEntryName("my notes.md")).toEqual({ ok: true, name: "my notes.md" });
  });
  test("refuses empty, traversal, dot segments, doubled slashes, backslashes, control chars, long names", () => {
    for (const bad of ["", "  ", "/", "..", "a/../b", "./a", "a/./b", "a//b", "a\\b", "a\0b", "a\nb", "x".repeat(256), "a/".repeat(20) + "z"]) {
      const r = normalizeEntryName(bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
  });
  test("single mode (rename) refuses slashes", () => {
    expect(normalizeEntryName("a/b", { single: true }).ok).toBe(false);
    expect(normalizeEntryName("b.txt", { single: true })).toEqual({ ok: true, name: "b.txt" });
  });
});

describe("buildRows", () => {
  test("dirs first, then files, expanded only, with depth", () => {
    const rows = buildRows(T, new Set(["src"]));
    expect(rows.map((r) => `${r.depth}:${r.e.path}`)).toEqual(["0:docs", "0:empty", "0:src", "1:src/lib", "1:src/main.ts", "0:top.txt"]);
  });
  test("collapsed (heavy) dirs never expand", () => {
    const rows = buildRows([{ ...d("node_modules"), collapsed: true }, f("node_modules/x.js")], new Set(["node_modules"]));
    expect(rows.map((r) => r.e.path)).toEqual(["node_modules"]);
  });
});

describe("planMove", () => {
  test("moves a file into a folder", () => {
    const p = planMove(["top.txt"], "docs", T);
    expect(p.moves).toEqual([{ from: "top.txt", to: "docs/top.txt" }]);
    expect(p.problems).toEqual([]);
  });
  test("moves to the root", () => {
    expect(planMove(["src/main.ts"], "", T).moves).toEqual([{ from: "src/main.ts", to: "main.ts" }]);
  });
  test("refuses a folder into itself or a descendant", () => {
    const p = planMove(["src"], "src/lib", T);
    expect(p.moves).toEqual([]);
    expect(p.problems[0]).toMatch(/into itself/);
    expect(planMove(["src"], "src", T).problems[0]).toMatch(/into itself/);
  });
  test("same-parent drop is a silent no-op, not a problem", () => {
    const p = planMove(["src/main.ts"], "src", T);
    expect(p.moves).toEqual([]);
    expect(p.problems).toEqual([]);
  });
  test("name collision in the target is refused, never overwritten", () => {
    const t = [...T, f("docs/top.txt")];
    const p = planMove(["top.txt"], "docs", t);
    expect(p.moves).toEqual([]);
    expect(p.problems[0]).toMatch(/already (has|exists)/);
  });
  test("two sources with the same name collide with each other", () => {
    const t = [...T, f("docs/main.ts")];
    const p = planMove(["src/main.ts", "docs/main.ts"], "empty", t);
    expect(p.moves.length).toBe(1);
    expect(p.problems.length).toBe(1);
  });
  test("selecting a folder and its child moves only the folder", () => {
    const p = planMove(["src", "src/main.ts", "top.txt"], "docs", T);
    expect(p.moves).toEqual([{ from: "src", to: "docs/src" }, { from: "top.txt", to: "docs/top.txt" }]);
  });
  test("one bad item does not block the others", () => {
    const t = [...T, f("docs/top.txt")];
    const p = planMove(["top.txt", "src/main.ts"], "docs", t);
    expect(p.moves).toEqual([{ from: "src/main.ts", to: "docs/main.ts" }]);
    expect(p.problems.length).toBe(1);
  });
  test("refuses hostile input paths", () => {
    expect(planMove(["../x"], "docs", T).moves).toEqual([]);
    expect(planMove(["top.txt"], "../docs", T).moves).toEqual([]);
    expect(planMove([""], "docs", T).moves).toEqual([]);
  });
  test("a missing source is reported", () => {
    expect(planMove(["ghost.txt"], "docs", T).problems[0]).toMatch(/no longer exists/);
  });
});

describe("remap after a move", () => {
  const moves = [{ from: "src", to: "docs/src" }, { from: "top.txt", to: "docs/top.txt" }];
  test("remapPath rewrites the moved path and its descendants only", () => {
    expect(remapPath("src", moves)).toBe("docs/src");
    expect(remapPath("src/lib/a.ts", moves)).toBe("docs/src/lib/a.ts");
    expect(remapPath("top.txt", moves)).toBe("docs/top.txt");
    expect(remapPath("src2/a.ts", moves)).toBe("src2/a.ts");
    expect(remapPath("docs/readme.md", moves)).toBe("docs/readme.md");
  });
  test("remapSet remaps members", () => {
    expect([...remapSet(new Set(["src", "src/lib", "docs"]), moves)].sort()).toEqual(["docs", "docs/src", "docs/src/lib"]);
  });
});

describe("selectClick", () => {
  const vis = ["docs", "empty", "src", "src/lib", "src/main.ts", "top.txt"];
  test("plain click selects one and sets the anchor", () => {
    expect(selectClick({ sel: new Set(["a"]), anchor: "a" }, "src", {}, vis)).toEqual({ sel: new Set(["src"]), anchor: "src" });
  });
  test("ctrl toggles", () => {
    const s1 = selectClick({ sel: new Set(["docs"]), anchor: "docs" }, "src", { ctrl: true }, vis);
    expect([...s1.sel].sort()).toEqual(["docs", "src"]);
    const s2 = selectClick(s1, "docs", { ctrl: true }, vis);
    expect([...s2.sel]).toEqual(["src"]);
  });
  test("shift selects a visible range from the anchor", () => {
    const s = selectClick({ sel: new Set(["empty"]), anchor: "empty" }, "src/main.ts", { shift: true }, vis);
    expect([...s.sel]).toEqual(["empty", "src", "src/lib", "src/main.ts"]);
    expect(s.anchor).toBe("empty");
  });
  test("shift with no anchor behaves like a plain click", () => {
    expect([...selectClick({ sel: new Set(), anchor: null }, "src", { shift: true }, vis).sel]).toEqual(["src"]);
  });
});

describe("targetDirFor", () => {
  test("folder row is itself, file row is its parent, nothing is root", () => {
    expect(targetDirFor(d("src"), "src")).toBe("src");
    expect(targetDirFor(f("src/main.ts"), "src/main.ts")).toBe("src");
    expect(targetDirFor(f("top.txt"), "top.txt")).toBe("");
    expect(targetDirFor(null, "")).toBe("");
  });
});

describe("nextFocus (keyboard)", () => {
  const rows = buildRows(T, new Set(["src"])); // docs empty src src/lib src/main.ts top.txt
  const ex = new Set(["src"]);
  test("down/up/home/end move focus and clamp", () => {
    expect(nextFocus("ArrowDown", rows, ex, "docs")).toEqual({ focus: "empty" });
    expect(nextFocus("ArrowUp", rows, ex, "docs")).toEqual({ focus: "docs" });
    expect(nextFocus("ArrowDown", rows, ex, "top.txt")).toEqual({ focus: "top.txt" });
    expect(nextFocus("Home", rows, ex, "src")).toEqual({ focus: "docs" });
    expect(nextFocus("End", rows, ex, "src")).toEqual({ focus: "top.txt" });
  });
  test("right expands a closed folder, then enters it", () => {
    expect(nextFocus("ArrowRight", rows, ex, "docs")).toEqual({ expand: "docs" });
    expect(nextFocus("ArrowRight", rows, ex, "src")).toEqual({ focus: "src/lib" });
    expect(nextFocus("ArrowRight", rows, ex, "top.txt")).toEqual({});
  });
  test("left collapses an open folder, otherwise goes to the parent", () => {
    expect(nextFocus("ArrowLeft", rows, ex, "src")).toEqual({ collapse: "src" });
    expect(nextFocus("ArrowLeft", rows, ex, "src/main.ts")).toEqual({ focus: "src" });
    expect(nextFocus("ArrowLeft", rows, ex, "top.txt")).toEqual({});
  });
  test("enter opens a file, toggles a folder", () => {
    expect(nextFocus("Enter", rows, ex, "top.txt")).toEqual({ open: "top.txt" });
    expect(nextFocus("Enter", rows, ex, "src")).toEqual({ collapse: "src" });
    expect(nextFocus("Enter", rows, ex, "docs")).toEqual({ expand: "docs" });
  });
  test("nothing focused starts at the first row; unknown keys do nothing", () => {
    expect(nextFocus("ArrowDown", rows, ex, null)).toEqual({ focus: "docs" });
    expect(nextFocus("x", rows, ex, "docs")).toEqual({});
  });
});
