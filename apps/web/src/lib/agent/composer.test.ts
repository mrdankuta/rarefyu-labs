import { describe, expect, test } from "bun:test";
import {
  DEFAULT_COMMANDS,
  applyCommandSelection,
  applyMentionSelection,
  detectComposerTrigger,
  filterCommands,
  filterMentions,
  toRelativeMentionPath,
  type WorkspaceEntry,
} from "./composer";

describe("composer @ mention and / palette helpers (#90)", () => {
  const entries: WorkspaceEntry[] = [
    { path: "README.md", type: "file" },
    { path: "src", type: "dir" },
    { path: "src/app.ts", type: "file" },
    { path: "src/components", type: "dir" },
    { path: "src/components/ChatPanel.svelte", type: "file" },
    { path: "docs/guide.md", type: "file" },
    { path: "my folder/notes file.md", type: "file" },
  ];

  test("detectComposerTrigger detects @ mentions and ignores email addresses", () => {
    expect(detectComposerTrigger("@", 1)).toEqual({ kind: "mention", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("Check @src/app", 14)).toEqual({ kind: "mention", start: 6, end: 14, query: "src/app" });
    expect(detectComposerTrigger("Check (@Chat", 12)).toEqual({ kind: "mention", start: 7, end: 12, query: "Chat" });
    expect(detectComposerTrigger("Email user@example.com", 22)).toBeNull();
    expect(detectComposerTrigger("Check @src/app.ts next", 22)).toBeNull();
  });

  test("detectComposerTrigger detects / at start of composer or start of line only", () => {
    expect(detectComposerTrigger("/", 1)).toEqual({ kind: "slash", start: 0, end: 1, query: "" });
    expect(detectComposerTrigger("/td", 3)).toEqual({ kind: "slash", start: 0, end: 3, query: "td" });
    expect(detectComposerTrigger("Hello\n  /rev", 12)).toEqual({ kind: "slash", start: 8, end: 12, query: "rev" });
    expect(detectComposerTrigger("Explain src/app.ts", 18)).toBeNull();
    expect(detectComposerTrigger("/tdd extra", 10)).toBeNull();
  });

  test("toRelativeMentionPath resolves clean relative paths against active cwd", () => {
    expect(toRelativeMentionPath("src/app.ts", "", "file")).toBe("src/app.ts");
    expect(toRelativeMentionPath("src/components", "", "dir")).toBe("src/components/");
    expect(toRelativeMentionPath("src/components/ChatPanel.svelte", "src", "file")).toBe("components/ChatPanel.svelte");
    expect(toRelativeMentionPath("README.md", "src/components", "file")).toBe("../../README.md");
    expect(toRelativeMentionPath("src", "src", "dir")).toBe("./");
  });

  test("filterMentions fuzzy-matches and prefers files inside active cwd", () => {
    const atRoot = filterMentions(entries, "cp", "");
    expect(atRoot[0]?.relativePath).toBe("src/components/ChatPanel.svelte");

    const inSrc = filterMentions(entries, "", "src");
    expect(inSrc[0]?.insideCwd).toBe(true);
    expect(inSrc.some((m) => m.relativePath === "app.ts")).toBe(true);
    expect(inSrc.some((m) => m.relativePath === "../README.md")).toBe(true);
  });

  test("filterCommands fuzzy-matches by name and description", () => {
    const commands = [
      ...DEFAULT_COMMANDS,
      { name: "tdd", description: "Red green refactor workflow", source: "skill" as const },
    ];
    expect(filterCommands(commands, "tdd")[0]?.name).toBe("tdd");
    expect(filterCommands(commands, "refactor")[0]?.name).toBe("tdd");
    expect(filterCommands(commands, "cmp")[0]?.name).toBe("compact");
  });

  test("applyMentionSelection and applyCommandSelection insert cleanly and preserve trailing text", () => {
    const t1 = detectComposerTrigger("Look at @cp please", 11)!;
    if (t1.kind !== "mention") throw new Error("expected mention");
    expect(applyMentionSelection("Look at @cp please", t1, "src/components/ChatPanel.svelte")).toEqual({
      text: "Look at @src/components/ChatPanel.svelte please",
      cursor: 40,
    });

    const t2 = detectComposerTrigger("@not", 4)!;
    if (t2.kind !== "mention") throw new Error("expected mention");
    expect(applyMentionSelection("@not", t2, "my folder/notes file.md")).toEqual({
      text: '@"my folder/notes file.md" ',
      cursor: 27,
    });

    const t3 = detectComposerTrigger("/td", 3)!;
    if (t3.kind !== "slash") throw new Error("expected slash");
    expect(applyCommandSelection("/td", t3, "tdd")).toEqual({
      text: "/tdd ",
      cursor: 5,
    });
  });
});
