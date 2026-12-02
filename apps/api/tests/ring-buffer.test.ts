import { describe, expect, test } from "bun:test";
import { RING_MAX, RingBuffer } from "../src/drivers/ring-buffer";

describe("RingBuffer", () => {
  test("defaults to 50KB RING_MAX and starts empty", () => {
    expect(RING_MAX).toBe(50 * 1024);
    const rb = new RingBuffer();
    expect(rb.maxLen).toBe(RING_MAX);
    expect(rb.length).toBe(0);
    expect(rb.read()).toBe("");
  });

  test("preserves chunks under maxLen and matches string slice semantics across evictions", () => {
    const rb = new RingBuffer(64);
    let expected = "";
    const samples = [
      "hello ",
      "world!",
      "1234567890",
      "abcdefghijklmnop",
      "QRSTUVWXYZ0123456789",
      "tail-chunk-that-pushes-over-the-limit",
      "x",
      "y",
      "z",
    ];
    for (const s of samples) {
      rb.push(s);
      expected = (expected + s).slice(-64);
      expect(rb.read()).toBe(expected);
      expect(rb.length).toBe(expected.length);
    }
  });

  test("handles a single chunk larger than maxLen", () => {
    const rb = new RingBuffer(16);
    rb.push("prefix");
    rb.push("0123456789abcdefghijklmnopqrstuvwxyz");
    expect(rb.length).toBe(16);
    expect(rb.read()).toBe("klmnopqrstuvwxyz");
  });

  test("handles empty pushes, maxLen <= 0, and clear()", () => {
    const rb = new RingBuffer(10);
    rb.push("");
    expect(rb.read()).toBe("");
    rb.push("abc");
    expect(rb.read()).toBe("abc");
    rb.clear();
    expect(rb.length).toBe(0);
    expect(rb.read()).toBe("");

    const zero = new RingBuffer(0);
    zero.push("ignored");
    expect(zero.length).toBe(0);
    expect(zero.read()).toBe("");
  });

  test("stays bounded and compacts after many small pushes", () => {
    const rb = new RingBuffer(100);
    let expected = "";
    for (let i = 0; i < 10_000; i++) {
      const chunk = `[${i % 10}]`;
      rb.push(chunk);
      expected = (expected + chunk).slice(-100);
    }
    expect(rb.length).toBe(100);
    expect(rb.read()).toBe(expected);
  });
});
