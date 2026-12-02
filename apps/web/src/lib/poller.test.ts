import { describe, expect, test } from "bun:test";
import { nextDelayMs, outcomeFromStatus, startPoller, type PollOutcome } from "./poller";

describe("nextDelayMs", () => {
  test("ok is the base interval; auth stops", () => {
    expect(nextDelayMs({ kind: "ok" }, 0)).toBe(5000);
    expect(nextDelayMs({ kind: "auth" }, 1)).toBeNull();
  });
  test("errors back off exponentially and cap at 60 s", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => nextDelayMs({ kind: "error" }, n))).toEqual([5000, 10000, 20000, 40000, 60000, 60000]);
  });
  test("429 honours Retry-After (never below the base, capped at 5 min); missing means double the base", () => {
    expect(nextDelayMs({ kind: "rate", retryAfterSec: 30 }, 1)).toBe(30000);
    expect(nextDelayMs({ kind: "rate", retryAfterSec: 1 }, 1)).toBe(5000);
    expect(nextDelayMs({ kind: "rate", retryAfterSec: 99999 }, 1)).toBe(300000);
    expect(nextDelayMs({ kind: "rate" }, 1)).toBe(10000);
  });
});

describe("outcomeFromStatus", () => {
  test("maps statuses", () => {
    expect(outcomeFromStatus(200).kind).toBe("ok");
    expect(outcomeFromStatus(401)).toEqual({ kind: "auth", status: 401 });
    expect(outcomeFromStatus(403)).toEqual({ kind: "auth", status: 403 });
    expect(outcomeFromStatus(429, "12")).toEqual({ kind: "rate", retryAfterSec: 12 });
    expect(outcomeFromStatus(429, "soon")).toEqual({ kind: "rate", retryAfterSec: undefined });
    expect(outcomeFromStatus(502).kind).toBe("error");
  });
});

