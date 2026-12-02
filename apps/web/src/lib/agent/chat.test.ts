import { describe, expect, test } from "bun:test";
import type { AgentClient } from "./api";
import type { EditHost } from "./edits";
import { AgentApiError } from "./errors";

(globalThis as any).$state = (v: unknown) => v;
(globalThis as any).$derived = (v: unknown) => v;

const { ChatController } = await import("./chat.svelte");

function makeClient(overrides: Partial<AgentClient> = {}) {
  const calls: string[] = [];
  const client: AgentClient = {
    ensure: async () => ({ state: "healthy", keyed: true }),
    status: async () => ({ state: "healthy", keyed: true }),
    createSession: async () => ({ id: "ses_1" }),
    listSessions: async () => [],
    getSession: async (id) => ({ id }),
    sendPrompt: async (sessionId, text) => {
      calls.push(`sendPrompt:${sessionId}:${text}`);
      return "msg_new";
    },
    interrupt: async (sessionId) => {
      calls.push(`interrupt:${sessionId}`);
    },
    revertSession: async (sessionId, messageId) => {
      calls.push(`revertSession:${sessionId}:${messageId}`);
    },
    forkSession: async (sessionId, messageId) => {
      calls.push(`forkSession:${sessionId}:${messageId}`);
      return { id: "ses_fork_1" };
    },
    listMessages: async (sessionId) => {
      calls.push(`listMessages:${sessionId}`);
      return [];
    },
    activeSessionIds: async () => new Set(),
    location: async () => ["/workspace"],
    listPermissions: async () => [],
    replyPermission: async () => {},
    subscribe: (h) => {
      h.onState("live");
      return Object.assign(() => {}, { nudge: () => {} });
    },
    ...overrides,
  };
  return { client, calls };
}

function makeHost(calls: string[]): EditHost {
  return {
    change: () => undefined,
    resolution: () => undefined,
    version: () => 1,
    versions: () => new Map([["a.txt", 1]]),
    hasBaseline: () => true,
    syncNow: async () => { calls.push("syncNow"); },
    flushSaves: async () => { calls.push("flushSaves"); },
    keep: async () => {},
    undo: async () => {},
    viewDiff: async () => {},
    openFile: async () => {},
  };
}

