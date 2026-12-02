import { describe, expect, test } from "bun:test";
import type { AgentClient, ConnState, SessionInfo } from "./api";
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
    sendPrompt: async () => "msg_u1",
    interrupt: async () => {},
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
});
