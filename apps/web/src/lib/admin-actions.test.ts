import { describe, expect, test } from "bun:test";
import { actorLabel, destroyWorkspace, relTime, resultLabel } from "./admin-actions";

const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;

describe("destroyWorkspace", () => {
  test("posts to the encoded id and reports success / already", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(JSON.stringify({ ok: true, already: true }), { status: 200 }); }) as unknown as typeof fetch;
    expect(await destroyWorkspace("a/b c", f)).toEqual({ ok: true, already: true });
    expect(seen!.url).toBe("/api/dash/workspaces/a%2Fb%20c/destroy");
    expect(seen!.init.method).toBe("POST");
    expect(await destroyWorkspace("x", reply(200, { ok: true, already: false }))).toEqual({ ok: true, already: false });
  });
  test("each failure class has its own kind and a readable message", async () => {
    const kinds = async (s: number, h = {}) => { const r = await destroyWorkspace("x", reply(s, {}, h)); return r.ok ? "ok" : r.kind; };
    expect(await kinds(401)).toBe("signin");
    expect(await kinds(403)).toBe("forbidden");
    expect(await kinds(404)).toBe("missing");
    expect(await kinds(429)).toBe("limited");
    expect(await kinds(500)).toBe("server");
    expect(await kinds(503)).toBe("server");
    const r = await destroyWorkspace("x", reply(429, {}, { "retry-after": "12" }));
    expect(r.ok === false && r.message).toContain("12 seconds");
    const n = await destroyWorkspace("x", (async () => { throw new TypeError("fail"); }) as unknown as typeof fetch);
    expect(n.ok === false && n.kind).toBe("network");
  });
});

describe("audit display", () => {
  const now = Date.parse("2026-01-01T12:00:00Z");
  test("relative time", () => {
    expect(relTime("2026-01-01T11:59:58Z", now)).toBe("just now");
    expect(relTime("2026-01-01T11:59:15Z", now)).toBe("45 s ago");
    expect(relTime("2026-01-01T11:55:00Z", now)).toBe("5 min ago");
    expect(relTime("2026-01-01T09:00:00Z", now)).toBe("3 h ago");
    expect(relTime("2025-12-30T12:00:00Z", now)).toBe("2 d ago");
    expect(relTime("garbage", now)).toBe("—");
  });
  test("actor and result", () => {
    expect(actorLabel({ actor: "token", actorEmail: null })).toBe("operator token");
    expect(actorLabel({ actor: "user:u1", actorEmail: "a@b.c" })).toBe("a@b.c");
    expect(actorLabel({ actor: "user:u1", actorEmail: null })).toBe("user:u1");
    expect(resultLabel({ result: "destroyed" })).toBe("destroyed");
    expect(resultLabel({ minutes: 30, result: "ok" })).toBe("ok · minutes: 30");
    expect(resultLabel({})).toBe("—");
  });
});
