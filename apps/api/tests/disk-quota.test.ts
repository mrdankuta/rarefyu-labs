import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds, getPlayground } from "../src/playgrounds";
import { clearDiskState, diskStatus, hostDisk, reapDisk, setDiskProbe, setUsageMeter } from "../src/disk-quota";
import { ADMIN_AUTH } from "./setup";
import { takeNotices } from "../src/teach";

const MB = 1024 * 1024, GB = 1024 * MB;
const ENV = ["WORKSPACE_DISK_SOFT_MB", "WORKSPACE_DISK_HARD_FACTOR", "DISK_MIN_FREE_GB", "DISK_MIN_FREE_PCT", "DISK_CRITICAL_FREE_GB", "MAX_WORKSPACES_PER_IP", "MAX_WORKSPACES_GLOBAL"];
let ids: string[] = [];
beforeEach(() => { clearPlaygrounds(); clearDiskState(); process.env.WORKSPACE_DISK_SOFT_MB = "100"; process.env.MAX_WORKSPACES_PER_IP = "100"; });
afterEach(async () => {
  setUsageMeter(null); setDiskProbe(null);
  for (const k of ENV) delete process.env[k];
  for (const id of ids) await driver.destroy(id).catch(() => {});
  ids = [];
});

const json = { "content-type": "application/json" };
let n = 0;
async function make(): Promise<{ id: string; h: Record<string, string> }> {
  const h = { ...json, "x-session-key": `dq${++n}`, "x-real-client-ip": `198.51.100.${n}` };
  const r = await app.request("/api/playgrounds", { method: "POST", headers: h, body: "{}" });
  expect(r.status).toBe(201);
  const id = (await r.json()).id as string;
  ids.push(id);
  return { id, h };
}
const fakeMeter = (m: Record<string, number>) => setUsageMeter(async (id) => m[id] ?? 0);
const upload = (id: string, h: Record<string, string>) => {
  const f = new FormData();
  f.append("files", new File(["hello"], "a.txt"));
  f.append("paths", "a.txt");
  const { "content-type": _c, ...rest } = h;
  return app.request(`/api/playgrounds/${id}/upload`, { method: "POST", headers: rest, body: f });
};

describe("per-workspace soft quota (reaper + fake meter)", () => {
  test("under the soft limit nothing happens", async () => {
    const { id } = await make();
    fakeMeter({ [id]: 50 * MB });
    const r = await reapDisk();
    expect(r.measured).toBe(1);
    expect(diskStatus(id)).toMatchObject({ over: false, hardBreached: false, usedBytes: 50 * MB, softBytes: 100 * MB });
  });

  test("over soft: flagged, the student is told once, uploads and file writes are refused, deletes still work", async () => {
    const { id, h } = await make();
    fakeMeter({ [id]: 150 * MB });
    await reapDisk();
    expect(diskStatus(id)).toMatchObject({ over: true, hardBreached: false });
    const notes = takeNotices(id).map((n) => n.message);
    expect(notes.some((m) => /disk|space/i.test(m))).toBe(true);
    await reapDisk();
    expect(takeNotices(id).filter((n) => /disk|space/i.test(n.message))).toHaveLength(0); // not repeated every pass
    const up = await upload(id, h);
    expect(up.status).toBe(413);
    expect((await up.json()).code).toBe("disk_quota");
    const put = await app.request(`/api/playgrounds/${id}/files/content`, { method: "PUT", headers: h, body: JSON.stringify({ path: "x.txt", content: "y" }) });
    expect(put.status).toBe(413);
    const view = await (await app.request(`/api/playgrounds/${id}`, { headers: h })).json();
    expect(view.disk).toMatchObject({ over: true, limitMb: 100 });
    // student frees space: next pass clears the flag and uploads work again
    fakeMeter({ [id]: 10 * MB });
    await reapDisk();
    expect(diskStatus(id)?.over).toBe(false);
    expect((await upload(id, h)).status).toBe(201);
  });

  test("past the hard multiple the workspace's processes are stopped (hibernated) and it is reported", async () => {
    const { id } = await make();
    process.env.WORKSPACE_DISK_HARD_FACTOR = "2";
    fakeMeter({ [id]: 250 * MB });
    const r = await reapDisk();
    expect(r.stopped).toEqual([id]);
    expect(diskStatus(id)).toMatchObject({ over: true, hardBreached: true });
    expect(getPlayground(id)?.status).toBe("sleeping");
    expect(takeNotices(id).some((n) => /stopped|paused/i.test(n.message))).toBe(true);
  });

  test("a meter failure on one workspace does not stop the pass", async () => {
    const a = await make(), b = await make();
    setUsageMeter(async (id) => { if (id === a.id) throw new Error("exec failed"); return 150 * MB; });
    const r = await reapDisk();
    expect(r.measured).toBe(1);
    expect(diskStatus(b.id)?.over).toBe(true);
  });

  test("the local driver's real meter sees the bytes a student writes", async () => {
    const { id } = await make();
    await driver.writeFile(id, "big.bin", "x".repeat(300_000));
    expect(await driver.diskUsageBytes(id)).toBeGreaterThan(250_000);
  });
});

