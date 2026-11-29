import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { ADMIN_AUTH } from "./setup";
import { clearPlaygrounds, getAllPlaygroundIds, getPlayground, setCreationPaused } from "../src/playgrounds";
import { BOOT_SAMPLES_MAX, clearMetrics, pendingBootTimings, percentileOf, pushBounded, readyMs } from "../src/metrics";
import { buildOverview, readHost, resetOverviewCaches, SEATS_FAIL_TTL_MS, SEATS_TTL_MS, SNAPSHOT_SCAN_MAX } from "../src/admin-overview";
import { setDiskProbe } from "../src/disk-quota";
import { endSeatWorkspace, adminDestroyWorkspace } from "../src/lifecycle";
import { RateLimiter, RATES, resetRateLimits } from "../src/rate-limit";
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
  mock.restore();
  setCreationPaused(false);
  setDiskProbe(null);
  for (const k of ["SEATS_FILE", "SNAPSHOT_DIR", "MAX_WORKSPACES_GLOBAL", "MAX_WORKSPACES_PER_IP", "CONVEX_URL", "CONVEX_ADMIN_SECRET", "ADMIN_EMAILS"]) delete process.env[k];
  resetRateLimits();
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
    setDiskProbe(() => ({ freeBytes: 50 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 }));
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

  test("missing host stats (non-Linux) degrade to null, never an error", () => {
    const h = readHost(() => { throw new Error("ENOENT"); });
    expect(h.memAvailableBytes).toBeNull();
    expect(h.memTotalBytes).toBeNull();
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

describe("GET /api/dash/overview: review hardening (#73)", () => {
  test("unknown host figures are null, never a fake 0 (non-Linux dev machine, restricted container)", () => {
    const h = readHost(() => { throw new Error("ENOENT"); });
    expect(h.memAvailableBytes).toBeNull();
    expect(h.memTotalBytes).toBeNull();
    const noAvail = readHost((p) => (p.endsWith("meminfo") ? "MemTotal: 2048 kB\nMemFree: 1024 kB\n" : "0 0 0 1/1 1"));
    expect(noAvail.memTotalBytes).toBe(2048 * 1024);
    expect(noAvail.memAvailableBytes).toBeNull(); // MemFree is not "available": never substitute it
  });
  test("an unprobeable disk is null in the response", async () => {
    setDiskProbe(() => { throw new Error("no statfs"); });
    const b = await (await overview()).json();
    expect(b.host.freeDiskBytes).toBeNull();
    expect(b.host.totalDiskBytes).toBeNull();
  });
  test("MemAvailable is used, not MemFree", () => {
    const h = readHost((p) => (p.endsWith("meminfo") ? "MemTotal: 4096 kB\nMemFree: 100 kB\nMemAvailable: 3000 kB\n" : "0 0 0 1/1 1"));
    expect(h.memAvailableBytes).toBe(3000 * 1024);
  });

  test("snapshot scan: symlinks (even to huge files or loops) and subdirectories are not followed or counted", async () => {
    const { mkdirSync, symlinkSync } = await import("node:fs");
    const snaps = process.env.SNAPSHOT_DIR!;
    mkdirSync(join(snaps, "sub"), { recursive: true });
    writeFileSync(join(snaps, "sub", "inner.tar.gz"), Buffer.alloc(9999));
    writeFileSync(join(snaps, "a.tar.gz"), Buffer.alloc(100));
    const outside = join(dir, "outside.bin");
    writeFileSync(outside, Buffer.alloc(777777));
    symlinkSync(outside, join(snaps, "link.tar.gz"));
    symlinkSync(snaps, join(snaps, "loop"));
    expect((await (await overview()).json()).snapshots).toEqual({ bytes: 100, files: 1, truncated: false });
  });
  test("snapshot scan: a huge directory is capped, and a missing/non-directory path is just empty", async () => {
    const { mkdirSync } = await import("node:fs");
    const snaps = process.env.SNAPSHOT_DIR!;
    mkdirSync(snaps, { recursive: true });
    for (let i = 0; i < SNAPSHOT_SCAN_MAX + 40; i++) writeFileSync(join(snaps, `f${i}.t`), "x");
    const t0 = performance.now();
    const b = await (await overview()).json();
    expect(b.snapshots).toEqual({ bytes: SNAPSHOT_SCAN_MAX, files: SNAPSHOT_SCAN_MAX, truncated: true });
    expect(performance.now() - t0).toBeLessThan(3000);
    resetOverviewCaches();
    process.env.SNAPSHOT_DIR = join(snaps, "f1.t"); // a file, not a directory
    expect((await (await overview()).json()).snapshots).toEqual({ bytes: 0, files: 0, truncated: false });
  });
  test("snapshot scan runs once for concurrent polls (shared in flight, then cached)", async () => {
    const { mkdirSync } = await import("node:fs");
    mkdirSync(process.env.SNAPSHOT_DIR!, { recursive: true });
    writeFileSync(join(process.env.SNAPSHOT_DIR!, "a"), "x");
    const rs = await Promise.all(Array.from({ length: 6 }, () => overview()));
    for (const r of rs) expect((await r.json()).snapshots.files).toBe(1);
  });

  test("a failing seat store is retried at most once per negative-cache window and returns null (never stale counts)", async () => {
    const seatsMod = await import("../src/seats");
    const spy = spyOn(seatsMod, "listSeats");
    await addSeats([{ label: "a", key: "sk-1" }]);
    const t0 = Date.now();
    expect((await buildOverview(t0)).seats?.total).toBe(1); // primes the cache
    spy.mockImplementation(async () => { throw new Error("convex down"); });
    spy.mockClear();
    for (let i = 0; i < 6; i++) {
      const ov = await buildOverview(t0 + SEATS_TTL_MS + 1000 + i * 1000); // six tabs' polls over six seconds
      expect(ov.seats).toBeNull();
    }
    expect(spy.mock.calls.length).toBeLessThanOrEqual(2);
    expect((await buildOverview(t0 + SEATS_TTL_MS + 7000)).seats).toBeNull(); // honest unavailable, not stale counts
    spy.mockRestore();
  });
  test("two tabs, one listing per TTL", async () => {
    const seatsMod = await import("../src/seats");
    const spy = spyOn(seatsMod, "listSeats");
    await addSeats([{ label: "a", key: "sk-1" }]);
    spy.mockClear();
    const t0 = Date.now();
    await Promise.all([buildOverview(t0), buildOverview(t0), buildOverview(t0)]);
    await buildOverview(t0 + 4000);
    await buildOverview(t0 + 9000);
    expect(spy.mock.calls.length).toBe(1);
    spy.mockRestore();
  });

  test("guard matrix: odd spellings never reach the handler without an admin; methods; cookies", async () => {
    for (const p of ["//api/dash/overview", "/api/dash/overview/", "/api/dash/OVERVIEW", "/API/dash/overview", "/api/dash/%6fverview", "/api/dash/overview%2f", "/api/dash/./overview", "/api/dash/overview?x=1"]) {
      const r = await app.request(p, { headers: {} });
      expect([401, 404, 403, 308, 301]).toContain(r.status);
      const t = await r.text();
      expect(t).not.toContain("workspaces");
      expect(t).not.toContain("headroom");
    }
    for (const m of ["POST", "PUT", "DELETE", "PATCH"]) {
      const r = await app.request("/api/dash/overview", { method: m, headers: ADMIN });
      expect(r.status).not.toBe(200);
      expect(await r.text()).not.toContain("headroom");
    }
    const ok = await overview();
    expect(ok.headers.get("set-cookie")).toBeNull();
    const bearer = await app.request("/api/dash/overview", { headers: { authorization: "Bearer anything", ...ADMIN_AUTH } });
    expect(bearer.status).toBe(401);
  });
  test("the pinned field list also covers workspaces, creation and snapshots (a new field must be added on purpose)", async () => {
    const b = await (await overview()).json();
    expect(Object.keys(b.workspaces).sort()).toEqual(["active", "cap", "creating", "headroom", "headroomPct", "running", "sleeping"]);
    expect(Object.keys(b.creation).sort()).toEqual(["diskLow", "paused"]);
    expect(Object.keys(b.snapshots).sort()).toEqual(["bytes", "files", "truncated"]);
  });
  test("a failed create leaves no per-id timing entry behind", async () => {
    const real = driver.create.bind(driver);
    (driver as { create: typeof driver.create }).create = async () => { throw new Error("boom"); };
    try { expect((await create("leak")).status).toBe(500); } finally { (driver as { create: typeof driver.create }).create = real; }
    expect(pendingBootTimings()).toBe(0);
  });

  test("snapshot scan bounds non-files (symlinks/subdirs) at SNAPSHOT_SCAN_MAX to prevent DoS", async () => {
    const { mkdirSync, symlinkSync } = await import("node:fs");
    const snaps = process.env.SNAPSHOT_DIR!;
    mkdirSync(snaps, { recursive: true });
    for (let i = 0; i < SNAPSHOT_SCAN_MAX + 50; i++) {
      symlinkSync(join(dir, "missing"), join(snaps, `000-link-${String(i).padStart(5, "0")}`));
    }
    writeFileSync(join(snaps, "zzz-real.tar.gz"), "hello");
    const b = await (await overview()).json();
    expect(b.snapshots.truncated).toBe(true);
    expect(b.snapshots.files).toBeLessThanOrEqual(SNAPSHOT_SCAN_MAX);
  });

  test("Convex seat cache: shared in-flight, 10 s TTL, honest null + 5 s negative cache on outage, recovery, no canary leaks", async () => {
    process.env.CONVEX_URL = "http://convex.example.invalid";
    process.env.CONVEX_ADMIN_SECRET = "CANARY-CONVEX-SECRET-999";
    const { mkdirSync } = await import("node:fs");
    mkdirSync(process.env.SNAPSHOT_DIR!, { recursive: true });
    writeFileSync(join(process.env.SNAPSHOT_DIR!, "CANARY-SNAP-NAME.tar.gz"), Buffer.alloc(128));

    let calls = 0;
    let fail = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 15));
      if (fail) throw new Error("convex unreachable");
      return Response.json({
        status: "success",
        value: [
          { id: "seat-canary-id", code: "CANARY-CODE", label: "CANARY-CONVEX-LABEL", createdAt: new Date(1000).toISOString(), expiresAt: Date.now() + 60_000 },
          { id: "seat-expired-id", code: "CANARY-EXP", label: "EXP-LBL", createdAt: new Date(1000).toISOString(), expiresAt: 500 },
        ],
      });
    }) as unknown as typeof fetch;

    try {
      // Synthetic small `now` works cleanly too
      const t0 = 1000;
      const batch = await Promise.all(Array.from({ length: 6 }, () => buildOverview(t0)));
      expect(calls).toBe(1);
      for (const ov of batch) expect(ov.seats).toEqual({ total: 2, inUse: 0, active: 1, expired: 1, revoked: 0 });
      // Within 10 s TTL: 0 additional Convex calls
      await buildOverview(t0 + SEATS_TTL_MS - 1);
      expect(calls).toBe(1);

      // Canary scan across normal, failing seat, failing disk, paused, and disk-low states
      const states: string[] = [];
      states.push(await (await overview()).text());
      fail = true;
      resetOverviewCaches();
      setCreationPaused(true);
      setDiskProbe(() => { throw new Error("no disk"); });
      states.push(await (await overview()).text());
      setDiskProbe(() => ({ freeBytes: 10, totalBytes: 1000 }));
      states.push(await (await overview()).text());
      for (const raw of states) {
        for (const canary of ["CANARY-CONVEX-SECRET-999", "CANARY-CODE", "CANARY-CONVEX-LABEL", "CANARY-EXP", "CANARY-SNAP-NAME", process.env.SNAPSHOT_DIR!, process.env.SEATS_FILE!, "seat-canary-id"]) {
          expect(raw).not.toContain(canary);
        }
      }

      // Outage after priming: honest null + 5 s negative cache
      fail = false;
      resetOverviewCaches();
      const t1 = 100_000;
      expect((await buildOverview(t1)).seats?.total).toBe(2);
      calls = 0;
      fail = true;
      for (let i = 0; i < 6; i++) {
        const ov = await buildOverview(t1 + SEATS_TTL_MS + i * 800); // 6 polls inside the 5 s negative-cache window
        expect(ov.seats).toBeNull();
      }
      expect(calls).toBe(1); // single negative-cached attempt across the 5 s window
      // Recovers after negative-cache window expires
      fail = false;
      const recovered = await buildOverview(t1 + SEATS_TTL_MS + SEATS_FAIL_TTL_MS + 1);
      expect(recovered.seats?.total).toBe(2);
      expect(calls).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("guard matrix extras: encoded path segments, HEAD/OPTIONS, no-store on 429", async () => {
    for (const p of ["/api/%64ash/overview", "/%61pi/dash/overview"]) {
      const r = await app.request(p, { headers: {} });
      expect([401, 403, 404]).toContain(r.status);
      expect(await r.text()).not.toContain("headroom");
    }
    for (const m of ["HEAD", "OPTIONS"]) {
      const r = await app.request("/api/dash/overview", { method: m, headers: {} });
      expect([401, 403, 404, 405]).toContain(r.status);
      expect(r.headers.get("set-cookie")).toBeNull();
    }
    // 429 carries Cache-Control: no-store
    process.env.RATE_DASH_ACCOUNT_BURST = "1";
    process.env.RATE_DASH_ACCOUNT_PER_MIN = "0";
    try {
      expect((await overview()).status).toBe(200);
      const limited = await overview();
      expect(limited.status).toBe(429);
      expect(limited.headers.get("cache-control")).toBe("no-store");
    } finally {
      delete process.env.RATE_DASH_ACCOUNT_BURST;
      delete process.env.RATE_DASH_ACCOUNT_PER_MIN;
    }
  });

  test("provisioning counters: credential throw counts failed once; mid-build seat revoke & admin destroy count neither ok nor failed and leak no timing", async () => {
    const realInject = driver.injectCredentials.bind(driver);
    const seats = await addSeats([{ label: "a", key: "sk-1" }, { label: "b", key: "sk-2" }]);

    // 1. Credential error counts failed once
    (driver as { injectCredentials: typeof driver.injectCredentials }).injectCredentials = async () => { throw new Error("cred boom"); };
    try {
      const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "k-cred" }, body: JSON.stringify({ seatCode: seats[0].code }) });
      expect(r.status).toBe(500);
    } finally {
      (driver as { injectCredentials: typeof driver.injectCredentials }).injectCredentials = realInject;
    }
    expect((await (await overview()).json()).provisioning).toMatchObject({ ok: 0, failed: 1, bootSamples: 0 });
    expect(pendingBootTimings()).toBe(0);

    // 2. Seat revoked mid-build (both throw and resolve paths)
    const realCreate = driver.create.bind(driver);
    (driver as { create: typeof driver.create }).create = async (id) => {
      await endSeatWorkspace(id, "revoked");
      throw new Error("container aborted");
    };
    try {
      const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "k-rev1" }, body: JSON.stringify({ seatCode: seats[0].code }) });
      expect(r.status).toBe(403);
    } finally {
      (driver as { create: typeof driver.create }).create = realCreate;
    }
    (driver as { create: typeof driver.create }).create = async (id) => {
      await endSeatWorkspace(id, "revoked");
    };
    try {
      const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "k-rev2" }, body: JSON.stringify({ seatCode: seats[1].code }) });
      expect(r.status).toBe(403);
    } finally {
      (driver as { create: typeof driver.create }).create = realCreate;
    }
    expect((await (await overview()).json()).provisioning).toMatchObject({ ok: 0, failed: 1, bootSamples: 0 });
    expect(pendingBootTimings()).toBe(0);

    // 3. Admin destroy mid-build (both throw and resolve paths)
    (driver as { create: typeof driver.create }).create = async (id) => {
      await adminDestroyWorkspace(id);
      throw new Error("destroyed mid-build");
    };
    try {
      const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "k-adm1" }, body: "{}" });
      expect(r.status).toBe(409);
    } finally {
      (driver as { create: typeof driver.create }).create = realCreate;
    }
    (driver as { create: typeof driver.create }).create = async (id) => {
      await adminDestroyWorkspace(id);
    };
    try {
      const r = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "k-adm2" }, body: "{}" });
      expect(r.status).toBe(409);
    } finally {
      (driver as { create: typeof driver.create }).create = realCreate;
    }
    expect((await (await overview()).json()).provisioning).toMatchObject({ ok: 0, failed: 1, bootSamples: 0 });
    expect(pendingBootTimings()).toBe(0);
    expect(getAllPlaygroundIds().filter((id) => getPlayground(id)?.status !== "destroyed")).toHaveLength(0);
  });

  test("percentileOf(NaN) returns null and readHost rejects malformed /proc/loadavg without NaN", () => {
    expect(percentileOf([1, 2, 3], Number.NaN)).toBeNull();
    const h = readHost(
      (p) => (p.endsWith("loadavg") ? "abc def NaN 1/1 1" : "MemTotal: bad\n"),
      () => [0, 0, 0],
    );
    expect(h.load).toEqual([0, 0, 0]);
    for (const n of h.load) expect(Number.isFinite(n)).toBe(true);
    expect(h.memTotalBytes).toBeNull();
    expect(h.memAvailableBytes).toBeNull();
  });

  test("rate limit budget survives 6 admin tabs polling overview + workspaces every 5 s for 2 minutes (288 requests)", () => {
    const rl = new RateLimiter();
    const ipCfg = RATES.dashIp();
    const acctCfg = RATES.dashAccount();
    let limited = 0;
    // 6 tabs * 2 endpoints * 24 ticks (120 s / 5 s) = 288 calls; staggered 2.5 s per tab
    for (let tick = 0; tick < 24; tick++) {
      const baseMs = 1_000_000 + tick * 5_000;
      for (let tab = 0; tab < 6; tab++) {
        for (const offset of [0, 2500]) {
          const now = baseMs + offset + tab * 100;
          if (!rl.take("dash-ip:1.2.3.4", ipCfg, now).ok || !rl.take("dash-acct:adm-1", acctCfg, now).ok) limited++;
        }
      }
    }
    expect(limited).toBe(0);
  });
});
