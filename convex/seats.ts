/**
 * Class seats backend. Student-facing: `redeem` (needs only the class code).
 * Admin-facing: add/list/get/remove (need ADMIN_SECRET, set with
 * `npx convex env set ADMIN_SECRET <long random>`).
 */
import { v } from "convex/values";
import { mutation, query } from "./_generated/server";

// No 0/O/1/I/L: codes get read aloud and typed by hand.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const MAX_MISSES_PER_MIN = 30; // global: 60 students typo-ing is fine, brute force is not
const normalize = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

function requireAdmin(secret: string) {
  const expected = process.env.ADMIN_SECRET;
  if (!expected) throw new Error("ADMIN_SECRET is not set on this deployment");
  if (secret.length !== expected.length || secret !== expected) throw new Error("unauthorized");
}

const show = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
const LEGACY_TTL_MS = 24 * 3_600_000;
/** Expiry of a seat row; rows from before expiry existed count as created + 24h. */
const expiry = (s: { expiresAt?: number; _creationTime: number }) => s.expiresAt ?? s._creationTime + LEGACY_TTL_MS;

export const add = mutation({
  args: {
    secret: v.string(),
    seats: v.array(v.object({ label: v.string(), key: v.string() })),
    expiresAt: v.number(),
    batch: v.string(),
  },
  handler: async (ctx, { secret, seats, expiresAt, batch }) => {
    requireAdmin(secret);
    if (seats.length < 1 || seats.length > 500) throw new Error("1-500 seats per call");
    const made = [];
    for (const s of seats) {
      let code = "";
      for (;;) {
        const b = crypto.getRandomValues(new Uint8Array(8));
        code = [...b].map((x) => ALPHABET[x % ALPHABET.length]).join("");
        const clash = await ctx.db.query("seats").withIndex("by_code", (q) => q.eq("code", code)).first();
        if (!clash) break;
      }
      const id = await ctx.db.insert("seats", { label: s.label, code, key: s.key, expiresAt, batch });
      made.push({ id, code: show(code), label: s.label });
    }
    return made;
  },
});

export const redeem = mutation({
  args: { code: v.string() },
  handler: async (ctx, { code }) => {
    const now = Date.now();
    const recent = await ctx.db.query("misses").withIndex("by_at", (q) => q.gt("at", now - 60_000)).collect();
    if (recent.length >= MAX_MISSES_PER_MIN) return { ok: false as const, reason: "throttled" as const };
    const norm = normalize(code);
    const seat = norm.length === 8
      ? await ctx.db.query("seats").withIndex("by_code", (q) => q.eq("code", norm)).first()
      : null;
    if (!seat) {
      await ctx.db.insert("misses", { at: now });
      return { ok: false as const, reason: "unknown" as const };
    }
    // Known code but not usable: say why (the holder already has the code, so this reveals nothing new).
    if (seat.revokedAt) return { ok: false as const, reason: "revoked" as const };
    if (expiry(seat) <= now) return { ok: false as const, reason: "expired" as const };
    return { ok: true as const, id: seat._id as string, label: seat.label, key: seat.key, expiresAt: expiry(seat) };
  },
});

export const get = query({
  args: { secret: v.string(), id: v.string() },
  handler: async (ctx, { secret, id }) => {
    requireAdmin(secret);
    const nid = ctx.db.normalizeId("seats", id);
    const s = nid ? await ctx.db.get(nid) : null;
    return s
      ? { id: s._id as string, code: show(s.code), label: s.label, key: s.key, expiresAt: expiry(s), revokedAt: s.revokedAt, batch: s.batch }
      : null;
  },
});

export const list = query({
  args: { secret: v.string() },
  handler: async (ctx, { secret }) => {
    requireAdmin(secret);
    const all = await ctx.db.query("seats").collect();
    return all.map((s) => ({
      id: s._id as string,
      code: show(s.code),
      label: s.label,
      createdAt: new Date(s._creationTime).toISOString(),
      expiresAt: expiry(s),
      revokedAt: s.revokedAt,
      batch: s.batch,
    }));
  },
});

export const remove = mutation({
  args: { secret: v.string(), id: v.string() },
  handler: async (ctx, { secret, id }) => {
    requireAdmin(secret);
    const nid = ctx.db.normalizeId("seats", id);
    if (!nid || !(await ctx.db.get(nid))) return false;
    await ctx.db.delete(nid);
    return true;
  },
});

/**
 * Revoke seats by id, by batch, or all. Idempotent (already-revoked rows are skipped) and the key is wiped from the row.
 * Returns the ids revoked now.
 */
export const revoke = mutation({
  args: { secret: v.string(), ids: v.optional(v.array(v.string())), batch: v.optional(v.string()), all: v.optional(v.boolean()) },
  handler: async (ctx, { secret, ids, batch, all }) => {
    requireAdmin(secret);
    const now = Date.now();
    let rows;
    if (all) rows = await ctx.db.query("seats").collect();
    else if (batch) rows = await ctx.db.query("seats").withIndex("by_batch", (q) => q.eq("batch", batch)).collect();
    else {
      rows = [];
      for (const id of ids ?? []) {
        const nid = ctx.db.normalizeId("seats", id);
        const row = nid ? await ctx.db.get(nid) : null;
        if (row) rows.push(row);
      }
    }
    const done: string[] = [];
    for (const row of rows) {
      if (row.revokedAt) continue;
      await ctx.db.patch(row._id, { revokedAt: now, key: "" });
      done.push(row._id as string);
    }
    return done;
  },
});

/** Move a seat's absolute expiry (epoch ms). A revoked seat stays revoked. */
export const setExpiry = mutation({
  args: { secret: v.string(), id: v.string(), expiresAt: v.number() },
  handler: async (ctx, { secret, id, expiresAt }) => {
    requireAdmin(secret);
    const nid = ctx.db.normalizeId("seats", id);
    const row = nid ? await ctx.db.get(nid) : null;
    if (!nid || !row || row.revokedAt) return false;
    await ctx.db.patch(nid, { expiresAt });
    return true;
  },
});

/** Replace a seat's model key (rotation). Returns "unknown" / "revoked" without touching anything; a revoked seat keeps its wiped key. */
export const setKey = mutation({
  args: { secret: v.string(), id: v.string(), key: v.string() },
  handler: async (ctx, { secret, id, key }) => {
    requireAdmin(secret);
    const nid = ctx.db.normalizeId("seats", id);
    const row = nid ? await ctx.db.get(nid) : null;
    if (!nid || !row) return "unknown" as const;
    if (row.revokedAt) return "revoked" as const;
    await ctx.db.patch(nid, { key });
    return "ok" as const;
  },
});

// Housekeeping: drop old throttle rows. Cheap; call from a cron or by hand.
export const sweepMisses = mutation({
  args: { secret: v.string() },
  handler: async (ctx, { secret }) => {
    requireAdmin(secret);
    const old = await ctx.db.query("misses").withIndex("by_at", (q) => q.lt("at", Date.now() - 3_600_000)).collect();
    for (const m of old) await ctx.db.delete(m._id);
    return old.length;
  },
});
