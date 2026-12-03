import { describe, expect, test } from "bun:test";
import { createAgentClient, createSseParser, locationOf, vcsOf } from "./api";
import { AgentApiError } from "./errors";

describe("createSseParser", () => {
  test("splits frames across arbitrary chunks, skips heartbeats", () => {
    const got: string[] = [];
    const feed = createSseParser((d) => got.push(d));
    feed('data: {"a":1}\n\n: heart');
    feed('beat\n\ndata: {"b"');
    feed(":2}\r\n\r\n");
    expect(got.map((g) => JSON.parse(g))).toEqual([{ a: 1 }, { b: 2 }]);
  });
});

describe("client paths and error handling", () => {
  const mk = (handler: (url: string, init?: RequestInit) => Response | Promise<Response>) => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const f = (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return handler(url, init); }) as unknown as typeof fetch;
    return { c: createAgentClient({ base: "/api/playgrounds/p1/agent", fetch: f }), calls };
  };
  test("ensure POSTs to the agent route; sendPrompt returns the message id", async () => {
    const { c, calls } = mk((u) => Response.json(u.endsWith("/prompt") ? { data: { id: "msg_1" } } : { state: "healthy" }));
    expect((await c.ensure()).state).toBe("healthy");
    expect(await c.sendPrompt("ses_1", "hi")).toBe("msg_1");
    expect(calls[0]).toMatchObject({ url: "/api/playgrounds/p1/agent", init: { method: "POST" } });
    expect(calls[1]!.url).toBe("/api/playgrounds/p1/agent/api/session/ses_1/prompt");
    expect(JSON.parse(calls[1]!.init!.body as string)).toEqual({ text: "hi" });
  });
  test("history: newest page (server max limit is 200), returned oldest first; active ids filter to running", async () => {
    const { c, calls } = mk((u) => Response.json(u.includes("/active") ? { data: { ses_a: { type: "running" }, ses_b: { type: "idle" } } } : { data: [{ id: "new" }, { id: "old" }] }));
    expect((await c.listMessages("ses_1")).map((m) => m.id)).toEqual(["old", "new"]);
    expect(calls[0]!.url).toContain("order=desc");
    expect(calls[0]!.url).toContain("limit=200");
    expect([...(await c.activeSessionIds())]).toEqual(["ses_a"]);
  });
  test("HTTP failures carry status + agent state; fetch rejection is status 0", async () => {
    const a = mk(() => Response.json({ error: "x", state: "stopped" }, { status: 503 }));
    await expect(a.c.ensure()).rejects.toMatchObject({ status: 503, serverState: "stopped" });
    const b = mk(() => { throw new TypeError("offline"); });
    const err = await b.c.createSession().catch((e) => e);
    expect(err).toBeInstanceOf(AgentApiError);
    expect(err.status).toBe(0);
  });
  test("getSession returns null for a missing session", async () => {
    const { c } = mk(() => Response.json({}, { status: 404 }));
    expect(await c.getSession("ses_gone")).toBeNull();
  });
  test("listSessions, renameSession, and deleteSession call the expected endpoints", async () => {
    const { c, calls } = mk((u, init) => {
      if (init?.method === "GET" || !init?.method) return Response.json({ data: [{ id: "ses_1", title: "First" }] });
      return new Response(null, { status: 204 });
    });
    expect(await c.listSessions(10)).toEqual([{ id: "ses_1", title: "First" }]);
    expect(calls[0]!.url).toBe("/api/playgrounds/p1/agent/api/session?limit=10&order=desc");

    await c.renameSession("ses_1", "Updated title");
    expect(calls[1]!.url).toBe("/api/playgrounds/p1/agent/api/session/ses_1");
    expect(calls[1]!.init?.method).toBe("PATCH");
    expect(JSON.parse(calls[1]!.init!.body as string)).toEqual({ title: "Updated title" });

    await c.deleteSession("ses_1");
    expect(calls[2]!.url).toBe("/api/playgrounds/p1/agent/api/session/ses_1");
    expect(calls[2]!.init?.method).toBe("DELETE");
  });
  test("revertSession stages then commits via OpenCode 2.4.1 revert endpoints", async () => {
    const { c, calls } = mk(() => Response.json(true));
    await c.revertSession("ses/1", "msg_2");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      url: "/api/playgrounds/p1/agent/api/session/ses%2F1/revert/stage",
      init: { method: "POST" },
    });
    expect(JSON.parse(calls[0]!.init!.body as string)).toEqual({ messageID: "msg_2" });
    expect(calls[1]).toMatchObject({
      url: "/api/playgrounds/p1/agent/api/session/ses%2F1/revert/commit",
      init: { method: "POST" },
    });
  });
  test("revertSession clears staged revert if commit fails and propagates HTTP errors", async () => {
    const missing = mk(() => Response.json({ error: "not found" }, { status: 404 }));
    await expect(missing.c.revertSession("ses_1", "msg_missing")).rejects.toMatchObject({ status: 404 });
    expect(missing.calls).toHaveLength(1);

    let step = 0;
    const commitFail = mk(() => {
      step++;
      if (step === 2) return Response.json({ error: "commit failed" }, { status: 409 });
      return Response.json(true);
    });
    await expect(commitFail.c.revertSession("ses_1", "msg_2")).rejects.toMatchObject({ status: 409 });
    expect(commitFail.calls.map((x) => `${x.init?.method} ${x.url}`)).toEqual([
      "POST /api/playgrounds/p1/agent/api/session/ses_1/revert/stage",
      "POST /api/playgrounds/p1/agent/api/session/ses_1/revert/commit",
      "DELETE /api/playgrounds/p1/agent/api/session/ses_1/revert",
    ]);
  });
  test("forkSession POSTs { before } and supports { data } and bare session shapes", async () => {
    const a = mk(() => Response.json({ data: { id: "ses_fork_1", title: "Forked" } }));
    expect(await a.c.forkSession("ses/1", "msg_2")).toEqual({ id: "ses_fork_1", title: "Forked" });
    expect(a.calls[0]!.url).toBe("/api/playgrounds/p1/agent/api/session/ses%2F1/fork");
    expect(JSON.parse(a.calls[0]!.init!.body as string)).toEqual({ before: "msg_2" });

    const b = mk(() => Response.json({ id: "ses_fork_2" }));
    expect(await b.c.forkSession("ses_1", "msg_3")).toEqual({ id: "ses_fork_2" });
  });
  test("forkSession rejects invalid payload or HTTP failure", async () => {
    const bad = mk(() => Response.json({ ok: true }));
    await expect(bad.c.forkSession("ses_1", "msg_2")).rejects.toMatchObject({ status: 500 });
    const err = mk(() => Response.json({ state: "stopped" }, { status: 503 }));
    await expect(err.c.forkSession("ses_1", "msg_2")).rejects.toMatchObject({ status: 503, serverState: "stopped" });
  });
  test("subscribe reconnects after a drop and asks for a resync", async () => {
    let n = 0;
    const states: string[] = [];
    let resync = 0;
    const enc = new TextEncoder();
    const f = (async () => {
      n++;
      if (n === 1) return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data: {"type":"x"}\n\n')); c.close(); } }));
      return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data: {"type":"y"}\n\n')); } }));
    }) as unknown as typeof fetch;
    const c = createAgentClient({ base: "/b", fetch: f });
    const seen: string[] = [];
    let connects = 0;
    const off = c.subscribe({ onEvent: (e) => seen.push(e.type), onState: (s) => states.push(s), onConnect: () => connects++, onReconnect: () => resync++ });
    await Bun.sleep(1200);
    off();
    expect(seen).toEqual(["x", "y"]);
    expect(connects).toBe(1);
    expect(resync).toBe(1);
    expect(states).toContain("reconnecting");
  });
});

