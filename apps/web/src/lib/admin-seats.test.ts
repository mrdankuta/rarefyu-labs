import { describe, expect, test } from "bun:test";
import {
  codesCsv,
  createSeats,
  csvCell,
  daysToMinutes,
  DEFAULT_SEAT_FILTER,
  filterAndSortSeats,
  hasActiveSeatFilters,
  listSeats,
  nextSeatSort,
  parseKeyedLines,
  parseLabelLines,
  rotateSeatKey,
  setSeatExpiry,
  revokeSeat,
  checkKey,
  seatAriaSort,
  seatBatches,
  statusWord,
  type SeatRow,
} from "./admin-seats";

const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => (async () => new Response(JSON.stringify(body), { status, headers })) as unknown as typeof fetch;
const boom = (async () => { throw new TypeError("fail"); }) as unknown as typeof fetch;

describe("parseKeyedLines (label,key like scripts/seats.ts)", () => {
  test("splits at the LAST comma, trims, skips blanks and # comments, handles CRLF and a BOM", () => {
    const r = parseKeyedLines("﻿# class A\r\nAna Lopez, sk-aaaaaaaa1\r\n\r\n  \"Bo, Jr\",sk-bbbbbbbb2\nCy,sk-cccccccc3");
    expect(r.errors).toEqual([]);
    expect(r.rows).toEqual([{ label: "Ana Lopez", key: "sk-aaaaaaaa1" }, { label: "\"Bo, Jr\"", key: "sk-bbbbbbbb2" }, { label: "Cy", key: "sk-cccccccc3" }]);
  });
  test("errors carry the line number and never the key", () => {
    const r = parseKeyedLines("no key here\nAna,short\nBo,sk-has space-canary1,\n,sk-emptylabel1");
    expect(r.errors.map((e) => e.line)).toEqual([1, 2, 3, 4]);
    expect(JSON.stringify(r.errors)).not.toContain("canary");
    expect(JSON.stringify(r.errors)).not.toContain("short");
    expect(r.rows).toEqual([]);
  });
  test("duplicate labels and more than 500 lines are errors", () => {
    expect(parseKeyedLines("a,sk-aaaaaaaa1\nA,sk-bbbbbbbb2").errors[0]).toMatchObject({ line: 2 });
    const many = Array.from({ length: 501 }, (_, i) => `s${i},sk-key-${String(i).padStart(6, "0")}`).join("\n");
    expect(parseKeyedLines(many).errors.length).toBeGreaterThan(0);
  });
  test("control characters in a label are an error", () => {
    expect(parseKeyedLines("a\u0007b,sk-aaaaaaaa1").errors).toHaveLength(1);
  });
});

describe("parseLabelLines", () => {
  test("one label per line; commas stay in the label; blanks and comments skipped", () => {
    expect(parseLabelLines("Ana\n\n# x\nBo, Jr\n  Cy  ").rows).toEqual(["Ana", "Bo, Jr", "Cy"]);
  });
  test("dupes, long labels, controls, >500 are errors with line numbers", () => {
    const r = parseLabelLines(`Ana\nana\n${"x".repeat(81)}\nbad\u0000`);
    expect(r.errors.map((e) => e.line)).toEqual([2, 3, 4]);
    expect(parseLabelLines(Array.from({ length: 501 }, (_, i) => `s${i}`).join("\n")).errors.length).toBeGreaterThan(0);
  });
});

describe("checkKey", () => {
  test("same rules as the server; messages never echo the key", () => {
    expect(checkKey("sk-abcdef123456")).toEqual({ ok: true });
    for (const bad of ["", "short", "has space in it1", "tab\tinside12", "x".repeat(513), "ünïcödé-key-1"]) {
      const r = checkKey(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).not.toContain(bad.slice(0, 4) === "has " ? "has space" : "\u0000");
    }
  });
});

