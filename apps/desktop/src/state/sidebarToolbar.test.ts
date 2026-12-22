import { describe, expect, test } from "bun:test";
import { applySidebarSort, settleAfterDays, settleAfterMs, sidebarSort } from "./sidebarPrefs";
import { type OrderKey, sortSection } from "./sidebarRows";
import { idleSettled, sidebarIdle } from "./thread";

const DAY = 86_400_000;

describe("the sidebar's sort", () => {
  const rows: { id: string; key: OrderKey }[] = [
    { id: "old-running", key: { backAt: 1, running: true, title: "zeta" } },
    { id: "new", key: { backAt: 30, title: "Alpha" } },
    { id: "mid-unseen", key: { backAt: 20, unseen: true, title: "beta" } },
  ];
  const order = (sort: "activity" | "recent" | "title", section: "threads" | "pinned" = "threads") =>
    sortSection(section, rows, (r) => r.key, sort).map((r) => r.id);

  test("activity leads with what runs, then what came back unseen", () => {
    expect(order("activity")).toEqual(["old-running", "mid-unseen", "new"]);
  });

  test("last updated ignores what runs: only when each thread last changed", () => {
    expect(order("recent")).toEqual(["new", "mid-unseen", "old-running"]);
  });

  test("title is A to Z, ignoring case", () => {
    expect(order("title")).toEqual(["new", "mid-unseen", "old-running"]);
  });

  test("manual order is the default and can be restored after a sort", () => {
    expect(sidebarSort()).toBe("manual");
    try {
      applySidebarSort("title");
      expect(sidebarSort()).toBe("title");
    } finally {
      applySidebarSort("manual");
    }
    expect(sidebarSort()).toBe("manual");
  });
});

describe("settling idle threads", () => {
  test("after the chosen days, and never at 0", () => {
    const now = 100 * DAY;
    expect(idleSettled(now - 2 * DAY, now)).toBe(false);
    expect(idleSettled(now - 3 * DAY, now)).toBe(true);
    expect(idleSettled(now - 2 * DAY, now, settleAfterMs(1))).toBe(true);
    expect(idleSettled(now - 90 * DAY, now, settleAfterMs(0))).toBe(false);
  });

  test("a stored day count is one of the choices, else the default", () => {
    expect(settleAfterDays(7)).toBe(7);
    expect(settleAfterDays(0)).toBe(0);
    expect(settleAfterDays(5)).toBe(3);
    expect(settleAfterDays("7")).toBe(3);
  });
});

test("opening an old thread restarts its idle interval after switching away", () => {
  const day = 86_400_000;
  const now = 15 * day;
  const old = { id: "old", updatedAt: day };
  expect(sidebarIdle({}, null)(old, now, 3 * day)).toBe(true);
  expect(sidebarIdle({}, null, { old: now })(old, now, 3 * day)).toBe(false);
  expect(sidebarIdle({}, "old")(old, now, 3 * day)).toBe(false);
  const switched = sidebarIdle({ old: now }, "other");
  expect(switched(old, now + day, 3 * day)).toBe(false);
  expect(switched(old, now + 3 * day, 3 * day)).toBe(true);
  expect(switched({ ...old, updatedAt: now + day }, now + 3 * day, 3 * day)).toBe(false);
});