describe("location (workspace root)", () => {
  const mkc = (handler: (url: string) => Response | Promise<Response>) => {
    const urls: string[] = [];
    const f = (async (url: string) => { urls.push(url); return handler(url); }) as unknown as typeof fetch;
    return { c: createAgentClient({ base: "/b", fetch: f }), urls };
  };
  test("reads the bare-string answer through the proxy path and caches it", async () => {
    const { c, urls } = mkc(() => Response.json("/tmp/labs-playgrounds/x/workspace/"));
    expect(await c.location()).toEqual(["/tmp/labs-playgrounds/x/workspace"]);
    expect(await c.location()).toEqual(["/tmp/labs-playgrounds/x/workspace"]);
    expect(urls).toEqual(["/b/api/location"]);
  });
  test("concurrent callers share one request", async () => {
    const { c, urls } = mkc(() => Response.json("/w"));
    expect(await Promise.all([c.location(), c.location()])).toEqual([["/w"], ["/w"]]);
    expect(urls.length).toBe(1);
  });
  test("a failure is null and NOT cached: the next call asks again", async () => {
    let n = 0;
    const { c, urls } = mkc(() => (n++ === 0 ? new Response("x", { status: 503 }) : Response.json("/w")));
    expect(await c.location()).toBeNull();
    expect(await c.location()).toEqual(["/w"]);
    expect(urls.length).toBe(2);
  });
  test("a restarted server (ensure) is asked again", async () => {
    const { c, urls } = mkc((u) => (u.endsWith("/location") ? Response.json("/w") : Response.json({ state: "healthy" })));
    await c.location(); await c.ensure(); await c.location();
    expect(urls.filter((u) => u.endsWith("/api/location")).length).toBe(2);
  });
  test("2.4.1 shape: directory plus the project's canonical realpath, both kept", async () => {
    const { c } = mkc(() => Response.json({ directory: "/tmp/x/workspace", project: { id: "p", directory: "/tmp/x/workspace", canonical: "/private/tmp/x/workspace" } }));
    expect(await c.location()).toEqual(["/tmp/x/workspace", "/private/tmp/x/workspace"]);
  });
  test("locationOf accepts object forms and rejects junk", () => {
    expect(locationOf({ directory: "/a/b/" })).toEqual(["/a/b"]);
    expect(locationOf({ cwd: "/a" })).toEqual(["/a"]);
    expect(locationOf("relative")).toBeNull();
    expect(locationOf(null)).toBeNull();
    expect(locationOf(42)).toBeNull();
  });
});

