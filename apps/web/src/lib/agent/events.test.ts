import { describe, expect, test } from "bun:test";
import { addPendingUser, adoptUserId, applyEvent, mergeSnapshot, modelOf, newChatState, parseTokenUsage, stateFromMessages, toolLabel, type AgentEvent, type ChatState } from "./events";
import { ERR } from "./errors";

const ev = (type: string, data: Record<string, unknown> = {}): AgentEvent => ({ type, data: { sessionID: "ses_1", ...data } });
const run = (st: ChatState, evs: AgentEvent[]) => { for (const e of evs) applyEvent(st, e); return st; };
const A = "msg_a1";

describe("applyEvent (shapes captured from opencode 2.4.1)", () => {
  test("streams text into one assistant message and ends the turn", () => {
    const st = run(newChatState(), [
      ev("session.execution.started"),
      ev("session.step.started", { assistantMessageID: A, agent: "build" }),
      ev("session.text.started", { assistantMessageID: A, ordinal: 0 }),
      ev("session.text.delta", { assistantMessageID: A, ordinal: 0, delta: "Hello " }),
      ev("session.text.delta", { assistantMessageID: A, ordinal: 0, delta: "world" }),
    ]);
    expect(st.running).toBe(true);
    expect(st.messages).toHaveLength(1);
    expect((st.messages[0] as any).parts[0].text).toBe("Hello world");
    run(st, [ev("session.text.ended", { assistantMessageID: A, ordinal: 0, text: "Hello world!" }), ev("session.execution.succeeded")]);
    expect((st.messages[0] as any).parts[0].text).toBe("Hello world!"); // final text is authoritative
    expect(st.running).toBe(false);
  });

  test("tool call: running line with a human label, then done", () => {
    const st = run(newChatState(), [
      ev("session.step.started", { assistantMessageID: A }),
      ev("session.tool.input.started", { assistantMessageID: A, id: "call_1", name: "write" }),
      ev("session.tool.called", { assistantMessageID: A, id: "call_1", input: { path: "hello.txt", content: "x" } }),
    ]);
    const tool = (st.messages[0] as any).parts[0];
    expect(tool).toMatchObject({ type: "tool", name: "write", status: "running", label: "Writing hello.txt" });
    run(st, [ev("session.tool.success", { assistantMessageID: A, id: "call_1", content: [{ type: "text", text: "Created" }] })]);
    expect(tool.status).toBe("done");
    expect(JSON.stringify(st)).not.toContain("Created"); // tool output is not shown in the compact line
  });

  test("failed tool is marked error", () => {
    const st = run(newChatState(), [ev("session.tool.input.started", { assistantMessageID: A, id: "c", name: "bash" }), ev("session.tool.failed", { assistantMessageID: A, id: "c", error: { type: "tool.execution", message: "x" } })]);
    expect((st.messages[0] as any).parts[0].status).toBe("error");
  });

  test("user stop: interrupted event ends the turn with a stopped note, no error", () => {
    const st = run(newChatState(), [ev("session.execution.started"), ev("session.step.failed", { assistantMessageID: A, error: { type: "aborted", message: "Step interrupted" } }), ev("session.execution.interrupted", { reason: "user" })]);
    expect(st.running).toBe(false);
    expect(st.messages.map((m) => m.kind)).toEqual(["stopped"]); // step.failed (aborted) adds nothing
  });

  test("429/500 retry.scheduled shows a retry notice that clears on the next token", () => {
    const st = run(newChatState(), [
      ev("session.execution.started"),
      ev("session.retry.scheduled", { assistantMessageID: A, attempt: 2, at: 1, error: { type: "provider.rate-limit", message: "m", status: 429 } }),
    ]);
    expect(st.retry).toEqual({ error: ERR.rate_limit, attempt: 2 });
    expect(st.running).toBe(true);
    run(st, [ev("session.step.first-token", { assistantMessageID: A })]);
    expect(st.retry).toBeNull();
  });

  test("execution.failed pushes a plain-language error and stops running", () => {
    const st = run(newChatState(), [ev("session.execution.started"), ev("session.execution.failed", { error: { type: "provider.auth", message: "stub 401", status: 401 } })]);
    expect(st.running).toBe(false);
    expect(st.messages.at(-1)).toMatchObject({ kind: "error", error: ERR.auth });
  });

  test("provider 500 final failure", () => {
    const st = run(newChatState(), [ev("session.execution.failed", { error: { type: "provider.internal", message: "m", status: 500 } })]);
    expect(st.messages.at(-1)).toMatchObject({ kind: "error", error: ERR.model });
  });

  test("user echo from SSE does not duplicate the optimistic bubble", () => {
    const st = newChatState();
    const local = addPendingUser(st, "hi");
    applyEvent(st, ev("session.inbox.enqueued", { inboxID: "msg_u1", item: { type: "user", payload: { text: "hi" } } }));
    expect(st.messages).toHaveLength(1);
    expect(st.messages[0]).toMatchObject({ id: "msg_u1", pending: false });
    adoptUserId(st, local, "msg_u1"); // POST response arrives after: no-op
    expect(st.messages).toHaveLength(1);
  });

  test("prompt from elsewhere (other surface) is added; session.renamed updates title; unknown events ignored", () => {
    const st = run(newChatState(), [
      ev("session.inbox.enqueued", { inboxID: "msg_u2", item: { type: "user", payload: { text: "from terminal" } } }),
      ev("session.usage.updated"),
      ev("session.renamed", { title: "Auto-generated title" }),
      ev("session.unknown.event"),
    ]);
    expect(st.messages).toEqual([{ kind: "user", id: "msg_u2", text: "from terminal" }]);
    expect(st.title).toBe("Auto-generated title");
  });

  test("mergeSnapshot preserves live title across resync", () => {
    const old = newChatState();
    applyEvent(old, ev("session.renamed", { title: "My live title" }));
    const merged = mergeSnapshot(stateFromMessages([{ id: "u1", type: "user", text: "hi" }]), old);
    expect(merged.title).toBe("My live title");
  });

  test("live turn-end events finalize lingering running tool spinners", () => {
    for (const end of ["session.execution.succeeded", "session.execution.interrupted", "session.execution.failed"]) {
      const st = run(newChatState(), [
        ev("session.execution.started"),
        ev("session.tool.input.started", { assistantMessageID: A, id: "t1", name: "bash" }),
        ev(end, end.endsWith("failed") ? { error: { type: "aborted" } } : {}),
      ]);
      expect(st.running).toBe(false);
      expect((st.messages[0] as any).parts[0].status).toBe("error");
    }
  });

  test("session.step.failed (non-abort) clears running, finalizes tools, pushes deduped error", () => {
    const st = run(newChatState(), [
      ev("session.execution.started"),
      ev("session.tool.input.started", { assistantMessageID: A, id: "t1", name: "bash" }),
      ev("session.step.failed", { assistantMessageID: A, error: { type: "provider.internal", status: 500 } }),
      ev("session.execution.failed", { error: { type: "provider.internal", status: 500 } }),
    ]);
    expect(st.running).toBe(false);
    expect((st.messages[0] as any).parts[0].status).toBe("error");
    expect(st.messages.filter((m) => m.kind === "error")).toHaveLength(1);
    expect(st.messages.at(-1)).toMatchObject({ kind: "error", error: ERR.model });
  });

  test("question.asked adds a question card; question.replied / rejected removes it", () => {
    const st = run(newChatState(), [
      ev("session.execution.started"),
      ev("question.asked", { id: "q1", questions: [{ header: "Choice", question: "Which one?", options: [{ label: "A" }] }] }),
    ]);
    expect(st.questions).toHaveLength(1);
    expect(st.questions[0]).toMatchObject({ id: "q1", status: "pending" });
    applyEvent(st, ev("question.replied", { requestID: "q1" }));
    expect(st.questions).toHaveLength(0);
    applyEvent(st, ev("question.asked", { id: "q2", question: "Proceed?" }));
    expect(st.questions).toHaveLength(1);
    applyEvent(st, ev("question.rejected", { requestID: "q2" }));
    expect(st.questions).toHaveLength(0);
  });
  test("form.created, form.replied, and form.cancelled manage pending forms; permission.rejected clears permissions", () => {
    const st = run(newChatState(), [
      ev("session.execution.started", { assistantMessageID: A }),
      ev("permission.asked", { id: "perm_1", sessionID: "ses_1", permission: "bash" }),
      ev("form.created", {
        form: {
          id: "frm_1",
          sessionID: "ses_1",
          title: "Choose",
          fields: [{ key: "mode", type: "string", title: "Mode", options: [{ value: "a", label: "A" }] }],
        },
      }),
    ]);
    expect(st.permissions).toHaveLength(1);
    expect(st.forms).toHaveLength(1);
    expect(st.forms[0]).toMatchObject({ id: "frm_1", sessionId: "ses_1", title: "Choose", status: "pending" });

    applyEvent(st, ev("permission.rejected", { requestID: "perm_1" }));
    expect(st.permissions).toHaveLength(0);

    applyEvent(st, ev("form.replied", { id: "frm_1", sessionID: "ses_1", answer: { mode: "a" } }));
    expect(st.forms).toHaveLength(0);

    applyEvent(st, ev("form.created", {
      form: { id: "frm_2", sessionID: "ses_1", title: "Again", fields: [{ key: "ok", type: "boolean" }] },
    }));
    expect(st.forms).toHaveLength(1);
    applyEvent(st, ev("form.cancelled", { id: "frm_2", sessionID: "ses_1" }));
    expect(st.forms).toHaveLength(0);
  });
});