describe("csvCell / codesCsv: a downloaded sheet must not run code in a spreadsheet", () => {
  test("formula starters are neutralised, quotes and commas are escaped", () => {
    expect(csvCell("Ana")).toBe("Ana");
    for (const f of ["=cmd|' /C calc'!A0", "+1", "-1", "@SUM(A1)", "\tx", "\rx"]) expect(csvCell(f).replace(/^"/, "")).toStartWith("'");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
  });
  test("label,code lines, a header-free format like scripts/seats.ts", () => {
    expect(codesCsv([{ label: "Ana", code: "AB23-CD45" }, { label: "=evil()", code: "ZZ99-YY88" }])).toBe("Ana,AB23-CD45\n'=evil(),ZZ99-YY88\n");
  });
});

describe("days", () => {
  test("daysToMinutes", () => { expect(daysToMinutes(14)).toBe(20160); expect(daysToMinutes(1)).toBe(1440); });
  test("statusWord says the state in words", () => { expect(statusWord("revoked")).toBe("Revoked"); expect(statusWord("active")).toBe("Active"); expect(statusWord("expired")).toBe("Expired"); });
});

describe("api client", () => {
  test("listSeats returns the rows and defaults", async () => {
    const r = await listSeats(reply(200, { seats: [{ id: "a", label: "Ana", code: "AB••-••••", status: "active", expiresAt: "2030-01-01T00:00:00Z", createdAt: "x", batch: "b", inUse: false, workspaceId: null, revokedAt: null }], defaults: { ttlMin: 1440, maxTtlMin: 86400, maxPerCall: 500 } }));
    expect(r.ok && r.seats).toHaveLength(1);
    expect(r.ok && r.defaults.ttlMin).toBe(1440);
  });
  test("createSeats posts JSON once and returns the codes; the request body is the only place the key goes", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const f = (async (url: string, init: RequestInit) => { seen = { url, init }; return new Response(JSON.stringify({ ok: true, batch: "b1", seats: [{ id: "1", code: "AB23-CD45", label: "Ana", expiresAt: "2030-01-01T00:00:00Z", batch: "b1" }] }), { status: 201 }); }) as unknown as typeof fetch;
    const r = await createSeats({ seats: [{ label: "Ana" }], sharedKey: "sk-secretvalue-1", expiresInMin: 1440 }, f);
    expect(r.ok && r.seats[0]!.code).toBe("AB23-CD45");
    expect(seen!.url).toBe("/api/dash/seats");
    expect(seen!.init.method).toBe("POST");
    expect((seen!.init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(seen!.init.cache).toBe("no-store");
    expect(JSON.parse(String(seen!.init.body)).sharedKey).toBe("sk-secretvalue-1");
  });
  test("failures are described and none of them contain the key; the server's message is shown only for a 400", async () => {
    const kind = async (s: number, body: unknown = {}, h = {}) => { const r = await createSeats({ seats: [{ label: "a" }], sharedKey: "sk-secretvalue-1" }, reply(s, body, h)); return r.ok ? "ok" : r.kind; };
    expect(await kind(400, { code: "bad_body", error: "row 2: duplicate label" })).toBe("invalid");
    expect(await kind(401)).toBe("signin");
    expect(await kind(403)).toBe("forbidden");
    expect(await kind(413)).toBe("invalid");
    expect(await kind(429, {}, { "retry-after": "9" })).toBe("limited");
    expect(await kind(500, { code: "audit_unavailable" })).toBe("audit");
    expect(await kind(503, { code: "seat_backend_unavailable" })).toBe("server");
    expect(await kind(500)).toBe("server");
    const net = await createSeats({ seats: [{ label: "a" }], sharedKey: "sk-secretvalue-1" }, boom);
    expect(net.ok).toBe(false);
    for (const r of [net, await createSeats({ seats: [{ label: "a" }], sharedKey: "sk-secretvalue-1" }, reply(400, { code: "bad_body", error: "row 1: x" }))]) expect(JSON.stringify(r)).not.toContain("secretvalue");
    const e = await createSeats({ seats: [{ label: "a" }] }, reply(400, { code: "bad_body", error: "row 2: duplicate label" }));
    expect(!e.ok && e.message).toContain("row 2: duplicate label");
  });
  test("revoke, expiry, rotate hit the encoded seat routes", async () => {
    const calls: { url: string; body: unknown }[] = [];
    const f = (async (url: string, init: RequestInit) => { calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined }); return new Response(JSON.stringify({ ok: true, already: false, workspaceEnded: true, expiresAt: "2030-01-01T00:00:00Z", applied: "live" }), { status: 200 }); }) as unknown as typeof fetch;
    expect(await revokeSeat("a/b", f)).toMatchObject({ ok: true, workspaceEnded: true });
    expect(await setSeatExpiry("a/b", 120, f)).toMatchObject({ ok: true });
    expect(await rotateSeatKey("a/b", "sk-rotated-key-1", f)).toMatchObject({ ok: true, applied: "live" });
    expect(calls.map((c) => c.url)).toEqual(["/api/dash/seats/a%2Fb/revoke", "/api/dash/seats/a%2Fb/expiry", "/api/dash/seats/a%2Fb/key"]);
    expect(calls[1]!.body).toEqual({ expiresInMin: 120 });
    expect(calls[2]!.body).toEqual({ key: "sk-rotated-key-1" });
  });
  test("409 revoked is explained", async () => {
    const r = await setSeatExpiry("x", 5, reply(409, { code: "seat_revoked" }));
    expect(!r.ok && r.kind).toBe("conflict");
  });
});

describe("seats CSV import", () => {
  test("template imports as nothing but examples in shared mode (comments skipped)", async () => {
    const { importSeatsCsv, SEATS_CSV_TEMPLATE } = await import("./admin-seats");
    const r = importSeatsCsv(SEATS_CSV_TEMPLATE);
    expect(r).toEqual({ ok: true, mode: "shared", text: "Example Student 1\nExample Student 2", count: 2 });
  });
  test("labels only, quoted comma, BOM, CRLF", async () => {
    const { importSeatsCsv } = await import("./admin-seats");
    expect(importSeatsCsv('﻿label,key\r\n"Lopez, Ana",\r\nBo Chen\r\n')).toEqual({ ok: true, mode: "shared", text: "Lopez, Ana\nBo Chen", count: 2 });
  });
  test("every row keyed -> lines mode; mixed refused without leaking keys; empty and extra columns refused", async () => {
    const { importSeatsCsv, parseKeyedLines } = await import("./admin-seats");
    const ok = importSeatsCsv('label,key\n"Lopez, Ana",sk-aaaaaaaa1\nBo,sk-bbbbbbbb2');
    expect(ok.ok && ok.mode).toBe("lines");
    if (ok.ok) expect(parseKeyedLines(ok.text).rows).toEqual([{ label: "Lopez, Ana", key: "sk-aaaaaaaa1" }, { label: "Bo", key: "sk-bbbbbbbb2" }]);
    const mixed = importSeatsCsv("Ana,sk-secretsecret1\nBo,");
    expect(mixed.ok).toBe(false);
    expect(JSON.stringify(mixed)).not.toContain("secret");
    expect(importSeatsCsv("label,key\n").ok).toBe(false);
    expect(importSeatsCsv("a,b,c").ok).toBe(false);
  });
});

describe("seat filtering and sorting", () => {
  const sample: SeatRow[] = [
    {
      id: "seat-1",
      label: "Dan Kuta",
      code: "DK••••••",
      status: "active",
      createdAt: "2026-12-01T10:00:00Z",
      expiresAt: "2026-12-14T18:00:00Z",
      revokedAt: null,
      batch: "6a4d8082-1111",
      inUse: true,
      workspaceId: "4643589b-aaaa",
    },
    {
      id: "seat-2",
      label: "Yvonne Musukuma",
      code: "FU••••••",
      status: "active",
      createdAt: "2026-12-02T10:00:00Z",
      expiresAt: "2026-12-12T18:00:00Z",
      revokedAt: null,
      batch: "462c8102-2222",
      inUse: false,
      workspaceId: null,
    },
    {
      id: "seat-3",
      label: "Abiola Akande",
      code: "R2••••••",
      status: "revoked",
      createdAt: "2026-11-30T10:00:00Z",
      expiresAt: "2026-12-10T18:00:00Z",
      revokedAt: "2026-12-01T12:00:00Z",
      batch: "462c8102-2222",
      inUse: false,
      workspaceId: null,
    },
    {
      id: "seat-4",
      label: "Confidence Idam",
      code: "KE••••••",
      status: "expired",
      createdAt: "2026-11-29T10:00:00Z",
      expiresAt: "2026-12-01T18:00:00Z",
      revokedAt: null,
      batch: undefined,
      inUse: true,
      workspaceId: "ws-9999",
    },
  ];

  test("seatBatches returns sorted unique non-empty batch IDs", () => {
    expect(seatBatches(sample)).toEqual(["462c8102-2222", "6a4d8082-1111"]);
  });

  test("hasActiveSeatFilters reflects query, status, batch, and usage", () => {
    expect(hasActiveSeatFilters(DEFAULT_SEAT_FILTER)).toBe(false);
    expect(hasActiveSeatFilters({ ...DEFAULT_SEAT_FILTER, q: "   " })).toBe(false);
    expect(hasActiveSeatFilters({ ...DEFAULT_SEAT_FILTER, q: "dan" })).toBe(true);
    expect(hasActiveSeatFilters({ ...DEFAULT_SEAT_FILTER, status: "active" })).toBe(true);
    expect(hasActiveSeatFilters({ ...DEFAULT_SEAT_FILTER, batch: "462c8102-2222" })).toBe(true);
    expect(hasActiveSeatFilters({ ...DEFAULT_SEAT_FILTER, usage: "in-use" })).toBe(true);
  });

  test("filterAndSortSeats searches by label, code, batch, id, and workspaceId", () => {
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, q: "dan" }).map((s) => s.id)).toEqual(["seat-1"]);
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, q: "r2" }).map((s) => s.id)).toEqual(["seat-3"]);
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, q: "6a4d8082" }).map((s) => s.id)).toEqual(["seat-1"]);
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, q: "ws-9999" }).map((s) => s.id)).toEqual(["seat-4"]);
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, q: "seat-2" }).map((s) => s.id)).toEqual(["seat-2"]);
  });

  test("filterAndSortSeats filters by status, batch, usage, and combinations", () => {
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, status: "revoked" }).map((s) => s.id)).toEqual(["seat-3"]);
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, batch: "462c8102-2222" }).map((s) => s.id)).toEqual(["seat-2", "seat-3"]);
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, usage: "in-use" }).map((s) => s.id)).toEqual(["seat-1", "seat-4"]);
    expect(filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, usage: "unused" }).map((s) => s.id)).toEqual(["seat-2", "seat-3"]);
    expect(
      filterAndSortSeats(sample, { ...DEFAULT_SEAT_FILTER, status: "active", batch: "462c8102-2222", usage: "unused" }).map((s) => s.id),
    ).toEqual(["seat-2"]);
  });

  test("nextSeatSort, seatAriaSort, and sorting across columns", () => {
    const byLabelAsc = nextSeatSort(DEFAULT_SEAT_FILTER, "label");
    expect(byLabelAsc).toMatchObject({ sort: "label", dir: "asc" });
    expect(seatAriaSort(byLabelAsc, "label")).toBe("ascending");
    expect(seatAriaSort(byLabelAsc, "status")).toBe("none");
    expect(filterAndSortSeats(sample, byLabelAsc).map((s) => s.id)).toEqual(["seat-3", "seat-4", "seat-1", "seat-2"]);

    const byLabelDesc = nextSeatSort(byLabelAsc, "label");
    expect(byLabelDesc).toMatchObject({ sort: "label", dir: "desc" });
    expect(seatAriaSort(byLabelDesc, "label")).toBe("descending");
    expect(filterAndSortSeats(sample, byLabelDesc).map((s) => s.id)).toEqual(["seat-2", "seat-1", "seat-4", "seat-3"]);

    const byStatus = nextSeatSort(DEFAULT_SEAT_FILTER, "status");
    expect(filterAndSortSeats(sample, byStatus).map((s) => s.id)).toEqual(["seat-1", "seat-2", "seat-4", "seat-3"]);

    const byExpires = nextSeatSort(DEFAULT_SEAT_FILTER, "expires");
    expect(byExpires.dir).toBe("desc");
    expect(filterAndSortSeats(sample, byExpires).map((s) => s.id)).toEqual(["seat-1", "seat-2", "seat-3", "seat-4"]);

    const byBatch = nextSeatSort(DEFAULT_SEAT_FILTER, "batch");
    expect(filterAndSortSeats(sample, byBatch).map((s) => s.id)).toEqual(["seat-4", "seat-3", "seat-2", "seat-1"]);

    const byWorkspace = nextSeatSort(DEFAULT_SEAT_FILTER, "workspace");
    expect(filterAndSortSeats(sample, byWorkspace).map((s) => s.id)).toEqual(["seat-3", "seat-2", "seat-4", "seat-1"]);
  });
});
