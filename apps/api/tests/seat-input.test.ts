import { describe, expect, test } from "bun:test";
import { MAX_KEY_LEN, MAX_LABEL_LEN, MAX_SEATS_PER_CALL, validateKey, validateLabel, validateNewSeats } from "../src/seat-input";

describe("validateKey", () => {
  test("accepts a normal key, rejects short, long, whitespace, control chars, non-ascii", () => {
    expect(validateKey("sk-abcdef123456")).toEqual({ ok: true, key: "sk-abcdef123456" });
    for (const bad of ["short", "x".repeat(MAX_KEY_LEN + 1), "has space in it1", "tab\tinside12", "new\nline1234", "nul\u0000byte12", "esc\u001b[31mred1", "del\u007fchar12", "ünïcödé-key-1", "line sep1234", "", 5, null, undefined, {}])
      expect(validateKey(bad as unknown).ok).toBe(false);
  });
  test("surrounding whitespace is rejected, not silently trimmed away from a key the admin cannot see", () => {
    expect(validateKey(" sk-abcdef123456").ok).toBe(false);
    expect(validateKey("sk-abcdef123456\n").ok).toBe(false);
  });
  test("an error message never contains the key", () => {
    for (const bad of ["s p a c e s secretcanary", "short"]) {
      const r = validateKey(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).not.toContain("secretcanary");
    }
  });
});

describe("validateLabel", () => {
  test("trims, bounds, rejects control chars and bidi overrides", () => {
    expect(validateLabel("  Ana  ")).toEqual({ ok: true, label: "Ana" });
    for (const bad of ["", "   ", "x".repeat(MAX_LABEL_LEN + 1), "a\u0000b", "a\nb", "a\u001b[2Jb", "a‮b", "a b", "a\u0085b", 3, null])
      expect(validateLabel(bad as unknown).ok).toBe(false);
  });
  test("markup, formulas and commas are legal data (escaped on output), not rejected", () => {
    for (const ok of ["<img src=x onerror=alert(1)>", "=cmd|' /C calc'!A0", "+1", "-1", "@SUM(A1)", "a,b", 'say "hi"']) expect(validateLabel(ok).ok).toBe(true);
  });
});

describe("validateNewSeats", () => {
  const body = (o: object) => o as unknown;
  test("per-seat keys", () => {
    const r = validateNewSeats(body({ seats: [{ label: "a", key: "key-aaaaaaaa" }, { label: "b", key: "key-bbbbbbbb" }] }));
    expect(r).toEqual({ ok: true, seats: [{ label: "a", key: "key-aaaaaaaa" }, { label: "b", key: "key-bbbbbbbb" }], expiresInMin: undefined });
  });
  test("one shared key fills the seats without their own", () => {
    const r = validateNewSeats(body({ sharedKey: "shared-key-1234", seats: [{ label: "a" }, { label: "b", key: "own-key-12345" }] }));
    expect(r.ok && r.seats.map((s) => s.key)).toEqual(["shared-key-1234", "own-key-12345"]);
  });
  test("a seat with no key and no shared key is refused, naming the row but not any key", () => {
    const r = validateNewSeats(body({ seats: [{ label: "a" }] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("1");
  });
  test("count bounds", () => {
    expect(validateNewSeats(body({ sharedKey: "shared-key-1234", seats: [] })).ok).toBe(false);
    expect(validateNewSeats(body({ sharedKey: "shared-key-1234", seats: Array.from({ length: MAX_SEATS_PER_CALL }, (_, i) => ({ label: `s${i}` })) })).ok).toBe(true);
    expect(validateNewSeats(body({ sharedKey: "shared-key-1234", seats: Array.from({ length: MAX_SEATS_PER_CALL + 1 }, (_, i) => ({ label: `s${i}` })) })).ok).toBe(false);
    expect(validateNewSeats(body({ sharedKey: "k", seats: "nope" })).ok).toBe(false);
    expect(validateNewSeats(null).ok).toBe(false);
  });
  test("duplicate labels inside one call are refused (case-insensitive), with the row number", () => {
    const r = validateNewSeats(body({ sharedKey: "shared-key-1234", seats: [{ label: "Ana" }, { label: "bo" }, { label: "ana" }] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("3");
  });
  test("unknown fields are ignored; a non-string / array / object key or label is refused", () => {
    expect(validateNewSeats(body({ sharedKey: ["x"], seats: [{ label: "a" }] })).ok).toBe(false);
    expect(validateNewSeats(body({ seats: [{ label: { a: 1 }, key: "key-aaaaaaaa" }] })).ok).toBe(false);
    expect(validateNewSeats(body({ seats: [null] })).ok).toBe(false);
  });
  test("expiresInMin: whole minutes 1..max only", () => {
    const ok = (m: unknown) => validateNewSeats(body({ sharedKey: "shared-key-1234", seats: [{ label: "a" }], expiresInMin: m })).ok;
    expect(ok(1)).toBe(true);
    expect(ok(14 * 1440)).toBe(true);
    for (const bad of [0, -1, 1.5, "60", NaN, 60 * 24 * 60 + 1, null]) expect(ok(bad)).toBe(false);
  });
  test("error text never contains any key", () => {
    const r = validateNewSeats(body({ seats: [{ label: "a", key: "has space canary-key" }] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r)).not.toContain("canary");
  });
});
