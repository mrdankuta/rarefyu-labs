import { describe, expect, test } from "bun:test";
import { filterTopLevelSessions, formatRelativeTime, isTopLevelSession, sessionDisplayTitle } from "./sessions";

describe("sessions helpers", () => {
  test("isTopLevelSession and filterTopLevelSessions exclude child sessions and sort newest first", () => {
    const raw = [
      { id: "ses_old", title: "Old", time: { created: 1000, updated: 2000 } },
      { id: "ses_child", parentID: "ses_old", title: "Subagent", time: { created: 5000, updated: 9000 } },
      { id: "ses_child2", parentId: "ses_new", title: "Subagent 2", time: { created: 5000, updated: 9500 } },
      { id: "ses_new", title: "New", time: { created: 3000, updated: 4000 } },
      { id: "ses_created_only", title: "Created only", time: { created: 3500 } },
    ];
    expect(isTopLevelSession(raw[0]!)).toBe(true);
    expect(isTopLevelSession(raw[1]!)).toBe(false);
    expect(isTopLevelSession(raw[2]!)).toBe(false);
    expect(filterTopLevelSessions(raw).map((s) => s.id)).toEqual(["ses_new", "ses_created_only", "ses_old"]);
  });

  test("sessionDisplayTitle falls back to Untitled conversation", () => {
    expect(sessionDisplayTitle({ title: "  My chat  " })).toBe("My chat");
    expect(sessionDisplayTitle({ title: "   " })).toBe("Untitled conversation");
    expect(sessionDisplayTitle({})).toBe("Untitled conversation");
    expect(sessionDisplayTitle(null)).toBe("Untitled conversation");
  });

  test("formatRelativeTime formats seconds, minutes, hours, days, and older dates", () => {
    const now = new Date("2026-12-02T12:00:00Z").getTime();
    expect(formatRelativeTime(undefined, now)).toBe("");
    expect(formatRelativeTime(now - 10_000, now)).toBe("Just now");
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe("3h ago");
    expect(formatRelativeTime(now - 2 * 86400_000, now)).toBe("2d ago");
    expect(formatRelativeTime(now - 10 * 86400_000, now)).toBe("Nov 22");
  });
});