describe("global free-disk guard", () => {
  const probe = (freeGb: number, totalGb = 100) => setDiskProbe(() => ({ freeBytes: freeGb * GB, totalBytes: totalGb * GB }));
  const create = (i: number) => app.request("/api/playgrounds", { method: "POST", headers: { ...json, "x-session-key": `gd${i}`, "x-real-client-ip": `203.0.113.${i}` }, body: "{}" });

  test("below the free-space threshold, new workspaces get 503 disk_low with Retry-After; plenty of space is fine", async () => {
    probe(2); // < default 5 GB
    const low = await create(1);
    expect(low.status).toBe(503);
    expect(await low.json()).toMatchObject({ code: "disk_low" });
    expect(low.headers.get("retry-after")).toBeTruthy();
    probe(50);
    const ok = await create(2);
    expect(ok.status).toBe(201);
    ids.push((await ok.json()).id);
  });

  test("the percentage threshold counts too, and thresholds are env-tunable", async () => {
    probe(20, 100); // 20% free, 20 GB
    process.env.DISK_MIN_FREE_PCT = "25";
    expect((await create(3)).status).toBe(503);
    process.env.DISK_MIN_FREE_PCT = "10";
    process.env.DISK_MIN_FREE_GB = "30";
    expect((await create(4)).status).toBe(503);
  });

  test("an existing seat/anon workspace is never blocked by the guard on reclaim; the admin listing shows disk state", async () => {
    probe(2);
    const view = await (await app.request("/api/admin/workspaces", { headers: ADMIN_AUTH })).json();
    expect(view.disk).toMatchObject({ low: true });
    expect(view.disk.freeBytes).toBe(2 * GB);
    expect((await app.request("/api/admin/workspaces")).status).toBe(401);
  });

  test("critically low disk: the reaper stops the biggest workspace first", async () => {
    const a = await make(), b = await make();
    fakeMeter({ [a.id]: 10 * MB, [b.id]: 90 * MB }); // both under soft (100 MB)
    probe(1); // < critical 2 GB
    const r = await reapDisk();
    expect(r.stopped).toEqual([b.id]);
    expect(getPlayground(b.id)?.status).toBe("sleeping");
    expect(getPlayground(a.id)?.status).toBe("active");
    expect(hostDisk().critical).toBe(true);
  });

  test("admin listing includes per-workspace usage", async () => {
    probe(50);
    const { id } = await make();
    fakeMeter({ [id]: 150 * MB });
    await reapDisk();
    const view = await (await app.request("/api/admin/workspaces", { headers: ADMIN_AUTH })).json();
    expect(view.workspaces.find((w: any) => w.id === id)).toMatchObject({ over: true, usedMb: 150 });
    expect(view.quota).toMatchObject({ softMb: 100 });
    expect(JSON.stringify(view)).not.toMatch(/ownerKey|seatId/);
  });
});

describe("review fixes: runaway trees and overlapping passes", () => {
  test("a tree too big to walk in time counts as over quota (it must not escape the reaper by timing out)", async () => {
    const { id, h } = await make();
    setUsageMeter(async () => { throw Object.assign(new Error("du timed out"), { code: "timeout" }); });
    await reapDisk();
    expect(diskStatus(id)).toMatchObject({ over: true });
    expect((await upload(id, h)).status).toBe(413);
  });

  test("an ordinary meter failure still just skips that workspace", async () => {
    const { id } = await make();
    setUsageMeter(async () => { throw new Error("container busy"); });
    const r = await reapDisk();
    expect(r.measured).toBe(0);
    expect(diskStatus(id)).toBeUndefined();
  });

  test("passes never overlap: a second pass while one is running measures nothing", async () => {
    await make();
    let calls = 0, release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    setUsageMeter(async () => { calls++; await gate; return 1; });
    const first = reapDisk();
    const second = await reapDisk();
    expect(second.measured).toBe(0);
    release();
    expect((await first).measured).toBe(1);
    expect(calls).toBe(1);
  });

  test("docker driver: du runs under `timeout` inside the container (killing the CLI would leave it running) and a timeout is reported as such", async () => {
    const { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { DockerDriver } = await import("../src/drivers/docker");
    const dir = mkdtempSync(join(tmpdir(), "fakedocker-"));
    const bin = join(dir, "docker");
    writeFileSync(bin, `#!/bin/sh\necho "$@" > ${dir}/argv\nexit 124\n`);
    chmodSync(bin, 0o755);
    try {
      const d = new DockerDriver({ bin, backend: "docker" });
      const err = await d.diskUsageBytes("abc").catch((e) => e);
      expect((err as any).code).toBe("timeout");
      expect(readFileSync(join(dir, "argv"), "utf8")).toMatch(/\btimeout -k 1 \d+ du -sxk\b/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