describe("ChatController rewindAndResend and forkAndResend", () => {
  test("rewindAndResend flushes saves, reverts session, prunes turnChanged, syncs tree, and resends", async () => {
    let reverted = false;
    const { client, calls } = makeClient({
      revertSession: async (sid, mid) => {
        calls.push(`revertSession:${sid}:${mid}`);
        reverted = true;
      },
      listMessages: async (sid) => {
        calls.push(`listMessages:${sid}`);
        if (!reverted) {
          return [
            { id: "u1", type: "user", text: "first" },
            { id: "a1", type: "assistant", content: [{ type: "text", text: "r1" }] },
            { id: "u2", type: "user", text: "second" },
            { id: "a2", type: "assistant", content: [{ type: "text", text: "r2" }] },
          ];
        }
        return [
          { id: "u1", type: "user", text: "first" },
          { id: "a1", type: "assistant", content: [{ type: "text", text: "r1" }] },
        ];
      },
    });
    const ctl = new ChatController("ws_1", client);
    ctl.host = makeHost(calls);
    await ctl.start();
    ctl.sessionId = "ses_1";
    await ctl.resync();
    ctl.turnChanged = { 0: ["keep.txt"], 1: ["reverted.txt"] };
    calls.length = 0;

    const ok = await ctl.rewindAndResend("u2", "  updated second  ");
    expect(ok).toBe(true);
    expect(ctl.sessionId).toBe("ses_1");
    expect(ctl.turnChanged).toEqual({ 0: ["keep.txt"] });
    expect(calls).toEqual([
      "flushSaves",
      "revertSession:ses_1:u2",
      "listMessages:ses_1",
      "syncNow",
      "sendPrompt:ses_1:updated second",
    ]);
    expect(ctl.chat.messages.filter((m) => m.kind === "user").map((m: any) => m.text)).toEqual([
      "first",
      "updated second",
    ]);
    ctl.dispose();
  });

  test("rewindAndResend interrupts first if a turn is currently running", async () => {
    const { client, calls } = makeClient({
      listMessages: async () => [{ id: "u1", type: "user", text: "first" }],
    });
    const ctl = new ChatController("ws_1", client);
    ctl.host = makeHost(calls);
    await ctl.start();
    ctl.sessionId = "ses_1";
    await ctl.resync();
    ctl.chat.running = true;
    calls.length = 0;

    const ok = await ctl.rewindAndResend("u1", "edited");
    expect(ok).toBe(true);
    expect(calls[0]).toBe("interrupt:ses_1");
    expect(calls[1]).toBe("flushSaves");
    expect(calls[2]).toBe("revertSession:ses_1:u1");
    ctl.dispose();
  });

  test("rewindAndResend does not send prompt when revertSession fails", async () => {
    const { client, calls } = makeClient({
      revertSession: async () => {
        throw new AgentApiError(500, undefined, "boom");
      },
    });
    const ctl = new ChatController("ws_1", client);
    ctl.host = makeHost(calls);
    await ctl.start();
    ctl.sessionId = "ses_1";
    ctl.chat.messages = [{ kind: "user", id: "u1", text: "first" }];
    calls.length = 0;

    const ok = await ctl.rewindAndResend("u1", "edited");
    expect(ok).toBe(false);
    expect(calls).toEqual(["flushSaves"]);
    expect(ctl.chat.messages.some((m) => m.kind === "error")).toBe(true);
    ctl.dispose();
  });

  test("forkAndResend branches a new session, switches to it, and sends edited prompt there", async () => {
    const { client, calls } = makeClient({
      listMessages: async (sid) => {
        calls.push(`listMessages:${sid}`);
        if (sid === "ses_fork_1") {
          return [
            { id: "u1", type: "user", text: "first" },
            { id: "a1", type: "assistant", content: [{ type: "text", text: "r1" }] },
          ];
        }
        return [
          { id: "u1", type: "user", text: "first" },
          { id: "a1", type: "assistant", content: [{ type: "text", text: "r1" }] },
          { id: "u2", type: "user", text: "second" },
        ];
      },
    });
    const ctl = new ChatController("ws_1", client);
    ctl.host = makeHost(calls);
    await ctl.start();
    ctl.sessionId = "ses_1";
    await ctl.resync();
    ctl.turnChanged = { 0: ["a.txt"] };
    calls.length = 0;

    const ok = await ctl.forkAndResend("u2", "forked second");
    expect(ok).toBe(true);
    expect(ctl.sessionId).toBe("ses_fork_1");
    expect(ctl.turnChanged).toEqual({});
    expect(calls).toEqual([
      "flushSaves",
      "forkSession:ses_1:u2",
      "listMessages:ses_fork_1",
      "sendPrompt:ses_fork_1:forked second",
    ]);
    expect(ctl.chat.messages.filter((m) => m.kind === "user").map((m: any) => m.text)).toEqual([
      "first",
      "forked second",
    ]);
    ctl.dispose();
  });

  test("forkAndResend keeps original sessionId on failure", async () => {
    const { client, calls } = makeClient({
      forkSession: async () => {
        throw new AgentApiError(500, undefined, "fork failed");
      },
    });
    const ctl = new ChatController("ws_1", client);
    await ctl.start();
    ctl.sessionId = "ses_1";
    ctl.chat.messages = [{ kind: "user", id: "u1", text: "first" }];
    calls.length = 0;

    const ok = await ctl.forkAndResend("u1", "edited");
    expect(ok).toBe(false);
    expect(ctl.sessionId).toBe("ses_1");
    expect(ctl.chat.messages.some((m) => m.kind === "error")).toBe(true);
    ctl.dispose();
  });

  test("rejects blank prompt without calling API", async () => {
    const { client, calls } = makeClient();
    const ctl = new ChatController("ws_1", client);
    await ctl.start();
    ctl.sessionId = "ses_1";
    calls.length = 0;

    expect(await ctl.rewindAndResend("u1", "   ")).toBe(false);
    expect(await ctl.forkAndResend("u1", "\n\t")).toBe(false);
    expect(calls).toEqual([]);
    ctl.dispose();
  });
});