describe("toolLabel", () => {
  test.each([
    ["read", { path: "src/a.ts" }, "Reading src/a.ts"],
    ["edit", { filePath: "index.html" }, "Editing index.html"],
    ["bash", { command: "npm   install" }, "Running npm install"],
    ["grep", { pattern: "TODO" }, "Searching for TODO"],
    ["glob", { pattern: "**/*.css" }, "Looking through **/*.css"],
    ["mystery", {}, "Using mystery"],
  ])("%s", (n, input, want) => expect(toolLabel(n as string, input as any)).toBe(want));
  test("long commands are clipped", () => expect(toolLabel("bash", { command: "x".repeat(300) }).length).toBeLessThan(90));
});

describe("stateFromMessages (history, oldest first)", () => {
  const hist = [
    { id: "u1", type: "user", text: "make a file", time: {} },
    { id: "a1", type: "assistant", content: [{ type: "tool", id: "c1", name: "write", state: { status: "completed", input: { path: "hello.txt" }, content: [] } }] },
    { id: "a2", type: "assistant", content: [{ type: "text", text: "Done." }] },
    { id: "i1", type: "idle", outcome: "succeeded" },
    { id: "u2", type: "user", text: "again [[401]]" },
    { id: "a3", type: "assistant", content: [], finish: "error", error: { type: "provider.auth", message: "x", status: 401 } },
    { id: "i2", type: "idle", outcome: "failed", error: { type: "provider.auth", message: "x", status: 401 } },
    { id: "u3", type: "user", text: "slow" },
    { id: "i3", type: "idle", outcome: "interrupted" },
  ];
  test("rebuilds transcript: user, tool line, reply, error, stopped", () => {
    const st = stateFromMessages(hist);
    expect(st.messages.map((m) => m.kind)).toEqual(["user", "assistant", "assistant", "user", "error", "user", "stopped"]);
    expect((st.messages[1] as any).parts[0]).toMatchObject({ type: "tool", status: "done", label: "Writing hello.txt" });
    expect((st.messages[4] as any).error).toBe(ERR.auth);
    expect(st.running).toBe(false);
  });
  test("a turn still running on the server restores the working state and retry notice", () => {
    const st = stateFromMessages([{ id: "u", type: "user", text: "x" }, { id: "a", type: "assistant", content: [], retry: { attempt: 3, at: 1, error: { type: "provider.rate-limit", message: "m", status: 429 } } }], true);
    expect(st.running).toBe(true);
    expect(st.retry).toEqual({ error: ERR.rate_limit, attempt: 3 });
  });
  test("an unfinished tool in a finished turn does not spin forever", () => {
    const st = stateFromMessages([{ id: "a", type: "assistant", content: [{ type: "tool", id: "c", name: "bash", state: { status: "running", input: {} } }] }], false);
    expect((st.messages[0] as any).parts[0].status).toBe("error");
  });
});