function rig(results: (PollOutcome | "throw")[]) {
  const timers: { fn: () => void; ms: number; id: number }[] = [];
  let nid = 1;
  let hidden = false;
  const listeners = new Set<() => void>();
  const calls: AbortSignal[] = [];
  const seen: PollOutcome[] = [];
  const p = startPoller({
    run: async (s) => { calls.push(s); const r = results.shift() ?? { kind: "ok" as const }; if (r === "throw") throw new Error("x"); return r; },
    onOutcome: (o) => seen.push(o),
    isHidden: () => hidden,
    doc: { addEventListener: (_t: string, f: EventListenerOrEventListenerObject) => listeners.add(f as () => void), removeEventListener: (_t: string, f: EventListenerOrEventListenerObject) => listeners.delete(f as () => void) },
    setTimer: (fn, ms) => { const id = nid++; timers.push({ fn, ms, id }); return id; },
    clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
  });
  return { p, timers, calls, seen, listeners, setHidden: (h: boolean) => { hidden = h; listeners.forEach((f) => f()); } };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("startPoller", () => {
  test("polls, schedules the next after the delay, and backs off on a throw", async () => {
    const r = rig(["throw", { kind: "ok" }]);
    await flush();
    expect(r.calls).toHaveLength(1);
    expect(r.timers.map((t) => t.ms)).toEqual([5000]);
    r.timers.shift()!.fn(); await flush();
    expect(r.calls).toHaveLength(2);
    expect(r.timers.map((t) => t.ms)).toEqual([5000]); // ok after one failure: back to base
    r.p.stop();
  });
  test("a hidden tab does not poll; becoming visible polls immediately", async () => {
    const r = rig([]);
    await flush();
    r.setHidden(true);
    expect(r.timers).toHaveLength(0); // pending timer cleared while hidden
    r.setHidden(false); await flush();
    expect(r.calls).toHaveLength(2);
    r.p.stop();
  });
  test("an auth outcome stops for good (no timer, listener removed)", async () => {
    const r = rig([{ kind: "auth" }]);
    await flush();
    expect(r.timers).toHaveLength(0);
    expect(r.listeners.size).toBe(0);
  });
  test("stop aborts the in-flight request and removes the listener", async () => {
    const r = rig([]);
    r.p.stop();
    expect(r.calls[0].aborted).toBe(true);
    expect(r.listeners.size).toBe(0);
    await flush();
    expect(r.timers).toHaveLength(0);
  });
  test("evaluates visibility dynamically on scheduled timer ticks even without a visibilitychange event", async () => {
    let hidden = false;
    const timers: { fn: () => void; ms: number; id: number }[] = [];
    let nid = 1;
    let runs = 0;
    const p = startPoller({
      run: async () => { runs++; return { kind: "ok" }; },
      isHidden: () => hidden,
      doc: { addEventListener() {}, removeEventListener() {} },
      setTimer: (fn, ms) => { const id = nid++; timers.push({ fn, ms, id }); return id; },
      clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    });
    await flush();
    expect(runs).toBe(1);
    expect(timers).toHaveLength(1);
    hidden = true;
    timers.shift()!.fn();
    await flush();
    expect(runs).toBe(1);
    expect(timers).toHaveLength(0);
    p.stop();
  });
});

describe("startPoller: phase offset (two pollers on one page must not burst together)", () => {
  test("the first ok result waits base + phase once, then the plain base", async () => {
    const timers: number[] = [];
    const fns: (() => void)[] = [];
    const p = startPoller({
      run: async () => ({ kind: "ok" }), phaseMs: 2500, isHidden: () => false, doc: { addEventListener() {}, removeEventListener() {} },
      setTimer: (fn, ms) => { timers.push(ms); fns.push(fn); return timers.length; }, clearTimer: () => {},
    });
    await flush();
    expect(timers).toEqual([7500]);
    fns[0](); await flush();
    expect(timers).toEqual([7500, 5000]);
    p.stop();
  });

  test("hiding the tab mid-request aborts it without scheduling a timer, and showing again re-arms phaseMs", async () => {
    let hidden = false;
    const listeners = new Set<() => void>();
    const timers: { fn: () => void; ms: number; id: number }[] = [];
    let nid = 1;
    const resolvers: ((o: PollOutcome) => void)[] = [];
    const signals: AbortSignal[] = [];
    const seen: PollOutcome[] = [];
    const p = startPoller({
      run: (s) => { signals.push(s); return new Promise<PollOutcome>((res) => resolvers.push(res)); },
      onOutcome: (o) => seen.push(o),
      phaseMs: 2500,
      isHidden: () => hidden,
      doc: { addEventListener: (_t: string, f: EventListenerOrEventListenerObject) => listeners.add(f as () => void), removeEventListener: (_t: string, f: EventListenerOrEventListenerObject) => listeners.delete(f as () => void) },
      setTimer: (fn, ms) => { const id = nid++; timers.push({ fn, ms, id }); return id; },
      clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    });
    expect(signals).toHaveLength(1);
    hidden = true;
    listeners.forEach((f) => f());
    expect(signals[0].aborted).toBe(true);
    resolvers[0]({ kind: "ok" });
    await flush();
    expect(seen).toHaveLength(0);
    expect(timers).toHaveLength(0);

    hidden = false;
    listeners.forEach((f) => f());
    expect(signals).toHaveLength(2);
    resolvers[1]({ kind: "ok" });
    await flush();
    expect(timers.map((t) => t.ms)).toEqual([7500]);
    p.stop();
  });

  test("pollNow while a request is in flight aborts the stale one, ignores its settlement, and starts a fresh request", async () => {
    const resolvers: ((o: PollOutcome) => void)[] = [];
    const signals: AbortSignal[] = [];
    const seen: PollOutcome[] = [];
    const timers: { fn: () => void; ms: number; id: number }[] = [];
    let nid = 1;
    const p = startPoller({
      run: (s) => { signals.push(s); return new Promise<PollOutcome>((res) => resolvers.push(res)); },
      onOutcome: (o) => seen.push(o),
      isHidden: () => false,
      doc: { addEventListener() {}, removeEventListener() {} },
      setTimer: (fn, ms) => { const id = nid++; timers.push({ fn, ms, id }); return id; },
      clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    });
    expect(signals).toHaveLength(1);
    p.pollNow();
    expect(signals[0].aborted).toBe(true);
    expect(signals).toHaveLength(2);
    // Old request resolves late — must be ignored
    resolvers[0]({ kind: "error" });
    await flush();
    expect(seen).toHaveLength(0);
    // Fresh request resolves — accepted
    resolvers[1]({ kind: "ok" });
    await flush();
    expect(seen).toEqual([{ kind: "ok" }]);
    expect(timers.map((t) => t.ms)).toEqual([5000]);
    p.stop();
  });
});
