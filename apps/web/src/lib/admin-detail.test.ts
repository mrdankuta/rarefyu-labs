import { describe, expect, test } from "bun:test";
import { cpuMeter, createPoller, detailDelay, fmtAgo, fmtBytes, fmtPercent, meter, submissionLabel, type FetchOutcome } from "./admin-detail";

describe("formatting", () => {
  test("fmtBytes", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(52_428_800)).toBe("50 MB");
    expect(fmtBytes(2_147_483_648)).toBe("2.0 GB");
    for (const bad of [null, undefined, Number.NaN, -1, Infinity]) expect(fmtBytes(bad as never)).toBe("—");
  });
  test("fmtPercent", () => {
    expect(fmtPercent(0)).toBe("0.0%");
    expect(fmtPercent(3.456)).toBe("3.5%");
    expect(fmtPercent(250.4)).toBe("250%");
    expect(fmtPercent(null)).toBe("—");
    expect(fmtPercent(-2)).toBe("—");
  });
  test("fmtAgo", () => {
    expect(fmtAgo(3)).toBe("just now");
    expect(fmtAgo(42)).toBe("42s ago");
    expect(fmtAgo(125)).toBe("2m ago");
    expect(fmtAgo(7300)).toBe("2h ago");
    expect(fmtAgo(null)).toBe("—");
  });
  test("submissionLabel falls back to the raw status", () => {
    expect(submissionLabel("timed_out")).toBe("timed out");
    expect(submissionLabel("weird")).toBe("weird");
  });
});

describe("meter", () => {
  test("fill and text level", () => {
    expect(meter(50, 100)).toEqual({ pct: 50, level: "ok" });
    expect(meter(70, 100)).toEqual({ pct: 70, level: "high" });
    expect(meter(95, 100)).toEqual({ pct: 95, level: "critical" });
    expect(meter(500, 100)).toEqual({ pct: 100, level: "critical" });
  });
  test("nothing to draw without both numbers", () => {
    expect(meter(null, 100)).toBeNull();
    expect(meter(5, null)).toBeNull();
    expect(meter(5, 0)).toBeNull();
    expect(meter(-1, 10)).toBeNull();
  });
  test("cpu scales to the cores seen", () => {
    expect(cpuMeter(50)).toEqual({ pct: 50, level: "ok" });
    expect(cpuMeter(150)).toEqual({ pct: 75, level: "high" }); // of 2 cores
    expect(cpuMeter(null)).toBeNull();
  });
});

