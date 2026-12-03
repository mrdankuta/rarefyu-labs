import { describe, expect, test } from "bun:test";
import type { AgentClient, ConnState, SessionInfo } from "./api";
import type { EditHost } from "./edits";
import type { AgentEvent } from "./events";
import { AgentApiError } from "./errors";
import { chatStatus } from "./status";

// Minimal Svelte 5 rune stubs so ChatController can be instantiated directly in bun:test.
(globalThis as any).$state ??= <T>(v: T): T => v;
(globalThis as any).$derived ??= <T>(v: T): T => v;

const { ChatController } = await import("./chat.svelte");

function makeMockClient(overrides: Partial<AgentClient> = {}) {
  let handlers: {
    onEvent(e: AgentEvent): void;
    onState(s: ConnState): void;
    onConnect?(): void;
    onReconnect(): void;
    onFail?(status: number): void;
  } | null = null;

  const client: AgentClient = {
    ensure: async () => ({ state: "healthy", keyed: true }),
    status: async () => ({ state: "healthy", keyed: true }),
    createSession: async () => ({ id: "ses_1" }),
    listSessions: async () => [],
    getSession: async (id) => ({ id }),
    renameSession: async () => {},
    deleteSession: async () => {},
    sendPrompt: async () => "msg_u1",
    interrupt: async () => {},
    revertSession: async () => {},
    forkSession: async () => ({ id: "ses_fork_1" }),
    listMessages: async () => [],
    activeSessionIds: async () => new Set(),
    location: async () => ["/workspace"],
    listPermissions: async () => [],
    replyPermission: async () => {},
    replyQuestion: async () => {},
    rejectQuestion: async () => {},
    subscribe(h) {
      handlers = h;
      return Object.assign(() => { handlers = null; }, { nudge: () => {} });
    },
    ...overrides,
  };

  return {
    client,
    emitEvent: (e: AgentEvent) => handlers?.onEvent(e),
    emitState: (s: ConnState) => handlers?.onState(s),
    emitConnect: () => { handlers?.onState("live"); handlers?.onConnect?.(); },
    emitReconnect: () => { handlers?.onState("live"); handlers?.onReconnect(); },
  };
}

