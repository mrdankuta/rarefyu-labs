// Older tests create workspaces with one identity and read them back anonymously.
// Ownership enforcement is ON by default (see app.ts); suites that exercise it opt in.
process.env.ENFORCE_OWNERSHIP = "0";

// Admin routes are disabled without a strong ADMIN_TOKEN (>= 24 chars, not the placeholder). Tests use this one.
export const TEST_ADMIN_TOKEN = "test-admin-token-0123456789abcdef";
process.env.ADMIN_TOKEN = TEST_ADMIN_TOKEN;
export const ADMIN_AUTH = { authorization: `Bearer ${TEST_ADMIN_TOKEN}` };

// Rate-limit buckets are process-global: every test starts with full ones.
import { beforeEach } from "bun:test";
import { resetRateLimits } from "../src/rate-limit";
import { resetSessionStoreState } from "../src/session-store";
beforeEach(() => {
  resetRateLimits();
  resetSessionStoreState();
});
