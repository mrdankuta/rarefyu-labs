import { describe, expect, test } from "bun:test";
import { computeStats, cpuPercent, memoryUsed, uptimeSeconds } from "../src/drivers/docker-stats";

// Shapes recorded from real engines (trimmed): cgroup v2 (Docker 29, runc), cgroup v1 (Docker 20), and runsc/gVisor.
const V2 = {
  read: "2026-11-29T21:06:32Z", preread: "2026-11-29T21:06:31Z",
  pids_stats: { current: 7, limit: 100 },
  cpu_stats: { cpu_usage: { total_usage: 2_000_000_000 }, system_cpu_usage: 200_000_000_000, online_cpus: 4 },
  precpu_stats: { cpu_usage: { total_usage: 1_000_000_000 }, system_cpu_usage: 196_000_000_000 },
  memory_stats: { usage: 300_000_000, limit: 536_870_912, stats: { anon: 120_000_000, file: 180_000_000, inactive_file: 150_000_000 } },
};
const V1 = {
  pids_stats: { current: 3 },
  cpu_stats: { cpu_usage: { total_usage: 500, percpu_usage: [1, 2] }, system_cpu_usage: 1000 },
  precpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 800 },
  memory_stats: { usage: 100, limit: 1000, stats: { cache: 30, total_inactive_file: 20, inactive_file: 99 } },
};
const RUNSC = { pids_stats: {}, cpu_stats: { cpu_usage: { total_usage: 0 } }, precpu_stats: { cpu_usage: { total_usage: 0 } }, memory_stats: { usage: 52_428_800, limit: 2_147_483_648 } };
const ONE_SHOT = { ...V2, precpu_stats: { cpu_usage: { total_usage: 0 } } };

describe("cpuPercent", () => {
  test("cgroup v2: delta ratio times online cpus", () => { expect(cpuPercent(V2)).toBe(100); }); // 1e9/4e9 * 4 * 100
  test("cgroup v1: percpu_usage length stands in for online_cpus", () => { expect(cpuPercent(V1)).toBe(200); }); // 200/200*2*100
  test("zero host delta never divides by zero", () => {
    expect(cpuPercent({ ...V2, precpu_stats: { ...V2.precpu_stats, system_cpu_usage: V2.cpu_stats.system_cpu_usage } })).toBeUndefined();
  });
  test("missing precpu (one-shot, first sample) is absent, not 0", () => { expect(cpuPercent(ONE_SHOT)).toBeUndefined(); expect(cpuPercent({ ...V2, precpu_stats: undefined })).toBeUndefined(); });
  test("system_cpu_usage absent (gVisor) is absent", () => { expect(cpuPercent(RUNSC)).toBeUndefined(); });
  test("a counter that went backwards (container restarted) is absent", () => { expect(cpuPercent({ ...V2, precpu_stats: { cpu_usage: { total_usage: 9e9 }, system_cpu_usage: 1 } })).toBeUndefined(); });
  test("garbage in, nothing out", () => { for (const g of [null, undefined, 5, "x", [], { cpu_stats: 4 }, { cpu_stats: { cpu_usage: { total_usage: "a" } } }]) expect(cpuPercent(g as never)).toBeUndefined(); });
  test("never NaN, Infinity or negative", () => {
    const r = cpuPercent({ cpu_stats: { cpu_usage: { total_usage: Number.MAX_VALUE }, system_cpu_usage: 10 }, precpu_stats: { cpu_usage: { total_usage: 1 }, system_cpu_usage: 1 } });
    expect(r === undefined || (Number.isFinite(r) && r >= 0)).toBe(true);
  });
});

describe("memoryUsed", () => {
  test("v2 subtracts inactive_file", () => { expect(memoryUsed(V2)).toEqual({ used: 150_000_000, limit: 536_870_912 }); });
  test("v1 subtracts total_inactive_file before cache or inactive_file", () => { expect(memoryUsed(V1)).toEqual({ used: 80, limit: 1000 }); });
  test("old engine with only `cache`", () => { expect(memoryUsed({ memory_stats: { usage: 100, stats: { cache: 40 } } }).used).toBe(60); });
  test("cache larger than usage floors at 0", () => { expect(memoryUsed({ memory_stats: { usage: 10, stats: { inactive_file: 50 } } }).used).toBe(0); });
  test("no stats map: usage as is; no limit when 0 or absent", () => {
    expect(memoryUsed(RUNSC)).toEqual({ used: 52_428_800, limit: 2_147_483_648 });
    expect(memoryUsed({ memory_stats: { usage: 5, limit: 0 } })).toEqual({ used: 5, limit: undefined });
  });
  test("empty memory_stats (stopped container)", () => { expect(memoryUsed({ memory_stats: {} })).toEqual({ used: undefined, limit: undefined }); });
});

describe("uptimeSeconds", () => {
  const now = Date.parse("2026-11-29T22:00:00Z");
  test("from State.StartedAt while running", () => { expect(uptimeSeconds({ Running: true, StartedAt: "2026-11-29T21:59:00.5Z" }, now)).toBe(60); });
  test("not running, zero date, junk: absent", () => {
    expect(uptimeSeconds({ Running: false, StartedAt: "2026-11-29T21:59:00Z" }, now)).toBeUndefined();
    expect(uptimeSeconds({ Running: true, StartedAt: "0001-01-01T00:00:00Z" }, now)).toBeUndefined();
    expect(uptimeSeconds({ Running: true, StartedAt: "soon" }, now)).toBeUndefined();
    expect(uptimeSeconds(undefined, now)).toBeUndefined();
  });
  test("clock skew into the future never goes negative", () => { expect(uptimeSeconds({ Running: true, StartedAt: "2026-11-29T22:10:00Z" }, now)).toBe(0); });
});

describe("computeStats", () => {
  const state = { Running: true, StartedAt: "2026-11-29T21:00:00Z" };
  const now = Date.parse("2026-11-29T22:00:00Z");
  test("v2 full shape", () => { expect(computeStats(V2, state, now)).toEqual({ cpuPercent: 100, memoryUsedBytes: 150_000_000, memoryLimitBytes: 536_870_912, pids: 7, uptimeSeconds: 3600 }); });
  test("gVisor: zero/missing fields are left out, memory still shown", () => {
    const r = computeStats(RUNSC, state, now)!;
    expect(r.cpuPercent).toBeUndefined();
    expect(r.pids).toBeUndefined();
    expect(r.memoryUsedBytes).toBe(52_428_800);
  });
  test("nothing usable at all is undefined", () => { expect(computeStats({}, { Running: false }, now)).toBeUndefined(); expect(computeStats(null, null, now)).toBeUndefined(); });
});