describe("detailDelay", () => {
  test("5 s, doubling per failure, capped at 60 s", () => {
    expect([0, 1, 2, 3, 10].map(detailDelay)).toEqual([5000, 10_000, 20_000, 40_000, 60_000]);
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
describe("createPoller", () => {
  test("runs immediately, then on the delay, one request at a time", async () => {
    let active = 0, max = 0, n = 0;
    const p = createPoller(async () => { n++; active++; max = Math.max(max, active); await sleep(30); active--; return "ok"; }, () => 10);
    p.start();
    await sleep(200);
    p.stop();
    expect(n).toBeGreaterThanOrEqual(3);
    expect(max).toBe(1);
  });
  test("stop aborts the request in flight and nothing runs afterwards", async () => {
    let aborted = false, n = 0;
    const p = createPoller((signal) => new Promise<FetchOutcome>((res) => { n++; signal.addEventListener("abort", () => { aborted = true; res("ok"); }); }), () => 5);
    p.start();
    await sleep(20);
    p.stop();
    await sleep(60);
    expect(aborted).toBe(true);
    expect(n).toBe(1);
  });
  test("an outcome of stop ends the loop (session lost / workspace unknown)", async () => {
    let n = 0;
    const p = createPoller(async () => { n++; return "stop"; }, () => 5);
    p.start();
    await sleep(60);
    expect(n).toBe(1);
  });
  test("errors back off and a success resets", async () => {
    const delays: number[] = [];
    const seq: FetchOutcome[] = ["error", "error", "ok", "ok"];
    let i = 0;
    const p = createPoller(async () => seq[i++] ?? "ok", (f) => { delays.push(f); return 5; });
    p.start();
    await sleep(80);
    p.stop();
    expect(delays.slice(0, 4)).toEqual([1, 2, 0, 0]);
  });
  test("pause aborts and holds; resume fetches again at once", async () => {
    let n = 0, aborted = 0;
    const p = createPoller((signal) => new Promise<FetchOutcome>((res) => { n++; signal.addEventListener("abort", () => { aborted++; res("ok"); }); setTimeout(() => res("ok"), 15); }), () => 10);
    p.start();
    await sleep(5);
    p.pause();
    const at = n;
    await sleep(60);
    expect(aborted).toBe(1);
    expect(n).toBe(at); // nothing while hidden
    p.resume();
    await sleep(10);
    expect(n).toBe(at + 1);
    p.stop();
  });
  test("a thrown run counts as an error, not a crash", async () => {
    let n = 0;
    const p = createPoller(async () => { n++; throw new Error("boom"); }, () => 5);
    p.start();
    await sleep(40);
    p.stop();
    expect(n).toBeGreaterThanOrEqual(2);
  });
  test("start({ paused: true }) waits for resume() before fetching", async () => {
    let n = 0;
    const p = createPoller(async () => { n++; return "ok"; }, () => 10);
    p.start({ paused: true });
    await sleep(40);
    expect(n).toBe(0);
    p.resume();
    await sleep(10);
    expect(n).toBeGreaterThanOrEqual(1);
    p.stop();
  });
  test("calling start() while in flight aborts the previous request without overlapping", async () => {
    let active = 0, max = 0, aborted = 0, n = 0;
    const p = createPoller((signal) => new Promise<FetchOutcome>((res) => {
      n++;
      active++;
      max = Math.max(max, active);
      let done = false;
      const onAbort = () => { if (done) return; done = true; aborted++; active--; res("stop"); };
      signal.addEventListener("abort", onAbort, { once: true });
      setTimeout(() => { if (!done) { done = true; signal.removeEventListener("abort", onAbort); active--; res("ok"); } }, 40);
    }), () => 100);
    p.start();
    await sleep(10);
    p.start();
    await sleep(60);
    p.stop();
    expect(aborted).toBe(1);
    expect(n).toBe(2);
    expect(max).toBe(1);
  });
});

import { fetchDetail } from "./admin-detail";
describe("fetchDetail", () => {
  const reply = (status: number, body: unknown = {}) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  test("maps statuses to outcomes", async () => {
    expect((await fetchDetail("a b", undefined, reply(200, { workspace: { id: "a b" } }))).kind).toBe("ok");
    expect((await fetchDetail("x", undefined, reply(401))).kind).toBe("signin");
    expect((await fetchDetail("x", undefined, reply(403))).kind).toBe("forbidden");
    expect((await fetchDetail("x", undefined, reply(404))).kind).toBe("missing");
    expect(await fetchDetail("x", undefined, reply(500))).toEqual({ kind: "error", message: "The server answered 500" });
  });
  test("429 carries Retry-After seconds (bounded)", async () => {
    const r429 = (ra: string | null) => (async () => new Response("{}", { status: 429, headers: ra === null ? {} : { "retry-after": ra } })) as unknown as typeof fetch;
    expect(await fetchDetail("x", undefined, r429("30"))).toEqual({ kind: "limited", retryAfterSec: 30 });
    expect(await fetchDetail("x", undefined, r429("99999"))).toEqual({ kind: "limited", retryAfterSec: 300 });
    expect(await fetchDetail("x", undefined, r429(null))).toEqual({ kind: "limited", retryAfterSec: 30 });
    expect(await fetchDetail("x", undefined, r429("abc"))).toEqual({ kind: "limited", retryAfterSec: 30 });
  });
  test("encodes the id and sends no-store", async () => {
    let seen = "";
    let init: RequestInit | undefined;
    await fetchDetail("a/b c", undefined, (async (u: string, i: RequestInit) => { seen = u; init = i; return new Response("{}"); }) as unknown as typeof fetch);
    expect(seen).toBe("/api/dash/workspaces/a%2Fb%20c");
    expect(init?.cache).toBe("no-store");
  });
  test("network failure is an error value; abort is its own", async () => {
    expect((await fetchDetail("x", undefined, (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).kind).toBe("error");
    const c = new AbortController(); c.abort();
    expect((await fetchDetail("x", c.signal, (async () => { throw Object.assign(new Error("a"), { name: "AbortError" }); }) as unknown as typeof fetch)).kind).toBe("aborted");
  });
});
