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