describe("ChatController stuck-spinner & resilience (#84)", () => {
  test("initial SSE connect resyncs active session state when a session already exists", async () => {
    const wid = `w-init-${Date.now()}`;
    globalThis.localStorage?.setItem?.(`rfy_chat_session:${wid}`, "ses_existing");
    let listMsgCalls = 0;
    const mock = makeMockClient({
      getSession: async (id) => ({ id }),
      listMessages: async () => {
        listMsgCalls++;
        return [
          { id: "u1", type: "user", text: "hi" },
          { id: "a1", type: "assistant", content: [{ type: "text", text: "Already done" }] },
        ];
      },
      activeSessionIds: async () => new Set(),
    });
    const ctl = new ChatController(wid, mock.client);
    // Simulate restore setting sessionId before SSE connects, or initial connect firing after restore
    await ctl.start();
    // Manually set sessionId if localStorage isn't present in bun:test
    if (!ctl.sessionId) {
      (ctl as any).sessionId = "ses_existing";
    }
    const before = listMsgCalls;
    mock.emitConnect();
    await Bun.sleep(20);
    expect(listMsgCalls).toBeGreaterThan(before);
    expect(ctl.chat.running).toBe(false);
    expect(ctl.chat.messages.some((m) => m.kind === "assistant")).toBe(true);
    ctl.dispose();
  });

  test("periodic reconciliation clears spinner if server is already idle", async () => {
    let active = true;
    let msgs: any[] = [{ id: "u1", type: "user", text: "build" }];
    let turnEnded = 0;
    const mock = makeMockClient({
      activeSessionIds: async () => (active ? new Set(["ses_1"]) : new Set()),
      listMessages: async () => msgs,
    });
    const ctl = new ChatController("w-poll", mock.client, { reconcileMs: 25 });
    ctl.onTurnEnd = () => { turnEnded++; };
    await ctl.start();
    mock.emitConnect();
    await ctl.send("build");
    expect(ctl.chat.running).toBe(true);

    // Server finishes without emitting SSE end event
    active = false;
    msgs = [
      { id: "u1", type: "user", text: "build" },
      { id: "a1", type: "assistant", content: [{ type: "text", text: "Done silently" }] },
    ];
    await Bun.sleep(90);
    expect(ctl.chat.running).toBe(false);
    expect(turnEnded).toBe(1);
    expect(ctl.chat.messages.some((m) => m.kind === "assistant")).toBe(true);
    ctl.dispose();
  });

  test("stop() reconciles state even when conn === 'live' and server emits no interrupt event", async () => {
    let active = true;
    let interrupted = 0;
    const mock = makeMockClient({
      interrupt: async () => { interrupted++; active = false; },
      activeSessionIds: async () => (active ? new Set(["ses_1"]) : new Set()),
      listMessages: async () => [
        { id: "u1", type: "user", text: "loop" },
        { id: "i1", type: "idle", outcome: "interrupted" },
      ],
    });
    const ctl = new ChatController("w-stop", mock.client, { reconcileMs: 5000, stopReconcileMs: 25 });
    await ctl.start();
    mock.emitConnect();
    expect(ctl.conn).toBe("live");
    await ctl.send("loop");
    expect(ctl.chat.running).toBe(true);

    await ctl.stop();
    expect(interrupted).toBe(1);
    await Bun.sleep(70);
    expect(ctl.chat.running).toBe(false);
    expect(ctl.chat.messages.some((m) => m.kind === "stopped")).toBe(true);
    ctl.dispose();
  });

  test("resync() retries transient failures with backoff and clears stale running state", async () => {
    let attempts = 0;
    const mock = makeMockClient({
      activeSessionIds: async () => new Set(),
      listMessages: async () => {
        attempts++;
        if (attempts < 3) throw new AgentApiError(502, "unhealthy", "transient");
        return [
          { id: "u1", type: "user", text: "hi" },
          { id: "a1", type: "assistant", content: [{ type: "text", text: "Recovered" }] },
        ];
      },
    });
    const ctl = new ChatController("w-retry", mock.client, { reconcileMs: 5000, resyncBackoffMs: 15, maxResyncRetries: 4 });
    await ctl.start();
    mock.emitConnect();
    await ctl.send("hi");
    expect(ctl.chat.running).toBe(true);

    await ctl.resync();
    expect(ctl.chat.running).toBe(true); // first attempt failed
    await Bun.sleep(100);
    expect(attempts).toBe(3);
    expect(ctl.chat.running).toBe(false);
    expect(ctl.chat.messages.some((m) => m.kind === "assistant")).toBe(true);
    ctl.dispose();
  });

  test("child-session permission.asked surfaces and replies to the child session ID", async () => {
    const replies: { sid: string; req: string; decision: string }[] = [];
    const sessions: SessionInfo[] = [
      { id: "ses_1" },
      { id: "ses_child", parentID: "ses_1" },
    ];
    const mock = makeMockClient({
      listSessions: async () => sessions,
      getSession: async (id) => sessions.find((s) => s.id === id) ?? null,
      listPermissions: async (sid) => (sid === "ses_child" ? [{ id: "per_c1", sessionID: "ses_child", action: "shell", resources: ["ls"] }] : []),
      replyPermission: async (sid, req, decision) => { replies.push({ sid, req, decision }); },
      activeSessionIds: async () => new Set(["ses_1"]),
    });
    const ctl = new ChatController("w-child", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    mock.emitConnect();
    await ctl.send("delegate");

    // Live permission.asked from child session
    mock.emitEvent({
      type: "permission.asked",
      data: { id: "per_c1", sessionID: "ses_child", action: "shell", resources: ["ls"] },
    });
    await Bun.sleep(20);
    expect(ctl.chat.permissions).toHaveLength(1);
    expect(ctl.chat.permissions[0]).toMatchObject({ id: "per_c1", sessionId: "ses_child" });
    expect(chatStatus({ phase: ctl.phase, conn: ctl.reconnecting ? "reconnecting" : "live", agent: ctl.agent, running: ctl.chat.running, pendingPermissions: ctl.chat.permissions.length, pendingQuestions: ctl.chat.questions.length }).kind).toBe("waiting");

    await ctl.answerPermission("per_c1", "once");
    expect(replies).toEqual([{ sid: "ses_child", req: "per_c1", decision: "once" }]);
    expect(ctl.chat.permissions).toHaveLength(0);
    ctl.dispose();
  });

  test("question.asked surfaces in chat.questions and answerQuestion / dismissQuestion clears it", async () => {
    const answered: { id: string; answers: string[][] }[] = [];
    const rejected: string[] = [];
    const mock = makeMockClient({
      replyQuestion: async (id, answers) => { answered.push({ id, answers }); },
      rejectQuestion: async (id) => { rejected.push(id); },
    });
    const ctl = new ChatController("w-q", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    mock.emitConnect();
    await ctl.send("ask me");

    mock.emitEvent({
      type: "question.asked",
      data: {
        id: "q_1",
        sessionID: "ses_1",
        questions: [{ header: "Color", question: "Pick a color", options: [{ label: "Teal" }] }],
      },
    });
    expect(ctl.chat.questions).toHaveLength(1);
    expect(chatStatus({ phase: ctl.phase, conn: ctl.reconnecting ? "reconnecting" : "live", agent: ctl.agent, running: ctl.chat.running, pendingPermissions: ctl.chat.permissions.length, pendingQuestions: ctl.chat.questions.length }).kind).toBe("waiting");

    await ctl.answerQuestion("q_1", [["Teal"]]);
    expect(answered).toEqual([{ id: "q_1", answers: [["Teal"]] }]);
    expect(ctl.chat.questions).toHaveLength(0);

    mock.emitEvent({
      type: "question.asked",
      data: { id: "q_2", sessionID: "ses_1", question: "Another?" },
    });
    expect(ctl.chat.questions).toHaveLength(1);
    await ctl.dismissQuestion("q_2");
    expect(rejected).toEqual(["q_2"]);
    expect(ctl.chat.questions).toHaveLength(0);
    ctl.dispose();
  });

  test("form.created (OpenCode 2.4.1 question tool) surfaces, hydrates on resync, and answerForm/cancelForm clear it", async () => {
    const replied: { sid: string; fid: string; answer: Record<string, unknown> }[] = [];
    const cancelled: { sid: string; fid: string }[] = [];
    let serverForms: any[] = [
      { id: "frm_hist", sessionID: "ses_1", title: "Starting point", fields: [{ key: "start", type: "string", title: "What are you building?" }] },
    ];
    const mock = makeMockClient({
      listForms: async () => serverForms,
      replyForm: async (sid, fid, answer) => {
        replied.push({ sid, fid, answer });
        serverForms = serverForms.filter((f) => f.id !== fid);
      },
      cancelForm: async (sid, fid) => {
        cancelled.push({ sid, fid });
        serverForms = serverForms.filter((f) => f.id !== fid);
      },
    });
    const ctl = new ChatController("w-form", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    mock.emitConnect();
    await ctl.send("grill me");
    await ctl.resync();
    expect(ctl.chat.forms).toHaveLength(1);
    expect(ctl.chat.forms[0]?.id).toBe("frm_hist");

    await ctl.answerForm("frm_hist", { start: "A roguelike" });
    expect(replied).toEqual([{ sid: "ses_1", fid: "frm_hist", answer: { start: "A roguelike" } }]);
    expect(ctl.chat.forms).toHaveLength(0);

    // Live form.created event (sessionID nested inside data.form, not top-level data)
    mock.emitEvent({
      type: "form.created",
      data: {
        form: {
          id: "frm_live",
          sessionID: "ses_1",
          title: "Next",
          fields: [{ key: "confirm", type: "boolean", title: "Proceed?" }],
        },
      },
    });
    expect(ctl.chat.forms).toHaveLength(1);
    await ctl.cancelForm("frm_live");
    expect(cancelled).toEqual([{ sid: "ses_1", fid: "frm_live" }]);
    expect(ctl.chat.forms).toHaveLength(0);
    ctl.dispose();
  });
});

describe("ChatController conversation history (#86)", () => {
  test("loadSessions filters child sessions, sorts newest first, and tracks active sessions", async () => {
    const mock = makeMockClient({
      listSessions: async () => [
        { id: "ses_old", title: "First chat", time: { created: 1000, updated: 2000 } },
        { id: "ses_child", parentID: "ses_new", title: "Subagent", time: { created: 5000, updated: 9000 } },
        { id: "ses_new", title: "Second chat", time: { created: 3000, updated: 4000 } },
      ],
      activeSessionIds: async () => new Set(["ses_new"]),
    });
    const ctl = new ChatController("w-list", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    expect(ctl.sessions.map((s) => s.id)).toEqual(["ses_new", "ses_old"]);
    expect(ctl.activeSessions.has("ses_new")).toBe(true);
    expect(ctl.activeSessions.has("ses_old")).toBe(false);
    ctl.dispose();
  });

  test("selectSession resumes an earlier conversation, persists to localStorage, and loads messages", async () => {
    const store = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    };
    try {
      const mock = makeMockClient({
        listSessions: async () => [
          { id: "ses_a", title: "Alpha", time: { updated: 1000 } },
          { id: "ses_b", title: "Beta", time: { updated: 2000 } },
        ],
        listMessages: async (id) =>
          id === "ses_a"
            ? [{ id: "u1", type: "user", text: "from alpha" }, { id: "a1", type: "assistant", content: [{ type: "text", text: "reply alpha" }] }]
            : [{ id: "u2", type: "user", text: "from beta" }],
      });
      const ctl = new ChatController("w-select", mock.client, { reconcileMs: 5000 });
      await ctl.start();
      await ctl.selectSession("ses_a");
      expect(ctl.sessionId).toBe("ses_a");
      expect(ctl.chat.title).toBe("Alpha");
      expect(store.get("rfy_chat_session:w-select")).toBe("ses_a");
      expect(ctl.chat.messages.map((m) => (m.kind === "user" ? m.text : m.kind))).toEqual(["from alpha", "assistant"]);

      await ctl.selectSession("ses_b");
      expect(ctl.sessionId).toBe("ses_b");
      expect(ctl.chat.title).toBe("Beta");
      expect(store.get("rfy_chat_session:w-select")).toBe("ses_b");
      expect(ctl.chat.messages.map((m) => (m.kind === "user" ? m.text : m.kind))).toEqual(["from beta"]);
      ctl.dispose();
    } finally {
      (globalThis as any).localStorage = prevStorage;
    }
  });

  test("newConversation keeps older sessions in the list", async () => {
    let nextId = 0;
    const mock = makeMockClient({
      createSession: async () => ({ id: `ses_${++nextId}`, time: { created: nextId * 1000, updated: nextId * 1000 } }),
    });
    const ctl = new ChatController("w-new", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    mock.emitConnect();
    await ctl.send("first message");
    expect(ctl.sessionId).toBe("ses_1");
    expect(ctl.sessions.map((s) => s.id)).toEqual(["ses_1"]);

    await ctl.newConversation();
    expect(ctl.sessionId).toBeNull();
    expect(ctl.chat.messages).toEqual([]);
    expect(ctl.sessions.map((s) => s.id)).toEqual(["ses_1"]);
    ctl.dispose();
  });

  test("renameSession and deleteSession update sessions and active state", async () => {
    const renamed: { id: string; title: string }[] = [];
    const deleted: string[] = [];
    const mock = makeMockClient({
      listSessions: async () => [
        { id: "ses_1", title: "Old name", time: { updated: 1000 } },
        { id: "ses_2", title: "Other", time: { updated: 2000 } },
      ],
      renameSession: async (id, title) => { renamed.push({ id, title }); },
      deleteSession: async (id) => { deleted.push(id); },
    });
    const ctl = new ChatController("w-ops", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    await ctl.selectSession("ses_1");

    expect(await ctl.renameSession("ses_1", "  Renamed chat  ")).toBe(true);
    expect(renamed).toEqual([{ id: "ses_1", title: "Renamed chat" }]);
    expect(ctl.chat.title).toBe("Renamed chat");
    expect(ctl.sessions.find((s) => s.id === "ses_1")?.title).toBe("Renamed chat");

    // Deleting non-active session keeps active session
    expect(await ctl.deleteSession("ses_2")).toBe(true);
    expect(deleted).toEqual(["ses_2"]);
    expect(ctl.sessions.map((s) => s.id)).toEqual(["ses_1"]);
    expect(ctl.sessionId).toBe("ses_1");

    // Deleting active session clears transcript and sessionId
    expect(await ctl.deleteSession("ses_1")).toBe(true);
    expect(deleted).toEqual(["ses_2", "ses_1"]);
    expect(ctl.sessions).toEqual([]);
    expect(ctl.sessionId).toBeNull();
    expect(ctl.chat.messages).toEqual([]);
    ctl.dispose();
  });

  test("live SSE session.renamed, session.created, session.deleted, and execution events update list and active title", async () => {
    const mock = makeMockClient({
      listSessions: async () => [{ id: "ses_1", title: "Initial", time: { updated: 1000 } }],
    });
    const ctl = new ChatController("w-sse", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    await ctl.selectSession("ses_1");
    mock.emitConnect();

    mock.emitEvent({ type: "session.renamed", data: { sessionID: "ses_1", title: "Auto Title" } });
    expect(ctl.chat.title).toBe("Auto Title");
    expect(ctl.sessions.find((s) => s.id === "ses_1")?.title).toBe("Auto Title");

    mock.emitEvent({ type: "session.created", data: { sessionID: "ses_bg", title: "Background" } });
    expect(ctl.sessions.map((s) => s.id)).toContain("ses_bg");

    mock.emitEvent({ type: "session.execution.started", data: { sessionID: "ses_bg" } });
    expect(ctl.activeSessions.has("ses_bg")).toBe(true);
    mock.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "ses_bg" } });
    expect(ctl.activeSessions.has("ses_bg")).toBe(false);

    mock.emitEvent({ type: "session.deleted", data: { sessionID: "ses_bg" } });
    expect(ctl.sessions.map((s) => s.id)).not.toContain("ses_bg");
    ctl.dispose();
  });

  test("setCwd updates directory, moves active session, refreshes vcs badge, and re-normalizes tool paths", async () => {
    let dir = "";
    const dirsSeen: string[] = [];
    const moved: { sid: string; dir?: string }[] = [];
    const mock = makeMockClient({
      location: async () => ["/workspace"],
      vcs: async () => (dir === "subapp" ? { branch: "feature-sub", worktree: "/workspace/subapp" } : { branch: "main" }),
      setDirectory: (d: string) => { dir = d; dirsSeen.push(d); },
      getDirectory: () => dir,
      moveSession: async (sid: string, d?: string) => { moved.push({ sid, dir: d }); },
      createSession: async () => ({ id: "ses_cwd", time: { created: 1000, updated: 1000 } }),
      sendPrompt: async () => "u_1",
      listMessages: async () => [
        { type: "user", id: "u_1", text: "edit" },
        { type: "assistant", id: "a_1", content: [{ type: "tool", id: "t_1", name: "edit", state: { status: "completed", input: { path: "/workspace/subapp/index.ts" } } }] },
      ],
    } as any);

    const ctl = new ChatController("w-cwd", mock.client, { reconcileMs: 5000 });
    await ctl.start();
    expect(ctl.cwd).toBe("");
    expect(ctl.vcs).toEqual({ branch: "main" });

    await ctl.send("edit");
    await ctl.setCwd("./subapp/");
    expect(ctl.cwd).toBe("subapp");
    expect(ctl.chat.cwd).toBe("subapp");
    expect(dirsSeen).toContain("subapp");
    expect(moved).toEqual([{ sid: "ses_cwd", dir: "subapp" }]);
    expect(ctl.vcs).toEqual({ branch: "feature-sub", worktree: "/workspace/subapp" });

    // Wait a microtask for void this.resync() to finish
    await new Promise((r) => setTimeout(r, 10));
    const asst = ctl.chat.messages.find((m) => m.kind === "assistant") as any;
    expect(asst?.parts?.[0]?.label).toBe("Editing index.ts");
    ctl.dispose();
  });
});

function makeClient(overrides: Partial<AgentClient> = {}) {
  const calls: string[] = [];
  const client: AgentClient = {
    ensure: async () => ({ state: "healthy", keyed: true }),
    status: async () => ({ state: "healthy", keyed: true }),
    createSession: async () => ({ id: "ses_1" }),
    listSessions: async () => [],
    getSession: async (id) => ({ id }),
    renameSession: async () => {},
    deleteSession: async () => {},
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
    replyQuestion: async () => {},
    rejectQuestion: async () => {},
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

  test("loadCommands populates ctl.commands on start and refreshes on setCwd", async () => {
    let cmdCalls = 0;
    const { client } = makeClient({
      listCommands: async () => {
        cmdCalls++;
        return [
          { name: "tdd", description: "Test-driven development", source: "skill" },
          { name: "new", description: "Start a new conversation", source: "builtin" },
        ];
      },
    });
    const ctl = new ChatController("ws_cmds", client);
    await ctl.start();
    await Bun.sleep(10);
    expect(cmdCalls).toBeGreaterThanOrEqual(1);
    expect(ctl.commands.map((c) => c.name)).toEqual(["tdd", "new"]);

    const before = cmdCalls;
    await ctl.setCwd("apps/web");
    await Bun.sleep(10);
    expect(cmdCalls).toBe(before + 1);
    ctl.dispose();
  });

  test("send uploads attachments via host.uploadAttachment, sends files to prompt, and renders attachment chips", async () => {
    const sentPrompts: { sid: string; text: string; files?: unknown }[] = [];
    const { client } = makeClient({
      sendPrompt: async (sid, text, files) => {
        sentPrompts.push({ sid, text, files });
        return "u_att";
      },
    });
    const ctl = new ChatController("ws_att", client);
    const uploads: { name: string; cwd: string }[] = [];
    ctl.host = {
      change: () => undefined,
      resolution: () => undefined,
      version: () => 0,
      versions: () => new Map(),
      hasBaseline: () => false,
      syncNow: async () => {},
      flushSaves: async () => {},
      keep: async () => {},
      undo: async () => {},
      viewDiff: async () => {},
      openFile: async () => {},
      uploadAttachment: async (file, cwd) => {
        uploads.push({ name: file.name, cwd });
        return { path: `.lab/attachments/1-${file.name}`, name: file.name, mime: file.type || "image/png" };
      },
    };

    await ctl.start();
    const img = new File(["pngbytes"], "mockup.png", { type: "image/png" });
    await ctl.send("", [img]);

    expect(uploads).toEqual([{ name: "mockup.png", cwd: "" }]);
    expect(sentPrompts).toEqual([
      {
        sid: "ses_1",
        text: "Please inspect the attached file(s).",
        files: [{ uri: ".lab/attachments/1-mockup.png", name: "mockup.png", mime: "image/png" }],
      },
    ]);
    const userMsg = ctl.chat.messages.find((m) => m.kind === "user");
    expect(userMsg).toMatchObject({
      kind: "user",
      id: "u_att",
      text: "Please inspect the attached file(s).",
      attachments: [{ name: "mockup.png", mime: "image/png" }],
    });
    ctl.dispose();
  });
});