describe("modelOf", () => {
  test("newest assistant message that names a model", () => {
    expect(modelOf([{ type: "assistant", model: { id: "a", providerID: "p" } }, { type: "assistant", model: { id: "b" } }, { type: "idle" }])).toBe("b");
    expect(modelOf([{ type: "user" }, { type: "assistant" }])).toBeNull();
  });
});

describe("token usage tracking", () => {
  test("parseTokenUsage handles nested cache, reasoning, camelCase/snake_case, and invalid inputs", () => {
    expect(parseTokenUsage({ input: 1000, output: 200, reasoning: 50, cache: { read: 500, write: 100 } })).toEqual({
      input: 1000,
      output: 250,
      cacheRead: 500,
      cacheWrite: 100,
      total: 1850,
    });
    expect(parseTokenUsage({ input_tokens: 400, output_tokens: 100, cached_input_tokens: 50, total_tokens: 600 })).toEqual({
      input: 400,
      output: 100,
      cacheRead: 50,
      cacheWrite: 0,
      total: 600,
    });
    expect(parseTokenUsage(null)).toBeNull();
    expect(parseTokenUsage({})).toBeNull();
    expect(parseTokenUsage({ input: -5 })).toBeNull();
  });

  test("session.usage.updated updates chat usage; empty payload is a no-op", () => {
    const st = newChatState();
    applyEvent(st, ev("session.usage.updated"));
    expect(st.usage).toBeNull();
    applyEvent(st, ev("session.usage.updated", { tokens: { input: 800, output: 200, cache: { read: 100, write: 50 } } }));
    expect(st.usage).toEqual({ input: 800, output: 200, cacheRead: 100, cacheWrite: 50, total: 1150 });
    applyEvent(st, ev("session.usage.updated", { usage: { inputTokens: 1200, outputTokens: 300 } }));
    expect(st.usage).toEqual({ input: 1200, output: 300, cacheRead: 0, cacheWrite: 0, total: 1500 });
  });

  test("stateFromMessages hydrates usage from the newest assistant message with non-zero usage", () => {
    const st = stateFromMessages([
      { id: "u1", type: "user", text: "hi" },
      { id: "a1", type: "assistant", content: [{ type: "text", text: "one" }], tokens: { input: 100, output: 50 } },
      { id: "a2", type: "assistant", content: [{ type: "text", text: "two" }], metadata: { usage: { input: 500, output: 120, cache: { read: 80, write: 20 } } } },
      { id: "a3", type: "assistant", content: [{ type: "text", text: "three" }] },
    ]);
    expect(st.usage).toEqual({ input: 500, output: 120, cacheRead: 80, cacheWrite: 20, total: 720 });
  });

  test("mergeSnapshot preserves live usage if snapshot messages lack usage, and prefers snapshot usage when present", () => {
    const old = newChatState();
    old.usage = { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, total: 400 };
    const snapWithoutUsage = stateFromMessages([{ id: "u1", type: "user", text: "hi" }]);
    expect(mergeSnapshot(snapWithoutUsage, old).usage).toEqual(old.usage);

    const snapWithUsage = stateFromMessages([
      { id: "u1", type: "user", text: "hi" },
      { id: "a1", type: "assistant", content: [{ type: "text", text: "ok" }], tokens: { input: 600, output: 200 } },
    ]);
    expect(mergeSnapshot(snapWithUsage, old).usage).toEqual({ input: 600, output: 200, cacheRead: 0, cacheWrite: 0, total: 800 });
  });
});
