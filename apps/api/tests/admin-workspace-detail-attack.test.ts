import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { clearAdminWorkspaceCaches, setOwnerEmailResolver } from "../src/admin-workspaces";
import { clearDetailCaches, setDetailDriver } from "../src/admin-workspace-detail";
import { clearAgent } from "../src/agent";
import { clearChecks } from "../src/checks";
import type { ExecDriver } from "../src/drivers/types";
import { clearGrading } from "../src/grading";
import { clearPlaygrounds, createPlayground, destroyPlayground } from "../src/playgrounds";
import { resetSeatsCache } from "../src/seats";

// Attacks on GET /api/dash/workspaces/:id (#75): path tricks, hostile ids, Docker call budget.
const adminH = { "x-test-user": "adm", "x-test-email": "boss@x.co", "x-test-role": "admin" };
let calls = 0;
const counting = { stats: async () => { calls++; return { cpuPercent: 1, memoryUsedBytes: 1, memoryLimitBytes: 2, pids: 1, uptimeSeconds: 1 }; } } as unknown as ExecDriver;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "admin-detail-atk-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  resetSeatsCache(); clearPlaygrounds(); clearAgent(); clearChecks(); clearGrading(); clearAdminWorkspaceCaches(); clearDetailCaches();
  setOwnerEmailResolver(async () => new Map());
  calls = 0; setDetailDriver(counting);
});
afterEach(() => { setOwnerEmailResolver(null); setDetailDriver(null); delete process.env.SEATS_FILE; rmSync(dir, { recursive: true, force: true }); });

describe("detail attacks", () => {
  test("hostile and odd ids answer 404 and never reach the driver", async () => {
    for (const id of ["../../etc/passwd", "%2e%2e", "rfy-abc/../x", "<script>alert(1)</script>", "a".repeat(5000), "x\u0000y", "1; DROP TABLE x", "-1", "constructor", "__proto__"]) {
      const r = await app.request(`/api/dash/workspaces/${encodeURIComponent(id)}`, { headers: adminH });
      expect([404, 400]).toContain(r.status);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    expect(calls).toBe(0);
  });
  test("path variants (double slash, encoded dots, trailing slash) are not a second way in", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    for (const p of [`//api/dash/workspaces/${rec.id}`, `/api/dash/workspaces//${rec.id}`, `/api/dash/workspaces/%2e%2e/workspaces/${rec.id}`]) {
      const anon = await app.request(p);
      expect([401, 404]).toContain(anon.status);
    }
    const slash = await app.request(`/api/dash/workspaces/${rec.id}/`, { headers: adminH });
    expect([200, 404]).toContain(slash.status);
    const noauth = await app.request(`/api/dash/workspaces/${rec.id}/`);
    expect([401, 404]).toContain(noauth.status);
  });
  test("responses carry no Set-Cookie and are no-store", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const r = await app.request(`/api/dash/workspaces/${rec.id}`, { headers: adminH });
    expect(r.status).toBe(200);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(r.headers.get("cache-control")).toContain("no-store");
  });
  test("the list poll never asks the driver for stats", async () => {
    createPlayground({ ownerKey: "a::b" }); createPlayground({ ownerKey: "c::d" });
    for (let i = 0; i < 3; i++) expect((await app.request("/api/dash/workspaces", { headers: adminH })).status).toBe(200);
    expect(calls).toBe(0);
  });
  test("six simultaneous requests share one stats call; an ended workspace makes none", async () => {
    const rec = createPlayground({ ownerKey: "a::b" });
    const rs = await Promise.all(Array.from({ length: 6 }, () => app.request(`/api/dash/workspaces/${rec.id}`, { headers: adminH })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect(calls).toBe(1);
    const ended = createPlayground({ ownerKey: "e::f" });
    await destroyPlayground(ended.id);
    const before = calls;
    const r = await app.request(`/api/dash/workspaces/${ended.id}`, { headers: adminH });
    expect([200, 404]).toContain(r.status);
    expect(calls).toBe(before);
  });
});
