import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  // One row per student: code → model key. Keys never leave except through `redeem`
  // (student's code) or `get` (server secret).
  seats: defineTable({
    label: v.string(),
    code: v.string(), // normalised: uppercase A-Z0-9, no dash
    key: v.string(), // emptied when the seat is revoked
    // Absolute expiry (epoch ms). Rows made before expiry existed lack it: they count as created + 24h.
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    batch: v.optional(v.string()), // what one `add` call issued, so a class can be revoked together
  })
    .index("by_code", ["code"])
    .index("by_batch", ["batch"]),
  // Failed redeem attempts, for a global guess throttle (Convex can't see client IPs).
  misses: defineTable({ at: v.number() }).index("by_at", ["at"]),
});
