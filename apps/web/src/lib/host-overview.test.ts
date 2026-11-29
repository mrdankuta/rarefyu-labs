import { describe, expect, test } from "bun:test";
import { bootLevel, failureLevel, formatBytes, formatSeconds, headroomLevel, loadLevel, memLevel, parseOverview, staleAgoLabel } from "./host-overview";

const GB = 1024 ** 3, MB = 1024 ** 2;
describe("formatting", () => {
  test("bytes", () => {
    expect(formatBytes(0)).toBe("0 MB");
    expect(formatBytes(300)).toBe("<1 MB");
    expect(formatBytes(512 * MB)).toBe("512 MB");
    expect(formatBytes(1.5 * GB)).toBe("1.5 GB");
    expect(formatBytes(20 * GB)).toBe("20 GB");
    expect(formatBytes(null)).toBe("–");
    expect(formatBytes(NaN)).toBe("–");
  });
  test("seconds", () => {
    expect(formatSeconds(null)).toBe("–");
    expect(formatSeconds(860)).toBe("0.9 s");
    expect(formatSeconds(4210)).toBe("4.2 s");
    expect(formatSeconds(31000)).toBe("31 s");
  });
});
describe("thresholds", () => {
  test("headroom", () => {
    expect(headroomLevel(100, 20)).toBe("ok");
    expect(headroomLevel(25, 20)).toBe("warn");
    expect(headroomLevel(10, 20)).toBe("crit");
    expect(headroomLevel(0, 0)).toBe("unknown");
  });
  test("load against cpu count", () => {
    expect(loadLevel(0.4, 1)).toBe("ok");
    expect(loadLevel(1.0, 1)).toBe("warn");
    expect(loadLevel(1.5, 1)).toBe("crit");
    expect(loadLevel(3, 4)).toBe("ok");
    expect(loadLevel(5, 0)).toBe("unknown");
  });
  test("memory", () => {
    expect(memLevel(500 * MB, 1000 * MB)).toBe("ok");
    expect(memLevel(150 * MB, 1000 * MB)).toBe("warn");
    expect(memLevel(50 * MB, 1000 * MB)).toBe("crit");
    expect(memLevel(0, 0)).toBe("unknown");
  });
  test("boot and failures", () => {
    expect(bootLevel(null)).toBe("unknown");
    expect(bootLevel(4000)).toBe("ok");
    expect(bootLevel(12000)).toBe("warn");
    expect(bootLevel(40000)).toBe("crit");
    expect(failureLevel(0, 0)).toBe("unknown");
    expect(failureLevel(10, 0)).toBe("ok");
    expect(failureLevel(9, 1)).toBe("warn");
    expect(failureLevel(1, 1)).toBe("crit");
  });
});
describe("parseOverview", () => {
  test("rejects non-overview bodies", () => {
    expect(parseOverview(null)).toBeNull();
    expect(parseOverview("<html>")).toBeNull();
    expect(parseOverview({ workspaces: {} })).toBeNull();
  });
});

describe("unknown host figures show a dash, never 0 or NaN", () => {
  test("null memory and disk", () => {
    expect(formatBytes(null)).toBe("–");
    expect(formatBytes(Number.NaN)).toBe("–");
    expect(memLevel(null, null)).toBe("unknown");
    expect(memLevel(null, 1000 * MB)).toBe("unknown");
  });
});

describe("staleAgoLabel", () => {
  test("formats elapsed age in seconds and minutes, and returns null on missing/invalid ISO", () => {
    const base = 1_700_000_000_000;
    const iso = new Date(base).toISOString();
    expect(staleAgoLabel(iso, base)).toBe("Last updated 0 s ago");
    expect(staleAgoLabel(iso, base + 14_000)).toBe("Last updated 14 s ago");
    expect(staleAgoLabel(iso, base + 120_000)).toBe("Last updated 2 min ago");
    expect(staleAgoLabel(null, base)).toBeNull();
    expect(staleAgoLabel("not-a-date", base)).toBeNull();
  });
});
