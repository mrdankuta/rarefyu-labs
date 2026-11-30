import { describe, expect, test } from "bun:test";
import { installSeatKey, SEAT_CREDENTIAL_ID } from "../src/seats";

function fake() {
  const calls: { cmd: string; stdin?: string }[] = [];
  return { calls, d: { run: async (_id: string, cmd: string, o?: { stdin?: string }) => { calls.push({ cmd, stdin: o?.stdin }); return { exitCode: 0, stderr: "" }; } } };
}
describe("installSeatKey replace (rotation)", () => {
  test("default install is unchanged: skip import when the credential is already connected", async () => {
    const f = fake();
    await installSeatKey(f.d, "w", { key: "sk-first-key-01" });
    expect(f.calls[0]!.cmd).not.toContain("auth logout");
    expect(f.calls[0]!.cmd).toContain("list ||");
  });
  test("replace logs the old credential out first and always imports; the key travels on stdin, never argv", async () => {
    const f = fake();
    expect(await installSeatKey(f.d, "w", { key: "sk-rotated-key-9" }, { replace: true })).toBe(true);
    const { cmd, stdin } = f.calls[0]!;
    expect(cmd).toContain(`auth logout opencode-go ${SEAT_CREDENTIAL_ID}`);
    expect(cmd.indexOf("auth logout")).toBeLessThan(cmd.indexOf("auth import"));
    expect(cmd).not.toContain("list ||");
    expect(cmd).not.toContain("sk-rotated-key-9");
    expect(stdin).toContain("sk-rotated-key-9");
  });
  test("a failing run is reported false without logging the key", async () => {
    const warns: string[] = [];
    const w = console.warn; console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); };
    try {
      const ok = await installSeatKey({ run: async () => ({ exitCode: 1, stderr: "sk-leaky-key-77 echoed" }) }, "w", { key: "sk-leaky-key-77" }, { replace: true });
      expect(ok).toBe(false);
    } finally { console.warn = w; }
    expect(warns.join("\n")).not.toContain("sk-leaky-key-77");
  });
});
