import { describe, expect, test } from "bun:test";
import { PreviewController, type EnsureAnswer } from "./preview";

function setup(answers: (EnsureAnswer | "boom")[]) {
  const calls: string[] = [];
  const hooks = { ready: [] as [number, boolean][], notReady: 0, ports: [] as number[] };
  let i = 0;
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push(`${url} ${init?.body}`);
    const a = answers[Math.min(i++, answers.length - 1)]!;
    if (a === "boom") throw new Error("net");
    return new Response(JSON.stringify(a), { status: 200 });
  }) as unknown as typeof fetch;
  const c = new PreviewController("", "ws1", {
    onReady: (p, r) => hooks.ready.push([p, r]),
    onNotReady: () => { hooks.notReady++; },
    onPort: (p) => hooks.ports.push(p),
    onChange: () => {},
  }, fetcher, 5);
  return { c, calls, hooks };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("PreviewController", () => {
  test("starts idle (no flash), shows starting while booting, then ready; quiet polling in between", async () => {
    const { c, hooks } = setup([{ state: "starting", port: 3000 }, { state: "starting", port: 3000 }, { state: "ready", port: 3000 }]);
    expect(c.ui).toBe("idle");
    await c.ensure();
    expect(c.ui).toBe("starting");
    await wait(60);
    expect(c.ui).toBe("ready");
    expect(hooks.ready).toEqual([[3000, false]]);
    c.dispose();
  });
  test("network errors while starting stay 'starting' (no error page)", async () => {
    const { c } = setup([{ state: "starting", port: 3000 }, "boom", "boom", { state: "ready", port: 3000 }]);
    await c.ensure();
    await wait(80);
    expect(c.ui).toBe("ready");
    c.dispose();
  });
  test("turn-end refresh asks the page to reload in place", async () => {
    const { c, hooks } = setup([{ state: "ready", port: 3000 }]);
    await c.ensure({ reload: true });
    expect(hooks.ready).toEqual([[3000, true]]);
    c.dispose();
  });
  test("failed shows the hint; retry goes back to starting and sends retry:true", async () => {
    const { c, calls } = setup([{ state: "failed", port: 3000, hint: "run: python3 -m http.server 3000" }, { state: "starting", port: 3000 }]);
    await c.ensure();
    expect(c.ui).toBe("failed");
    expect(c.hint).toContain("python3");
    await c.ensure({ retry: true });
    expect(c.ui).toBe("starting");
    expect(calls.at(-1)).toContain('"retry":true');
    c.dispose();
  });
  test("not-web: nothing to wait for, no polling", async () => {
    const { c, calls } = setup([{ state: "not-web", port: 3000 }]);
    await c.ensure();
    await wait(40);
    expect(c.ui).toBe("not-web");
    expect(calls.length).toBe(1);
  });
  test("concurrent ensure calls share one request", async () => {
    const { c, calls } = setup([{ state: "not-web", port: 3000 }]);
    await Promise.all([c.ensure(), c.ensure(), c.ensure({ reload: true })]);
    expect(calls.length).toBe(1);
  });
});

import { previewFrameSrc, previewMessageOk, previewSandbox, previewTargetOrigin } from "./preview";

describe("preview URLs and sandbox by isolation mode (#66)", () => {
  test("the iframe src is the API's url plus the tab path, relative or on the separate origin", () => {
    expect(previewFrameSrc("/preview/tok/", "/")).toBe("/preview/tok/");
    expect(previewFrameSrc("/preview/tok/", "/a/b?x=1")).toBe("/preview/tok/a/b?x=1");
    expect(previewFrameSrc("https://p-abc.example.com/preview/tok/", undefined)).toBe("https://p-abc.example.com/preview/tok/");
    expect(previewFrameSrc("https://p-abc.example.com/preview/tok/", "page.html")).toBe("https://p-abc.example.com/preview/tok/page.html");
  });
  test("sandbox: opaque-origin default and shared host never get allow-same-origin; a per-workspace origin does, and never top-navigation", () => {
    for (const iso of [undefined, "off", "shared"] as const) expect(previewSandbox(iso)).toBe("allow-scripts allow-forms allow-popups allow-modals");
    const o = previewSandbox("origin", "https://p-abc.example.com/preview/t/", "https://ailabs.example.com");
    expect(o).toBe("allow-scripts allow-same-origin allow-forms allow-popups allow-modals");
    expect(o).not.toContain("top-navigation");
  });
  test("messages go to / are accepted from exactly the preview origin when it is a real origin", () => {
    const u = "https://p-abc.example.com/preview/tok/";
    expect(previewTargetOrigin("origin", u)).toBe("https://p-abc.example.com");
    expect(previewTargetOrigin("off", "/preview/tok/")).toBe("*");
    expect(previewTargetOrigin("shared", u)).toBe("*");
    expect(previewMessageOk("origin", u, "https://p-abc.example.com")).toBe(true);
    expect(previewMessageOk("origin", u, "null")).toBe(false);
    expect(previewMessageOk("origin", u, "https://evil.example")).toBe(false);
    expect(previewMessageOk("off", "/preview/tok/", "null")).toBe(true);
    expect(previewMessageOk("shared", u, "null")).toBe(true);
  });
});

describe("allow-same-origin only when the frame really is another origin than the lab (#66 review)", () => {
  const LAB = "https://ailabs.example.com";
  test("origin mode with a different absolute origin gets it", () => {
    expect(previewSandbox("origin", "https://p-abc.example.com/preview/t/", LAB)).toContain("allow-same-origin");
  });
  test("origin mode but the url is a lab path, the lab origin, unparseable or missing: opaque sandbox, never allow-same-origin", () => {
    for (const u of ["/preview/t/", `${LAB}/preview/t/`, "", "not a url", "javascript:alert(1)"]) expect(previewSandbox("origin", u, LAB), u).not.toContain("allow-same-origin");
  });
  test("a lab origin spelled differently (case, default port) is still the lab", () => {
    expect(previewSandbox("origin", "HTTPS://AILABS.EXAMPLE.COM:443/preview/t/", LAB)).not.toContain("allow-same-origin");
  });
});
