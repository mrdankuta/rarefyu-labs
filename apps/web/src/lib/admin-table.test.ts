import { describe, expect, test } from "bun:test";
import { ariaSort, buildQuery, fmtDuration, fmtExpiry, nextSort, ownerLabel, pollDelay, DEFAULT_VIEW, type View } from "./admin-table";

const view = (o: Partial<View> = {}): View => ({ ...DEFAULT_VIEW, ...o });

describe("buildQuery: the view becomes the API query", () => {
  test("default view asks for the newest first and nothing else", () => {
    expect(buildQuery(view())).toBe("sort=created&dir=desc&limit=50&offset=0");
  });
  test("status, lesson, seat, search and include-ended are sent only when set", () => {
    const q = new URLSearchParams(buildQuery(view({ status: "sleeping", lesson: "intro", seat: "s-1", q: "  Ada  ", includeEnded: true, sort: "idle", dir: "asc", offset: 100 })));
    expect(Object.fromEntries(q)).toEqual({ status: "sleeping", lesson: "intro", seat: "s-1", q: "Ada", include: "ended", sort: "idle", dir: "asc", limit: "50", offset: "100" });
  });
  test("values are URL-encoded", () => {
    expect(buildQuery(view({ q: "a&b=c" }))).toContain("q=a%26b%3Dc");
  });
});

describe("sorting", () => {
  test("clicking a new column sorts it by its natural direction; clicking it again flips", () => {
    expect(nextSort(view({ sort: "created", dir: "desc" }), "idle")).toMatchObject({ sort: "idle", dir: "desc" });
    expect(nextSort(view({ sort: "owner", dir: "asc" }), "owner")).toMatchObject({ sort: "owner", dir: "desc" });
    expect(nextSort(view({ sort: "lesson", dir: "desc" }), "lesson")).toMatchObject({ dir: "asc" });
    expect(nextSort(view({ sort: "created" }), "owner")).toMatchObject({ sort: "owner", dir: "asc" }); // text columns start ascending
  });
  test("changing the sort goes back to the first page", () => {
    expect(nextSort(view({ offset: 100 }), "age").offset).toBe(0);
  });
  test("aria-sort reflects only the active column", () => {
    expect(ariaSort(view({ sort: "age", dir: "asc" }), "age")).toBe("ascending");
    expect(ariaSort(view({ sort: "age", dir: "desc" }), "age")).toBe("descending");
    expect(ariaSort(view({ sort: "age" }), "idle")).toBe("none");
  });
});

describe("durations and labels", () => {
  test.each([
    [0, "0s"], [45, "45s"], [60, "1m"], [125, "2m 5s"], [3600, "1h"], [3725, "1h 2m"], [90_000, "1d 1h"],
  ])("fmtDuration(%p) = %p", (s, out) => expect(fmtDuration(s)).toBe(out));
  test("missing values show a dash", () => {
    expect(fmtDuration(null)).toBe("—");
  });
  test("expiry says expired once it has passed", () => {
    expect(fmtExpiry(3600)).toBe("in 1h");
    expect(fmtExpiry(-30)).toBe("expired");
    expect(fmtExpiry(null)).toBe("—");
  });
  test("owner: email for users, a short ref for anonymous and seat owners", () => {
    expect(ownerLabel({ kind: "user", email: "a@b.co", ref: "deadbeef" })).toBe("a@b.co");
    expect(ownerLabel({ kind: "anonymous", email: null, ref: "deadbeef" })).toBe("anon·deadbeef");
    expect(ownerLabel({ kind: "seat", email: null, ref: "deadbeef" })).toBe("seat·deadbeef");
    expect(ownerLabel({ kind: "user", email: null, ref: "deadbeef" })).toBe("user·deadbeef");
  });
});

describe("pollDelay: steady while healthy, backs off on errors, capped", () => {
  test("healthy polls every 5s", () => expect(pollDelay(0)).toBe(5000));
  test("errors double the delay up to 60s", () => {
    expect([1, 2, 3, 4, 5, 9].map(pollDelay)).toEqual([10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
  });
});
