import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAdminAudit, recordAdminAction, resetAdminAuditClock } from "../src/admin-audit";

let dir: string;
const f = () => join(dir, "admin-audit.jsonl");
const admin = { id: "user:u1", email: "boss@x.co" };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "audit-"));
  process.env.AUDIT_FILE = f();
  delete process.env.AUDIT_MAX_MB;
  delete process.env.AUDIT_KEEP_FILES;
  resetAdminAuditClock();
});
afterEach(() => {
  delete process.env.AUDIT_FILE;
  delete process.env.AUDIT_MAX_MB;
  delete process.env.AUDIT_KEEP_FILES;
  rmSync(dir, { recursive: true, force: true });
});

describe("admin audit store", () => {
  test("records who, what, which workspace; newest first; survives a 'restart' (fresh read, reset clock)", async () => {
    expect(recordAdminAction(admin, "destroy", { workspaceId: "w1" }, { result: "destroyed" })).toBe(true);
    recordAdminAction({ id: "token" }, "seat-revoke", { workspaceId: "w2", seatId: "s1" });
    await Bun.sleep(3); // a restart takes far longer than a millisecond
    resetAdminAuditClock(); // a new process starts its counter from scratch
    recordAdminAction(admin, "destroy", { workspaceId: "w3" }, { result: "already" });
    const { entries } = readAdminAudit();
    expect(entries.map((e) => e.workspaceId)).toEqual(["w3", "w2", "w1"]);
    expect(entries[0]).toMatchObject({ actor: "user:u1", actorEmail: "boss@x.co", action: "destroy", detail: { result: "already" } });
    expect(entries[1]).toMatchObject({ actor: "token", actorEmail: null, seatId: "s1" });
    expect(new Set(entries.map((e) => e.id)).size).toBe(3);
    expect(Date.parse(entries[0]!.at)).toBeGreaterThan(0);
  });

  test("file is mode 0600, one JSON object per line", () => {
    recordAdminAction(admin, "destroy", { workspaceId: "w1" });
    expect(statSync(f()).mode & 0o777).toBe(0o600);
    const lines = readFileSync(f(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!).action).toBe("destroy");
  });

  test("append-only: the module exports no way to edit or delete", async () => {
    const mod = await import("../src/admin-audit");
    const names = Object.keys(mod).join(",");
    expect(names).not.toMatch(/delete|remove|update|clear|edit|truncate/i);
  });

  test("a corrupt or torn trailing line is skipped and the next append starts on a fresh line", () => {
    recordAdminAction(admin, "a1", { workspaceId: "w1" });
    appendFileSync(f(), '{"id":"9999999999999-000000","at":"2026-01-01T00:00:00Z","actor":"user:u1","act'); // torn write, no newline
    expect(readAdminAudit().entries.map((e) => e.action)).toEqual(["a1"]);
    recordAdminAction(admin, "a2", { workspaceId: "w2" });
    expect(readAdminAudit().entries.map((e) => e.action)).toEqual(["a2", "a1"]);
  });

  test("garbage and wrong-shaped lines in the middle are ignored", () => {
    writeFileSync(f(), 'not json\n{"id":1}\n[]\nnull\n');
    recordAdminAction(admin, "ok", { workspaceId: "w1" });
    expect(readAdminAudit().entries.map((e) => e.action)).toEqual(["ok"]);
  });

  test("detail is an allowlist: unknown keys, objects and secrets are dropped", () => {
    recordAdminAction(admin, "destroy", { workspaceId: "w1" }, {
      result: "destroyed",
      reason: "class over",
      seatCode: "CANARY-SEAT-CODE-AB-1234",
      key: "sk-CANARY-MODEL-KEY",
      ownerKey: "203.0.113.9::CANARY-COOKIE",
      fileContents: "CANARY-FILE-CONTENTS",
      terminal: "CANARY-TERMINAL-OUTPUT",
      conversation: ["CANARY-AGENT-CHAT"],
      nested: { result: "x" },
      status: { evil: "CANARY-NESTED" },
    });
    const raw = readFileSync(f(), "utf8");
    expect(raw).not.toContain("CANARY");
    expect(readAdminAudit().entries[0]!.detail).toEqual({ result: "destroyed", reason: "class over" });
  });

  test("hand-edited file cannot smuggle extra fields out through the read path", () => {
    writeFileSync(f(), JSON.stringify({ id: "0000000000001-000000", at: "t", actor: "a", action: "x", workspaceId: null, seatId: null, detail: { result: "ok", key: "CANARY-K" }, secret: "CANARY-S" }) + "\n");
    const out = JSON.stringify(readAdminAudit());
    expect(out).not.toContain("CANARY");
  });

  test("long and multi-line values are bounded and kept on one line", () => {
    recordAdminAction({ id: "user:u1", email: "x@y.z" }, "destroy", { workspaceId: "w".repeat(500) }, { reason: `a\nb${"z".repeat(1000)}` });
    expect(readFileSync(f(), "utf8").trim().split("\n")).toHaveLength(1);
    const e = readAdminAudit().entries[0]!;
    expect(e.workspaceId!.length).toBeLessThan(100);
    expect(String(e.detail.reason).length).toBeLessThan(260);
    expect(String(e.detail.reason)).not.toContain("\n");
  });

  test("rotation: bounded files and bounded disk; newest entries always readable", () => {
    process.env.AUDIT_MAX_MB = "0.002"; // ~2 KB
    process.env.AUDIT_KEEP_FILES = "3";
    for (let i = 0; i < 200; i++) recordAdminAction(admin, "destroy", { workspaceId: `w${i}` }, { result: "destroyed" });
    const files = readdirSync(dir).filter((n) => n.startsWith("admin-audit.jsonl"));
    expect(files.sort()).toEqual(["admin-audit.jsonl", "admin-audit.jsonl.1", "admin-audit.jsonl.2"]);
    const total = files.reduce((n, x) => n + statSync(join(dir, x)).size, 0);
    expect(total).toBeLessThan(3 * 2200 + 600);
    const { entries } = readAdminAudit({ limit: 200 });
    expect(entries[0]!.workspaceId).toBe("w199");
    expect(entries.length).toBeGreaterThan(10);
    expect(entries.length).toBeLessThan(200); // the oldest were dropped
    const ids = entries.map((e) => Number(e.workspaceId!.slice(1)));
    expect(ids).toEqual([...ids].sort((a, b) => b - a)); // contiguous newest block, in order
  });

  test("pagination: limit, next cursor, no overlap, no gap, across rotated files", () => {
    process.env.AUDIT_MAX_MB = "0.003";
    for (let i = 0; i < 40; i++) recordAdminAction(admin, "destroy", { workspaceId: `w${i}` });
    const seen: string[] = [];
    let before: string | null = null;
    for (let guard = 0; guard < 50; guard++) {
      const p = readAdminAudit({ limit: 7, before });
      seen.push(...p.entries.map((e) => e.workspaceId!));
      if (!p.next) break;
      before = p.next;
    }
    expect(seen[0]).toBe("w39");
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(Array.from({ length: seen.length }, (_, i) => `w${39 - i}`));
    expect(seen.length).toBe(40);
  });

  test("limit is clamped", () => {
    for (let i = 0; i < 5; i++) recordAdminAction(admin, "x");
    expect(readAdminAudit({ limit: 0 }).entries.length).toBe(5);
    expect(readAdminAudit({ limit: 1 }).entries.length).toBe(1);
    expect(readAdminAudit({ limit: 99999 }).limit).toBe(200);
  });

  test("50 parallel appends all land intact", async () => {
    await Promise.all(Array.from({ length: 50 }, (_, i) => Promise.resolve().then(() => recordAdminAction(admin, "destroy", { workspaceId: `p${i}` }, { result: "destroyed" }))));
    const lines = readFileSync(f(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(50);
    for (const l of lines) JSON.parse(l);
    const { entries } = readAdminAudit({ limit: 200 });
    expect(new Set(entries.map((e) => e.workspaceId)).size).toBe(50);
    expect(new Set(entries.map((e) => e.id)).size).toBe(50);
  });

  test("an unwritable location does not throw at the caller; reports false", () => {
    process.env.AUDIT_FILE = "/proc/nope/admin-audit.jsonl";
    expect(recordAdminAction(admin, "destroy", { workspaceId: "w1" })).toBe(false);
    expect(existsSync("/proc/nope")).toBe(false);
  });

  test("control characters, ANSI escapes, C1 and unicode line separators never reach the process log or the file as raw bytes", () => {
    const logs: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
    try {
      recordAdminAction({ id: "user:\u001b[31mx\u0085y", email: "a\u2028b@x.co" }, "de\u001bstroy", { workspaceId: "w\u0007\r\n1", seatId: "s\u009b2" }, { result: "a\u2029b\u001b[0m\u0000" });
    } finally { console.log = orig; }
    // eslint-disable-next-line no-control-regex
    const bad = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
    expect(logs.length).toBeGreaterThan(0);
    for (const l of logs) expect(bad.test(l)).toBe(false);
    const raw = readFileSync(f(), "utf8");
    expect(raw.split("\n").filter(Boolean)).toHaveLength(1);
    expect(/[\u0085\u2028\u2029]/.test(raw)).toBe(false);
    expect(bad.test(JSON.stringify(readAdminAudit().entries[0]))).toBe(false);
  });

  test("ids stay ordered after a restart even when the clock is behind the last entry", () => {
    const future = Date.now() + 3_600_000;
    appendFileSync(f(), `${JSON.stringify({ id: `${String(future).padStart(13, "0")}-000007`, at: new Date(future).toISOString(), actor: "token", action: "kill-switch", detail: {} })}\n`);
    resetAdminAuditClock(); // new process, clock an hour behind
    recordAdminAction(admin, "destroy", { workspaceId: "w1" });
    recordAdminAction(admin, "destroy", { workspaceId: "w2" });
    const e = readAdminAudit().entries;
    expect(e.map((x) => x.workspaceId ?? x.action)).toEqual(["w2", "w1", "kill-switch"]);
    expect(e[0]!.id > e[1]!.id && e[1]!.id > e[2]!.id).toBe(true);
  });

  test("a rotation that fails (read-only directory) still appends: the entry is never lost, growth is the lesser evil", () => {
    process.env.AUDIT_MAX_MB = "0.00005";
    for (let i = 0; i < 6; i++) recordAdminAction(admin, "destroy", { workspaceId: `w${i}` });
    // make the rename impossible: the keep-limit target is a non-empty directory
    process.env.AUDIT_KEEP_FILES = "2";
    rmSync(`${f()}.1`, { force: true });
    require("node:fs").mkdirSync(`${f()}.1/sub`, { recursive: true });
    expect(recordAdminAction(admin, "destroy", { workspaceId: "after" })).toBe(true);
    expect(readAdminAudit().entries[0]!.workspaceId).toBe("after");
  });
});
