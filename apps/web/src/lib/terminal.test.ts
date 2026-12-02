import { describe, expect, test } from "bun:test";
import { TerminalSession, type ContainerLike, type FitLike, type TermLike, type TermState, type WsLike } from "./terminal";

class FakeContainer implements ContainerLike {
  children: unknown[] = [];
  replaceChildren(...nodes: unknown[]): void {
    this.children = [...nodes];
  }
}

class FakeTerm implements TermLike {
  cols = 80;
  rows = 24;
  options: { fontSize?: number } = {};
  writes: string[] = [];
  resets = 0;
  disposed = false;
  focused = 0;
  private resizeCb: (() => void) | null = null;
  private dataCb: ((d: string) => void) | null = null;

  open(el: ContainerLike): void {
    if (el instanceof FakeContainer) {
      el.children.push({ kind: "xterm", term: this });
    }
  }
  write(data: string): void {
    this.writes.push(data);
  }
  writeln(data: string): void {
    this.writes.push(data + "\n");
  }
  reset(): void {
    this.resets++;
  }
  dispose(): void {
    this.disposed = true;
  }
  focus(): void {
    this.focused++;
  }
  onResize(cb: () => void): void {
    this.resizeCb = cb;
  }
  onData(cb: (data: string) => void): void {
    this.dataCb = cb;
  }
  simulateInput(d: string): void {
    this.dataCb?.(d);
  }
  simulateResize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.resizeCb?.();
  }
}

class FakeWs implements WsLike {
  readyState = 0;
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  simulateMessage(payload: unknown): void {
    this.onmessage?.({ data: typeof payload === "string" ? payload : JSON.stringify(payload) });
  }
  simulateClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(overrides: Partial<ConstructorParameters<typeof TerminalSession>[0]> = {}) {
  const container = new FakeContainer();
  const terms: FakeTerm[] = [];
  const sockets: FakeWs[] = [];
  const states: TermState[] = [];

  const session = new TerminalSession({
    url: () => "ws://localhost/ws/terminal?session=s1&term=t1",
    container,
    createTerm: () => {
      const term = new FakeTerm();
      terms.push(term);
      const fit: FitLike = { fit: () => {} };
      return { term, fit };
    },
    createWs: () => {
      const ws = new FakeWs();
      sockets.push(ws);
      return ws;
    },
    onState: (s) => states.push(s),
    pingIntervalMs: 30,
    baseDelayMs: 25,
    maxDelayMs: 100,
    maxRetries: 3,
    ...overrides,
  });

  return { session, container, terms, sockets, states };
}

describe("TerminalSession", () => {
  test("sends periodic keepalive pings, ignores pong, and stops pings on close/dispose", async () => {
    const { session, terms, sockets } = setup({ pingIntervalMs: 25 });
    session.start();
    const ws = sockets[0]!;
    ws.simulateOpen();

    await sleep(90);
    const pings = ws.sent.filter((m) => m === JSON.stringify({ type: "ping" }));
    expect(pings.length).toBeGreaterThanOrEqual(2);

    ws.simulateMessage({ type: "pong" });
    expect(terms[0]!.writes).toEqual([]);

    const beforeClose = ws.sent.length;
    ws.simulateClose(4403);
    await sleep(60);
    expect(ws.sent.length).toBe(beforeClose);

    session.dispose();
  });

  test("manual reconnect disposes old terminal, leaves a single .xterm container child, focuses, and routes input to new socket", () => {
    const { session, container, terms, sockets, states } = setup();
    session.start();
    expect(container.children).toHaveLength(1);
    sockets[0]!.simulateOpen();

    session.reconnect();
    session.reconnect(); // rapid double click
    expect(terms).toHaveLength(3);
    expect(terms[0]!.disposed).toBe(true);
    expect(terms[1]!.disposed).toBe(true);
    expect(terms[2]!.disposed).toBe(false);
    expect(container.children).toHaveLength(1);

    const activeWs = sockets[2]!;
    activeWs.simulateOpen();
    expect(terms[2]!.focused).toBe(1);
    expect(states[states.length - 1]).toBe("connected");

    terms[2]!.simulateInput("ls\r");
    expect(activeWs.sent).toContain(JSON.stringify({ data: "ls\r" }));
    expect(sockets[0]!.sent).not.toContain(JSON.stringify({ data: "ls\r" }));

    session.dispose();
  });

  test("stale socket callbacks after reconnect cannot overwrite newer active socket state", () => {
    const { session, terms, sockets, states } = setup();
    session.start();
    const oldWs = sockets[0]!;
    oldWs.simulateOpen();

    session.reconnect();
    const newWs = sockets[1]!;
    newWs.simulateOpen();
    expect(states[states.length - 1]).toBe("connected");

    // Fire stale callbacks on oldWs directly (even if an external ref kept them).
    oldWs.simulateMessage({ type: "data", data: "STALE_DATA" });
    oldWs.simulateClose(1006);
    oldWs.simulateOpen();

    expect(states[states.length - 1]).toBe("connected");
    expect(terms[1]!.writes).not.toContain("STALE_DATA");
    expect(sockets).toHaveLength(2);

    session.dispose();
  });

  test("auto-reconnects on transient drop with exponential backoff, resets terminal on reopen, and stops after maxRetries", async () => {
    const { session, terms, sockets, states } = setup({
      pingIntervalMs: 500,
      baseDelayMs: 25,
      maxDelayMs: 60,
      maxRetries: 2,
    });
    session.start();
    sockets[0]!.simulateOpen();

    // First transient drop -> schedules retry 1 after 25ms
    sockets[0]!.simulateClose(1006);
    expect(states[states.length - 1]).toBe("reconnecting");
    await sleep(45);
    expect(sockets).toHaveLength(2);

    // Reopen succeeds -> resets terminal so scrollback doesn't duplicate, resets attempt counter
    sockets[1]!.simulateOpen();
    expect(terms[0]!.resets).toBe(1);
    expect(states[states.length - 1]).toBe("connected");

    // Now drop continuously until maxRetries (2) is exhausted
    sockets[1]!.simulateClose(1006);
    await sleep(45);
    expect(sockets).toHaveLength(3);
    sockets[2]!.simulateClose(1006); // delay 50ms
    await sleep(70);
    expect(sockets).toHaveLength(4);
    sockets[3]!.simulateClose(1006); // attempt === maxRetries -> disconnected
    expect(states[states.length - 1]).toBe("disconnected");

    await sleep(80);
    expect(sockets).toHaveLength(4);
    session.dispose();
  });

  test("does not auto-reconnect on 4403, 4404, 4400, stopReconnect, or dispose", async () => {
    for (const code of [4403, 4404, 4400]) {
      const { session, sockets, states } = setup({ baseDelayMs: 15, maxRetries: 3 });
      session.start();
      sockets[0]!.simulateOpen();
      sockets[0]!.simulateClose(code);
      expect(states[states.length - 1]).toBe("disconnected");
      await sleep(40);
      expect(sockets).toHaveLength(1);
      session.dispose();
    }

    const stopped = setup({ baseDelayMs: 20, maxRetries: 3 });
    stopped.session.start();
    stopped.sockets[0]!.simulateOpen();
    stopped.session.stopReconnect();
    stopped.sockets[0]!.simulateClose(1006);
    expect(stopped.states[stopped.states.length - 1]).toBe("disconnected");
    await sleep(40);
    expect(stopped.sockets).toHaveLength(1);
    stopped.session.dispose();
  });
});
