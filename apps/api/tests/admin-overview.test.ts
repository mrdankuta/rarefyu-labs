import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { ADMIN_AUTH } from "./setup";
import { clearPlaygrounds, getPlayground, setCreationPaused } from "../src/playgrounds";
import { BOOT_SAMPLES_MAX, clearMetrics, percentileOf, pushBounded, readyMs } from "../src/metrics";
import { readHost, resetOverviewCaches, SEATS_TTL_MS } from "../src/admin-overview";
import { setDiskProbe } from "../src/disk-quota";
import { addSeats, resetSeatsCache, revokeSeat } from "../src/seats";

const ADMIN = { "x-test-user": "adm-1", "x-test-email": "canary-admin@example.com", "x-test-role": "admin" };
const overview = (h: Record<string, string> = ADMIN) => app.request("/api/dash/overview", { headers: h });
const create = (key: string) => app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": key }, body: "{}" });

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "overview-"));
  process.env.SEATS_FILE = join(dir, "seats.json");
  process.env.SNAPSHOT_DIR = join(dir, "snaps");
  process.env.MAX_WORKSPACES_GLOBAL = "10";
  process.env.MAX_WORKSPACES_PER_IP = "100";
  clearPlaygrounds();
  clearMetrics();
  resetSeatsCache();
  resetOverviewCaches();
});
afterEach(() => {
  setCreationPaused(false);
  setDiskProbe(null);
  for (const k of ["SEATS_FILE", "SNAPSHOT_DIR", "MAX_WORKSPACES_GLOBAL", "MAX_WORKSPACES_PER_IP"]) delete process.env[k];
  rmSync(dir, { recursive: true, force: true });
});

