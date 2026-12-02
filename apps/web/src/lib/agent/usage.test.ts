import { describe, expect, test } from "bun:test";
import { contextMeter, formatTokens } from "./usage";

describe("formatTokens", () => {
  test("formats compact counts across scales", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(-10)).toBe("0");
    expect(formatTokens(850)).toBe("850");
    expect(formatTokens(1200)).toBe("1.2k");
    expect(formatTokens(12500)).toBe("12.5k");
    expect(formatTokens(128000)).toBe("128k");
    expect(formatTokens(1500000)).toBe("1.5M");
  });
});

describe("contextMeter", () => {
  test("returns null when neither usage nor contextLimit is known", () => {
    expect(contextMeter(null, null)).toBeNull();
  });

  test("renders 0% when contextLimit is known before first turn", () => {
    const m = contextMeter(null, 128000)!;
    expect(m.label).toBe("0 / 128k (0%)");
    expect(m.pct).toBe(0);
    expect(m.barPct).toBe(0);
    expect(m.tone).toBe("normal");
    expect(m.tooltip).toContain("Input: 0 · Output: 0 · Cache read: 0 · Cache write: 0");
  });

  test("computes percentage, warn/danger tones, and breakdown tooltip", () => {
    const normal = contextMeter({ input: 8000, output: 1500, cacheRead: 2500, cacheWrite: 500, total: 12500 }, 128000)!;
    expect(normal.label).toBe("12.5k / 128k (10%)");
    expect(normal.tone).toBe("normal");
    expect(normal.tooltip).toContain("Context: 12,500 / 128,000 (10%)");
    expect(normal.tooltip).toContain("Input: 8,000 · Output: 1,500 · Cache read: 2,500 · Cache write: 500");

    const warn = contextMeter({ input: 75000, output: 0, cacheRead: 0, cacheWrite: 0, total: 75000 }, 100000)!;
    expect(warn.tone).toBe("warn");
    expect(warn.pct).toBe(75);

    const danger = contextMeter({ input: 95000, output: 0, cacheRead: 0, cacheWrite: 0, total: 95000 }, 100000)!;
    expect(danger.tone).toBe("danger");
    expect(danger.pct).toBe(95);
    expect(danger.barPct).toBe(95);
  });

  test("falls back to token count only when contextLimit is null", () => {
    const m = contextMeter({ input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, total: 1500 }, null)!;
    expect(m.label).toBe("1.5k tokens");
    expect(m.pct).toBeNull();
    expect(m.tooltip).toContain("Tokens: 1,500");
    expect(m.tooltip).toContain("Input: 1,000 · Output: 500 · Cache read: 0 · Cache write: 0");
  });
});
