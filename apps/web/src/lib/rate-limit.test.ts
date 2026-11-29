import { describe, expect, test } from "bun:test";
import { isRateLimited, rateLimitMessage } from "./rate-limit";

describe("rateLimitMessage", () => {
  test("recognises the API's stable code and tells the student how long to wait", () => {
    const body = { code: "rate_limited", retryAfterSec: 12, error: "internal wording" };
    expect(isRateLimited(429, body)).toBe(true);
    expect(rateLimitMessage(body)).toBe("Slow down a little — please try again in 12 seconds.");
  });
  test("singular second, Retry-After header as fallback, sane default", () => {
    expect(rateLimitMessage({ code: "rate_limited", retryAfterSec: 1 })).toBe("Slow down a little — please try again in 1 second.");
    expect(rateLimitMessage({ code: "rate_limited" }, "30")).toBe("Slow down a little — please try again in 30 seconds.");
    expect(rateLimitMessage(null)).toBe("Slow down a little — please try again in 30 seconds.");
  });
  test("other 429s (quotas) are not rate limits; unreadable bodies don't crash", () => {
    expect(isRateLimited(429, { code: "quota_ip" })).toBe(false);
    expect(isRateLimited(429, null)).toBe(false);
    expect(isRateLimited(200, { code: "rate_limited" })).toBe(false);
  });
});

import { creationRefusal } from "./rate-limit";
describe("creationRefusal (what the home page says for a refused create)", () => {
  test("429s: rate limit, per-IP cap, own live workspace, and an unreadable body (e.g. a CDN's HTML 429)", () => {
    expect(creationRefusal(429, { code: "rate_limited", retryAfterSec: 7 }, null).message).toBe("Slow down a little — please try again in 7 seconds.");
    expect(creationRefusal(429, { code: "quota_ip" }, null).message).toMatch(/Too many workspaces/);
    expect(creationRefusal(429, { code: "quota_owner", existingId: "abc" }, null)).toMatchObject({ existingId: "abc", message: "You already have a live workspace." });
    const odd = creationRefusal(429, {}, "20");
    expect(odd.message).toBe("Slow down a little — please try again in 20 seconds.");
    expect(odd.existingId).toBeNull();
  });
  test("503s: paused, disk low (no doubled 'try again'), capacity", () => {
    expect(creationRefusal(503, { code: "paused" }, null).message).toMatch(/paused/);
    const d = creationRefusal(503, { code: "disk_low", error: "the lab's disk is nearly full", retryAfterSec: 60 }, null).message;
    expect(d).toBe("The lab's disk is nearly full. Please try again in about 60 seconds.");
    expect(creationRefusal(503, { error: "we're at capacity right now", retryAfterSec: 30 }, null).message).toBe("Sorry, we're at capacity right now. Please try again in about 30 seconds.");
  });
});