describe("percentile helper + bounded series", () => {
  test("empty and one-sample series", () => {
    expect(percentileOf([], 50)).toBeNull();
    expect(percentileOf([], 95)).toBeNull();
    expect(percentileOf([420], 50)).toBe(420);
    expect(percentileOf([420], 95)).toBe(420);
  });
  test("nearest-rank on an unsorted series", () => {
    const v = Array.from({ length: 100 }, (_, i) => 100 - i); // 100..1
    expect(percentileOf(v, 50)).toBe(50);
    expect(percentileOf(v, 95)).toBe(95);
    expect(percentileOf([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentileOf([1, 2], 100)).toBe(2);
    expect(percentileOf([1, 2], 0)).toBe(1);
  });
  test("the ring never grows past its cap and keeps the newest", () => {
    const a: number[] = [];
    for (let i = 0; i < BOOT_SAMPLES_MAX + 50; i++) pushBounded(a, i);
    expect(a).toHaveLength(BOOT_SAMPLES_MAX);
    expect(a[a.length - 1]).toBe(BOOT_SAMPLES_MAX + 49);
    expect(a[0]).toBe(50);
  });
});

describe("GET /api/dash/overview: guard", () => {
  test("401 with no session, 403 for a member, no-store, bearer token refused", async () => {
    const none = await overview({});
    expect(none.status).toBe(401);
    expect(none.headers.get("cache-control")).toBe("no-store");
    const member = await overview({ "x-test-user": "u1", "x-test-email": "m@x.co", "x-test-verified": "1" });
    expect(member.status).toBe(403);
    expect(JSON.stringify(await member.json())).not.toContain("workspaces");
    const tok = await overview({ ...ADMIN_AUTH });
    expect(tok.status).toBe(401);
    const ok = await overview();
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
  });
  test("a verified allowlisted email passes", async () => {
    process.env.ADMIN_EMAILS = "boss@x.co";
    try {
      expect((await overview({ "x-test-user": "b", "x-test-email": "boss@x.co", "x-test-verified": "1" })).status).toBe(200);
    } finally { delete process.env.ADMIN_EMAILS; }
  });
});

describe("GET /api/dash/overview: figures", () => {
  test("shape on an empty host: every figure present, numbers only", async () => {
    const b = await (await overview()).json();
    expect(b.workspaces).toMatchObject({ creating: 0, active: 0, sleeping: 0, running: 0, cap: 10, headroom: 10, headroomPct: 100 });
    expect(b.creation).toEqual({ paused: false, diskLow: false });
    expect(b.host.load).toHaveLength(3);
    for (const k of ["cpus", "memAvailableBytes", "memTotalBytes", "freeDiskBytes", "totalDiskBytes"]) expect(typeof b.host[k]).toBe("number");
    expect(b.snapshots).toEqual({ bytes: 0, files: 0, truncated: false });
    expect(b.provisioning).toMatchObject({ ok: 0, failed: 0, bootP50Ms: null, bootP95Ms: null, bootSamples: 0 });
    expect(typeof b.provisioning.since).toBe("string");
    expect(b.seats).toEqual({ total: 0, inUse: 0, active: 0, expired: 0, revoked: 0 });
  });

  test("workspace counts, headroom, paused and disk-low reflect the host", async () => {
    for (let i = 0; i < 3; i++) expect((await create(`k${i}`)).status).toBe(201);
    setCreationPaused(true);
    setDiskProbe(() => ({ freeBytes: 1024, totalBytes: 100 * 1024 ** 3 }));
    const b = await (await overview()).json();
    expect(b.workspaces).toMatchObject({ running: 3, cap: 10, headroom: 7, headroomPct: 70 });
    expect(b.creation).toEqual({ paused: true, diskLow: true });
    expect(b.host.freeDiskBytes).toBe(1024);
    process.env.MAX_WORKSPACES_GLOBAL = "2";
    expect((await (await overview()).json()).workspaces).toMatchObject({ cap: 2, headroom: 0, headroomPct: 0 }); // over the cap never goes negative
  });

  test("snapshot bytes are summed and cached for the TTL", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(process.env.SNAPSHOT_DIR!, { recursive: true });
    writeFileSync(join(process.env.SNAPSHOT_DIR!, "a.tar.gz"), Buffer.alloc(1500));
    const first = await (await overview()).json();
    expect(first.snapshots).toMatchObject({ bytes: 1500, files: 1 });
    writeFileSync(join(process.env.SNAPSHOT_DIR!, "b.tar.gz"), Buffer.alloc(500));
    expect((await (await overview()).json()).snapshots.bytes).toBe(1500); // cached: no rescan per poll
    resetOverviewCaches();
    expect((await (await overview()).json()).snapshots).toMatchObject({ bytes: 2000, files: 2 });
  });

  test("missing host stats (non-Linux) degrade to zeros, never an error", () => {
    const h = readHost(() => { throw new Error("ENOENT"); });
    expect(h.memAvailableBytes).toBe(0);
    expect(h.memTotalBytes).toBe(0);
    expect(h.load).toHaveLength(3);
    const parsed = readHost((p) => (p.endsWith("meminfo") ? "MemTotal: 2048 kB\nMemAvailable: 1024 kB\n" : "0 0 0 1/1 1"));
    expect(parsed.memTotalBytes).toBe(2048 * 1024);
    expect(parsed.memAvailableBytes).toBe(1024 * 1024);
  });
});

describe("GET /api/dash/overview: provisioning counters and boot latency", () => {
  test("a successful provision counts ok and records a boot time", async () => {
    expect((await create("p1")).status).toBe(201);
    const b = await (await overview()).json();
    expect(b.provisioning.ok).toBe(1);
    expect(b.provisioning.failed).toBe(0);
    expect(b.provisioning.bootSamples).toBe(1);
    expect(b.provisioning.bootP50Ms).toBe(readyMs[0]);
    expect(b.provisioning.bootP95Ms).toBe(readyMs[0]);
  });

  test("a failed provision counts failed (no boot sample) and the next one still works", async () => {
    const real = driver.create.bind(driver);
    (driver as { create: typeof driver.create }).create = async () => { throw new Error("boom"); };
    try {
      expect((await create("f1")).status).toBe(500);
    } finally {
      (driver as { create: typeof driver.create }).create = real;
    }
    expect((await create("f2")).status).toBe(201);
    const b = await (await overview()).json();
    expect(b.provisioning).toMatchObject({ ok: 1, failed: 1, bootSamples: 1 });
  });
});

describe("GET /api/dash/overview: seats", () => {
  test("counts by status and in-use; the listing is cached", async () => {
    const seats = await addSeats([{ label: "a", key: "sk-1" }, { label: "b", key: "sk-2" }, { label: "c", key: "sk-3" }]);
    await revokeSeat(seats[2].id);
    expect((await create("s1")).status).toBe(201);
    const rec = getPlayground([...(await import("../src/playgrounds")).getAllPlaygroundIds()][0])!;
    rec.seatId = seats[0].id;
    const b = await (await overview()).json();
    expect(b.seats).toEqual({ total: 3, inUse: 1, active: 2, expired: 0, revoked: 1 });
    await addSeats([{ label: "d", key: "sk-4" }]);
    expect((await (await overview()).json()).seats.total).toBe(3); // within the TTL: no second listing
    expect(SEATS_TTL_MS).toBeGreaterThanOrEqual(5000);
    resetOverviewCaches();
    expect((await (await overview()).json()).seats.total).toBe(4);
  });

  test("an unreachable seat store gives seats: null, not an error or zeros", async () => {
    writeFileSync(process.env.SEATS_FILE!, "{ not json");
    const r = await overview();
    expect(r.status).toBe(200);
    expect((await r.json()).seats).toBeNull();
  });
});

describe("GET /api/dash/overview: no leaks", () => {
  test("no seat code, key, label, owner key, workspace id or email appears anywhere", async () => {
    const seats = await addSeats([{ label: "CANARY-LABEL", key: "sk-CANARY-KEY-0123456789" }]);
    const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "CANARY-OWNER-KEY" }, body: "{}" });
    const { id } = await r.json();
    getPlayground(id)!.seatId = seats[0].id;
    const res = await overview();
    const raw = await res.text();
    for (const canary of [seats[0].code, seats[0].code.replace("-", ""), seats[0].id, "sk-CANARY-KEY", "CANARY-LABEL", "CANARY-OWNER-KEY", id, "canary-admin@example.com", "adm-1", "seat:"]) {
      expect(raw).not.toContain(canary);
    }
    // And the shape is closed: a new field has to be added to this list on purpose.
    const b = JSON.parse(raw);
    expect(Object.keys(b).sort()).toEqual(["creation", "generatedAt", "host", "provisioning", "seats", "snapshots", "workspaces"]);
    expect(Object.keys(b.seats).sort()).toEqual(["active", "expired", "inUse", "revoked", "total"]);
    expect(Object.keys(b.provisioning).sort()).toEqual(["bootP50Ms", "bootP95Ms", "bootSamples", "failed", "ok", "since"]);
    expect(Object.keys(b.host).sort()).toEqual(["cpus", "freeDiskBytes", "load", "memAvailableBytes", "memTotalBytes", "totalDiskBytes"]);
  });
});
