import { describe, expect, test } from "bun:test";
import { applySeatKeyToWorkspace, type RotateDeps } from "../src/seat-rotate";
import type { PlaygroundRecord } from "../src/playgrounds";

const rec = (status: string) => ({ id: "w1", status } as unknown as PlaygroundRecord);
function deps(over: Partial<RotateDeps> & { exit?: number } = {}) {
  const log: string[] = [];
  const d: RotateDeps = {
    injectCredentials: async (id, files) => { log.push(`inject:${id}:${files.map((f) => f.path).join(",")}`); },
    run: async (_id, cmd, o) => { log.push(`run:${cmd.includes("auth logout") ? "replace" : "plain"}:${o?.stdin?.includes("sk-new-key-123") ? "stdin-has-key" : "no-key"}`); return { exitCode: over.exit ?? 0, stderr: "" }; },
    stopAgentServer: async (id) => { log.push(`stop-agent:${id}`); },
    ...over,
  };
  return { d, log };
}
describe("applySeatKeyToWorkspace", () => {
  test("running workspace: files, replace-import on stdin, agent server stopped, forgotten; not stale", async () => {
    const { d, log } = deps();
    const r = rec("active"); r.keyStale = true;
    const forgot: string[] = [];
    expect(await applySeatKeyToWorkspace(d, r, { key: "sk-new-key-123" }, (id) => forgot.push(id))).toBe("live");
    expect(log).toEqual(["inject:w1:.local/share/opencode/auth.json,.config/opencode/opencode.json", "run:replace:stdin-has-key", "stop-agent:w1"]);
    expect(forgot).toEqual(["w1"]);
    expect(r.keyStale).toBeUndefined();
  });
  test("sleeping workspace: untouched, flagged for the wake path", async () => {
    const { d, log } = deps();
    const r = rec("sleeping");
    expect(await applySeatKeyToWorkspace(d, r, { key: "sk-new-key-123" })).toBe("next-start");
    expect(log).toEqual([]);
    expect(r.keyStale).toBe(true);
  });
  test("a failing import or a throwing driver is next-start + stale, and the key is not logged", async () => {
    const warns: string[] = []; const w = console.warn; console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); };
    try {
      const a = rec("active");
      expect(await applySeatKeyToWorkspace(deps({ exit: 1 }).d, a, { key: "sk-new-key-123" })).toBe("next-start");
      expect(a.keyStale).toBe(true);
      const b = rec("active");
      expect(await applySeatKeyToWorkspace(deps({ injectCredentials: async () => { throw new Error("boom sk-new-key-123"); } }).d, b, { key: "sk-new-key-123" })).toBe("next-start");
      expect(b.keyStale).toBe(true);
    } finally { console.warn = w; }
    expect(warns.join("\n")).not.toContain("sk-new-key-123");
  });
  test("a destroyed workspace needs nothing", async () => {
    const { d, log } = deps();
    expect(await applySeatKeyToWorkspace(d, rec("destroyed"), { key: "sk-new-key-123" })).toBe("next-start");
    expect(log).toEqual([]);
  });
});