describe("vcs and contextLimit", () => {
  test("vcsOf parses branch, worktree, dirty, and rejects empty/non-git payloads", () => {
    expect(vcsOf({ data: { branch: "feat/demo", worktree: "/workspace", dirty: true } })).toEqual({
      branch: "feat/demo",
      worktree: "/workspace",
      dirty: true,
    });
    expect(vcsOf({ branch: "main" })).toEqual({ branch: "main" });
    expect(vcsOf({ data: { worktree: "/tmp/wt-1" } })).toEqual({ branch: "wt-1", worktree: "/tmp/wt-1" });
    expect(vcsOf({ data: null })).toBeNull();
    expect(vcsOf({ data: {} })).toBeNull();
    expect(vcsOf("main")).toBeNull();
  });

  test("client.vcs() queries /api/vcs and returns null on HTTP failure; status/ensure preserve contextLimit", async () => {
    let failVcs = false;
    const urls: string[] = [];
    const f = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/api/vcs")) {
        if (failVcs) return new Response("err", { status: 503 });
        return Response.json({ data: { branch: "issue-87" } });
      }
      return Response.json({ state: "healthy", keyed: true, contextLimit: 128000 });
    }) as unknown as typeof fetch;

    const c = createAgentClient({ base: "/b", fetch: f });
    expect(await c.ensure()).toEqual({ state: "healthy", keyed: true, contextLimit: 128000 });
    expect(await c.status()).toEqual({ state: "healthy", keyed: true, contextLimit: 128000 });
    expect(await c.vcs()).toEqual({ branch: "issue-87" });
    failVcs = true;
    expect(await c.vcs()).toBeNull();
    expect(urls).toContain("/b/api/vcs");
  });

  test("setDirectory attaches ?directory= and x-opencode-directory on scoped calls, but not on /api/location or /agent", async () => {
    const seen: { url: string; dirHeader: string | null }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      seen.push({ url, dirHeader: h.get("x-opencode-directory") });
      if (url.includes("/api/location")) return Response.json("/tmp/ws");
      if (url.includes("/api/vcs")) return Response.json({ data: { branch: "feat" } });
      if (url.endsWith("/api/session") || url.includes("/api/session?")) return Response.json({ data: { id: "ses_1" } });
      if (url.includes("/prompt")) return Response.json({ data: { id: "msg_1" } });
      return Response.json({ state: "healthy" });
    }) as unknown as typeof fetch;

    const c = createAgentClient({ base: "/b", fetch: f });
    c.setDirectory?.("/subapp/../subapp"); // invalid leading slash -> normalized to ""
    expect(c.getDirectory?.()).toBe("");
    c.setDirectory?.("./apps/web/");
    expect(c.getDirectory?.()).toBe("apps/web");

    await c.ensure();
    await c.location();
    await c.vcs();
    await c.createSession();
    await c.sendPrompt("ses_1", "hello");

    const ensureCall = seen.find((x) => x.url === "/b");
    expect(ensureCall?.dirHeader).toBeNull();
    const locCall = seen.find((x) => x.url.includes("/api/location"));
    expect(locCall?.url).toBe("/b/api/location");
    expect(locCall?.dirHeader).toBeNull();
    const vcsCall = seen.find((x) => x.url.includes("/api/vcs"));
    expect(vcsCall?.url).toBe("/b/api/vcs?directory=apps%2Fweb");
    expect(vcsCall?.dirHeader).toBe("apps/web");
    const sesCall = seen.find((x) => x.url.includes("/api/session?"));
    expect(sesCall?.url).toBe("/b/api/session?directory=apps%2Fweb");
    expect(sesCall?.dirHeader).toBe("apps/web");
    const promptCall = seen.find((x) => x.url.includes("/prompt"));
    expect(promptCall?.url).toBe("/b/api/session/ses_1/prompt?directory=apps%2Fweb");
    expect(promptCall?.dirHeader).toBe("apps/web");

    c.setDirectory?.("");
    await c.vcs();
    expect(seen.at(-1)?.url).toBe("/b/api/vcs");
    expect(seen.at(-1)?.dirHeader).toBeNull();
  });

  test("client.listCommands() fetches /commands and falls back to [] on error", async () => {
    let fail = false;
    const seen: string[] = [];
    const f = (async (url: string) => {
      seen.push(url);
      if (fail) return new Response("err", { status: 500 });
      return Response.json({
        commands: [
          { name: "tdd", description: "Red green refactor", source: "skill" },
          { name: "new", description: "Start a new conversation", source: "builtin" },
        ],
      });
    }) as unknown as typeof fetch;

    const c = createAgentClient({ base: "/b", fetch: f });
    c.setDirectory?.("apps/web");
    expect(await c.listCommands?.()).toEqual([
      { name: "tdd", description: "Red green refactor", source: "skill" },
      { name: "new", description: "Start a new conversation", source: "builtin" },
    ]);
    expect(seen[0]).toBe("/b/commands?directory=apps%2Fweb");

    fail = true;
    expect(await c.listCommands?.()).toEqual([]);
  });

  test("listForms, replyForm, and cancelForm call OpenCode 2.4.1 form endpoints", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      if ((init?.method ?? "GET") === "GET") {
        return Response.json({
          data: [{ id: "frm_1", sessionID: "ses_1", title: "Pick", fields: [{ key: "choice", type: "string" }] }],
        });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const c = createAgentClient({ base: "/b", fetch: f });
    const forms = await c.listForms?.("ses_1");
    expect(forms).toHaveLength(1);
    expect(forms?.[0]?.id).toBe("frm_1");
    expect(calls[0]).toEqual({ url: "/b/api/session/ses_1/form", method: "GET", body: undefined });

    await c.replyForm?.("ses_1", "frm_1", { choice: "A" });
    expect(calls[1]).toEqual({ url: "/b/api/session/ses_1/form/frm_1/reply", method: "POST", body: '{"answer":{"choice":"A"}}' });

    await c.cancelForm?.("ses_1", "frm_1", "dismissed");
    expect(calls[2]).toEqual({ url: "/b/api/session/ses_1/form/frm_1?message=dismissed", method: "DELETE", body: undefined });
  });

  test("moveSession POSTs directory with explicit ?directory= and x-opencode-directory (including root '')", async () => {
    const calls: { url: string; method: string; body?: string; dirHeader: string | null }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : undefined,
        dirHeader: h.get("x-opencode-directory"),
      });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;

    const c = createAgentClient({ base: "/b", fetch: f });
    await c.moveSession?.("ses_1", "./apps/web/");
    expect(calls[0]).toEqual({
      url: "/b/api/session/ses_1/move?directory=apps%2Fweb",
      method: "POST",
      body: '{"directory":"apps/web"}',
      dirHeader: "apps/web",
    });

    await c.moveSession?.("ses_1", "");
    expect(calls[1]).toEqual({
      url: "/b/api/session/ses_1/move?directory=",
      method: "POST",
      body: '{"directory":""}',
      dirHeader: "",
    });
  });

  test("sendPrompt includes files when attachments are provided", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      return Response.json({ data: { id: "msg_att" } });
    }) as unknown as typeof fetch;

    const c = createAgentClient({ base: "/b", fetch: f });
    expect(await c.sendPrompt("ses_1", "see image", [{ uri: ".lab/attachments/1-shot.png", name: "shot.png", mime: "image/png" }])).toBe("msg_att");
    expect(calls[0]).toEqual({
      url: "/b/api/session/ses_1/prompt",
      method: "POST",
      body: '{"text":"see image","files":[{"uri":".lab/attachments/1-shot.png","name":"shot.png"}]}',
    });
  });
});
