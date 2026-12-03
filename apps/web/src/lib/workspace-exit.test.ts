import { describe, expect, test } from "bun:test";
import { deleteWorkspacePermanently, exitCopy, hibernateWorkspace, isDeleteConfirmationValid, isWorkspaceGoneStatus } from "./workspace-exit";

describe("isDeleteConfirmationValid", () => {
  test("accepts DELETE regardless of case or surrounding whitespace", () => {
    expect(isDeleteConfirmationValid("DELETE")).toBe(true);
    expect(isDeleteConfirmationValid("delete")).toBe(true);
    expect(isDeleteConfirmationValid("  Delete  ")).toBe(true);
  });

  test("rejects empty, partial, or unrelated strings", () => {
    expect(isDeleteConfirmationValid("")).toBe(false);
    expect(isDeleteConfirmationValid("   ")).toBe(false);
    expect(isDeleteConfirmationValid("DEL")).toBe(false);
    expect(isDeleteConfirmationValid("stop")).toBe(false);
    expect(isDeleteConfirmationValid("yes")).toBe(false);
  });
});

describe("exitCopy", () => {
  test("seat copy explains safe resume and permanent deletion without 'Stop'", () => {
    const copy = exitCopy(true);
    expect(copy.buttonLabel).not.toMatch(/\bstop\b/i);
    expect(copy.leaveDesc).toContain("class code");
    expect(copy.hibernateDesc).toContain("home volume");
    expect(copy.deleteDialogWarning).toContain("permanently deletes");
    expect(copy.deleteDialogWarning).toContain("cannot be undone");
  });

  test("non-seat playground copy warns clearly on permanent deletion", () => {
    const copy = exitCopy(false);
    expect(copy.buttonLabel).not.toMatch(/\bstop\b/i);
    expect(copy.hibernateDesc).toContain("files intact");
    expect(copy.deleteDialogWarning).toContain("permanently deletes");
  });
});

describe("hibernateWorkspace", () => {
  test("posts to /hibernate and returns ok on 200", async () => {
    let calledUrl = "";
    let calledMethod = "";
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calledUrl = String(url);
      calledMethod = init?.method ?? "GET";
      return new Response(JSON.stringify({ ok: true, status: "sleeping" }), { status: 200 });
    }) as typeof fetch;

    const res = await hibernateWorkspace("/api-base", "ws-123", fakeFetch);
    expect(res).toEqual({ ok: true });
    expect(calledUrl).toBe("/api-base/api/playgrounds/ws-123/hibernate");
    expect(calledMethod).toBe("POST");
  });

  test("returns server error message on non-OK response", async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ error: "not your workspace" }), { status: 403 })) as typeof fetch;

    const res = await hibernateWorkspace("", "ws-123", fakeFetch);
    expect(res).toEqual({ ok: false, error: "not your workspace" });
  });

  test("returns readable error on network failure", async () => {
    const fakeFetch = (async () => {
      throw new Error("connection refused");
    }) as typeof fetch;

    const res = await hibernateWorkspace("", "ws-123", fakeFetch);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain("connection refused");
  });
});

describe("deleteWorkspacePermanently", () => {
  test("sends DELETE and returns ok on 200", async () => {
    let calledUrl = "";
    let calledMethod = "";
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calledUrl = String(url);
      calledMethod = init?.method ?? "GET";
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const res = await deleteWorkspacePermanently("", "ws-456", fakeFetch);
    expect(res).toEqual({ ok: true });
    expect(calledUrl).toBe("/api/playgrounds/ws-456");
    expect(calledMethod).toBe("DELETE");
  });

  test("treats 404 and 410 as ok when workspace is already gone", async () => {
    for (const status of [404, 410]) {
      const fakeFetch = (async () => new Response(JSON.stringify({ error: "playground not found" }), { status })) as typeof fetch;
      expect(await deleteWorkspacePermanently("", "ws-456", fakeFetch)).toEqual({ ok: true });
    }
    expect(isWorkspaceGoneStatus(404)).toBe(true);
    expect(isWorkspaceGoneStatus(410)).toBe(true);
    expect(isWorkspaceGoneStatus(500)).toBe(false);
  });

  test("falls back to HTTP status when body is not JSON", async () => {
    const fakeFetch = (async () => new Response("Internal Error", { status: 500 })) as typeof fetch;
    const res = await deleteWorkspacePermanently("", "ws-456", fakeFetch);
    expect(res).toEqual({ ok: false, error: "Could not delete workspace (HTTP 500)" });
  });
});
