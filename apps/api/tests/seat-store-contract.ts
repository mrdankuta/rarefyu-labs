import { expect, test } from "bun:test";
import { addSeats, getSeat, listSeats, redeemSeatCode, revokeAllSeats, revokeBatch, revokeSeat, seatIsValid, seatState, setSeatExpiry, setSeatKey } from "../src/seats";

/**
 * Behaviour every seat store backend (file, Convex) must share. The store interface in seats.ts is the single place of
 * truth: the HTTP layer and the gate only ever talk to it. Run from seat-store.file.test.ts and seats-convex.test.ts.
 * `track` registers created ids for cleanup.
 */
export function seatStoreContract(track: (...ids: string[]) => void) {
  test("a new seat is active with an absolute expiry; expired codes are refused with a reason", async () => {
    const [a] = await addSeats([{ label: "ana", key: "sk-ana-key-1234" }], { expiresInMin: 60 });
    track(a!.id);
    expect(Date.parse(a!.expiresAt) - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    expect((await redeemSeatCode(a!.code)).ok).toBe(true);
    expect(await seatState(a!.id)).toBe("active");
    expect(await setSeatExpiry(a!.id, Date.now() - 1000)).toBe(true);
    expect(await redeemSeatCode(a!.code)).toEqual({ ok: false, reason: "expired" });
    expect(await seatIsValid(a!.id)).toBe(false);
    expect((await listSeats()).find((s) => s.id === a!.id)?.status).toBe("expired");
    expect(await setSeatExpiry(a!.id, Date.now() + 60_000)).toBe(true); // extending brings it back
    expect(await seatIsValid(a!.id)).toBe(true);
  });

  test("revoke is immediate (cache cleared), idempotent, wipes the key and is listed as revoked", async () => {
    const [a] = await addSeats([{ label: "ben", key: "sk-ben-key-5678" }]);
    track(a!.id);
    expect(await seatIsValid(a!.id)).toBe(true); // warm the cache
    expect(await revokeSeat(a!.id)).toBe("revoked");
    expect(await seatIsValid(a!.id)).toBe(false);
    expect(await revokeSeat(a!.id)).toBe("already");
    expect(await revokeSeat("no-such-seat")).toBe("unknown");
    expect(await redeemSeatCode(a!.code)).toEqual({ ok: false, reason: "revoked" });
    const row = (await listSeats()).find((s) => s.id === a!.id)!;
    expect(row.status).toBe("revoked");
    expect(row.revokedAt).toBeTruthy();
    expect(JSON.stringify(await listSeats())).not.toContain("sk-ben-key");
    expect(await setSeatExpiry(a!.id, Date.now() + 60_000)).toBe(false); // revoked stays revoked
    expect(await seatIsValid(a!.id)).toBe(false);
  });

  test("revoking a batch touches only that batch; revoke-all revokes the rest", async () => {
    const one = await addSeats([{ label: "c1", key: "sk-c1-key-0001" }, { label: "c2", key: "sk-c2-key-0002" }]);
    const [other] = await addSeats([{ label: "d", key: "sk-d-key-00003" }]);
    track(...one.map((s) => s.id), other!.id);
    expect(one[0]!.batch).toBe(one[1]!.batch);
    expect((await revokeBatch(one[0]!.batch!)).sort()).toEqual([one[0]!.id, one[1]!.id].sort());
    expect(await revokeBatch(one[0]!.batch!)).toEqual([]);
    expect(await seatIsValid(other!.id)).toBe(true);
    expect(await revokeAllSeats()).toContain(other!.id);
    expect(await seatIsValid(other!.id)).toBe(false);
  });

  test("setSeatKey replaces the stored key, keeps the code, refuses unknown and revoked seats, and never lists the key", async () => {
    const [a] = await addSeats([{ label: "kay", key: "sk-old-key-0001" }]);
    track(a!.id);
    expect(await setSeatKey(a!.id, "sk-new-key-0002")).toBe("ok");
    expect((await getSeat(a!.id))!.key).toBe("sk-new-key-0002");
    expect((await redeemSeatCode(a!.code)).ok).toBe(true);
    const r = await redeemSeatCode(a!.code);
    expect(r.ok && r.seat.key).toBe("sk-new-key-0002");
    expect(JSON.stringify(await listSeats())).not.toContain("sk-new-key");
    expect(await setSeatKey("no-such-seat", "sk-new-key-0003")).toBe("unknown");
    await revokeSeat(a!.id);
    expect(await setSeatKey(a!.id, "sk-new-key-0004")).toBe("revoked");
    expect((await getSeat(a!.id))!.key).toBe(""); // a revoked seat stays empty
  });

  test("addSeats uses a caller-supplied batch id (so the audit entry can name it before the seats exist)", async () => {
    const made = await addSeats([{ label: "z1", key: "sk-z1-key-00001" }], { batch: "batch-from-caller" });
    track(...made.map((s) => s.id));
    expect(made[0]!.batch).toBe("batch-from-caller");
    expect((await listSeats()).find((s) => s.id === made[0]!.id)?.batch).toBe("batch-from-caller");
  });
}
