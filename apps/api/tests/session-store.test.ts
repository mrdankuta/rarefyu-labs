import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { adminDestroyWorkspace } from "../src/lifecycle";
import { clearPlaygrounds, createPlayground, destroyPlayground, getPlayground, liveSessionFor } from "../src/playgrounds";
import { reconcile } from "../src/reconcile";
import {
  flushSessions,
  isSessionStoreCorrupt,
  loadSessions,
  resetSessionStoreState,
  saveSessions,
  sessionStoreStatus,
} from "../src/session-store";

let dir: string;
let origSessionsFile: string | undefined;
let origRoot: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sess-"));
  origSessionsFile = process.env.SESSIONS_FILE;
  origRoot = process.env.PLAYGROUND_ROOT;
  process.env.SESSIONS_FILE = join(dir, "sessions.json");
  process.env.PLAYGROUND_ROOT = join(dir, "playgrounds");
  clearPlaygrounds();
  resetSessionStoreState();
});
afterEach(() => {
  if (origSessionsFile === undefined) delete process.env.SESSIONS_FILE;
  else process.env.SESSIONS_FILE = origSessionsFile;
  if (origRoot === undefined) delete process.env.PLAYGROUND_ROOT;
  else process.env.PLAYGROUND_ROOT = origRoot;
  rmSync(dir, { recursive: true, force: true });
  clearPlaygrounds();
  resetSessionStoreState();
});

const mk = (owner: string, extra: object = {}) =>
  createPlayground({ ownerKey: owner, ...extra } as Parameters<typeof createPlayground>[0]);

describe("session persistence", () => {
  test("live sessions survive a restart; file is 0600", () => {
    const a = mk("1.1.1.1::a");
    const b = mk("1.1.1.2::b", { seatId: "seat-1" });
    expect(saveSessions()).toBe(2);
    expect(statSync(process.env.SESSIONS_FILE!).mode & 0o777).toBe(0o600);
    clearPlaygrounds(); // simulates the process restarting
    expect(loadSessions()).toBe(2);
    expect(getPlayground(a.id)?.ownerKey).toBe("1.1.1.1::a");
    expect(liveSessionFor("1.1.1.2::b")?.seatId).toBe("seat-1");
    expect(getPlayground(b.id)?.status).toBe("active");
  });

  test("destroyed sessions are not restored", () => {
    const a = mk("2.2.2.2::a");
    destroyPlayground(a.id);
    expect(saveSessions()).toBe(0);
  });

  test("a session caught mid-create comes back destroyed so the reconciler cleans it up", () => {
    const a = mk("3.3.3.3::a");
    getPlayground(a.id)!.status = "creating";
    saveSessions();
    clearPlaygrounds();
    loadSessions();
    expect(getPlayground(a.id)?.status).toBe("destroyed");
  });

  test("missing or corrupt file means an empty start, not a crash", async () => {
    expect(loadSessions()).toBe(0);
    expect(sessionStoreStatus().status).toBe("missing");
    expect(isSessionStoreCorrupt()).toBe(false);

    await Bun.write(process.env.SESSIONS_FILE!, "{not json");
    expect(loadSessions()).toBe(0);
    expect(sessionStoreStatus().status).toBe("corrupt");
    expect(isSessionStoreCorrupt()).toBe(true);
    // Corrupt file is backed up and flushSessions refuses to overwrite it with an empty list
    expect(readdirSync(dir).some((f) => f.startsWith("sessions.json.corrupt."))).toBe(true);
    expect(flushSessions()).toBe(false);
    expect(readFileSync(process.env.SESSIONS_FILE!, "utf8")).toBe("{not json");
  });

  test("invalid schema marks store corrupt", async () => {
    await Bun.write(process.env.SESSIONS_FILE!, JSON.stringify({ v: 99, sessions: "nope" }));
    expect(loadSessions()).toBe(0);
    expect(isSessionStoreCorrupt()).toBe(true);
  });

  test("POST /api/playgrounds and DELETE /api/playgrounds/:id flush sessions.json immediately", async () => {
    const res = await app.request("/api/playgrounds", {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-key": "flush-test", "x-real-client-ip": "192.0.2.77" },
      body: "{}",
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    expect(existsSync(process.env.SESSIONS_FILE!)).toBe(true);
    const createdData = JSON.parse(readFileSync(process.env.SESSIONS_FILE!, "utf8")) as { sessions: { id: string }[] };
    expect(createdData.sessions.map((s) => s.id)).toContain(id);

    const del = await app.request(`/api/playgrounds/${id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    const afterDel = JSON.parse(readFileSync(process.env.SESSIONS_FILE!, "utf8")) as { sessions: { id: string }[] };
    expect(afterDel.sessions.map((s) => s.id)).not.toContain(id);
  });

  test("adminDestroyWorkspace flushes sessions.json immediately", async () => {
    const res = await app.request("/api/playgrounds", {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-key": "admin-flush", "x-real-client-ip": "192.0.2.78" },
      body: "{}",
    });
    const { id } = (await res.json()) as { id: string };
    await adminDestroyWorkspace(id);
    const after = JSON.parse(readFileSync(process.env.SESSIONS_FILE!, "utf8")) as { sessions: { id: string }[] };
    expect(after.sessions.map((s) => s.id)).not.toContain(id);
  });

  test("reconcile() refuses to destroy existing workspaces when sessions.json is corrupt", async () => {
    const ghost = `keep-${crypto.randomUUID().slice(0, 8)}`;
    await driver.create(ghost);
    await Bun.write(process.env.SESSIONS_FILE!, "{corrupt-json");
    expect(loadSessions()).toBe(0);
    expect(isSessionStoreCorrupt()).toBe(true);

    // Both boot and periodic reconcile must refuse to destroy workspaces
    const bootRes = await reconcile({ boot: true });
    expect(bootRes.orphansDestroyed).toEqual([]);
    expect(bootRes.removed).toBe(0);
    expect(bootRes.skippedReason).toMatch(/corrupt/);
    expect(await driver.list()).toContain(ghost);

    const periodicRes = await reconcile();
    expect(periodicRes.orphansDestroyed).toEqual([]);
    expect(periodicRes.removed).toBe(0);
    expect(periodicRes.skippedReason).toMatch(/corrupt/);
    expect(await driver.list()).toContain(ghost);

    await driver.destroy(ghost);
  });

  test("boot reconcile() refuses to mass-wipe existing workspaces when sessions.json is missing", async () => {
    const ghost = `boot-${crypto.randomUUID().slice(0, 8)}`;
    await driver.create(ghost);
    expect(loadSessions()).toBe(0);
    expect(sessionStoreStatus().status).toBe("missing");

    const bootRes = await reconcile({ boot: true });
    expect(bootRes.orphansDestroyed).toEqual([]);
    expect(bootRes.removed).toBe(0);
    expect(bootRes.skippedReason).toMatch(/missing on boot/);
    expect(await driver.list()).toContain(ghost);

    // Non-boot reconcile still cleans up orphans when store is not corrupt
    const normalRes = await reconcile();
    expect(normalRes.orphansDestroyed).toContain(ghost);
    expect(await driver.list()).not.toContain(ghost);
  });
});
