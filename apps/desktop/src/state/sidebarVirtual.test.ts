import { describe, expect, test } from "bun:test";
import {
  BRANCH_TOGGLE_HEIGHT,
  computeVirtualWindow,
  measureVirtualList,
  NESTED_ROW_HEIGHT,
  SIDEBAR_ROW_GAP,
  sameVirtualWindow,
  scrollTopForItem,
  sidebarGroupHeight,
  sidebarRowHeight,
} from "./sidebarVirtual";

describe("sidebarVirtual", () => {
  test("row and group heights match layout variants", () => {
    expect(sidebarRowHeight("card", false)).toBe(78);
    expect(sidebarRowHeight("folder", false)).toBe(54);
    expect(sidebarRowHeight("slim", false)).toBe(36);
    expect(sidebarRowHeight("outline", false)).toBe(36);
    expect(sidebarRowHeight("card", true)).toBe(36);

    expect(sidebarGroupHeight("card", false, 0, false)).toBe(78);
    expect(sidebarGroupHeight("card", false, 2, true)).toBe(
      78 + 2 * (NESTED_ROW_HEIGHT + SIDEBAR_ROW_GAP) + (BRANCH_TOGGLE_HEIGHT + SIDEBAR_ROW_GAP),
    );
  });

  test("measureVirtualList computes exact prefix sums and total height", () => {
    const metrics = measureVirtualList([78, 78, 78], 2);
    expect(metrics.tops).toEqual([0, 80, 160]);
    expect(metrics.totalHeight).toBe(238);
    expect(measureVirtualList([], 2)).toEqual({ tops: [], heights: [], totalHeight: 0 });
  });

  test("computeVirtualWindow slices and preserves exact total height across scroll positions", () => {
    const heights = Array.from({ length: 500 }, () => 78);
    const metrics = measureVirtualList(heights, 2);

    const top = computeVirtualWindow(metrics, 0, 800, 400);
    expect(top.start).toBe(0);
    expect(top.paddingTop).toBe(0);
    expect(top.end).toBeLessThan(30);
    expect(top.end).toBeGreaterThan(10);

    const mid = computeVirtualWindow(metrics, 10_000, 10_800, 400);
    expect(mid.start).toBeGreaterThan(100);
    expect(mid.end).toBeLessThan(160);
    const midContentHeight =
      (mid.end - mid.start) * 78 + Math.max(0, mid.end - mid.start - 1) * SIDEBAR_ROW_GAP;
    expect(mid.paddingTop + midContentHeight + mid.paddingBottom).toBe(metrics.totalHeight);

    const bottom = computeVirtualWindow(metrics, metrics.totalHeight - 800, metrics.totalHeight, 400);
    expect(bottom.end).toBe(500);
    expect(bottom.paddingBottom).toBe(0);
    const bottomContentHeight =
      (bottom.end - bottom.start) * 78 + Math.max(0, bottom.end - bottom.start - 1) * SIDEBAR_ROW_GAP;
    expect(bottom.paddingTop + bottomContentHeight + bottom.paddingBottom).toBe(metrics.totalHeight);
  });

  test("computeVirtualWindow mounts zero rows when completely outside the viewport and overscan", () => {
    const metrics = measureVirtualList(
      Array.from({ length: 50 }, () => 78),
      2,
    );
    const below = computeVirtualWindow(metrics, -2000, -1000, 400);
    expect(below).toEqual({ start: 0, end: 0, paddingTop: metrics.totalHeight, paddingBottom: 0 });

    const above = computeVirtualWindow(metrics, metrics.totalHeight + 1000, metrics.totalHeight + 2000, 400);
    expect(above).toEqual({ start: 0, end: 0, paddingTop: metrics.totalHeight, paddingBottom: 0 });
  });

  test("computeVirtualWindow handles variable-height items with nested branches", () => {
    const heights = [180, 78, 78, 220, 78, 78];
    const metrics = measureVirtualList(heights, 2);
    const win = computeVirtualWindow(metrics, 200, 420, 0);
    expect(win.start).toBe(1);
    expect(win.end).toBe(4);
    const rendered = heights.slice(win.start, win.end);
    const renderedHeight =
      rendered.reduce((sum, h) => sum + h, 0) + Math.max(0, rendered.length - 1) * SIDEBAR_ROW_GAP;
    expect(win.paddingTop + renderedHeight + win.paddingBottom).toBe(metrics.totalHeight);
  });

  test("sameVirtualWindow compares all four fields", () => {
    const a = { start: 2, end: 10, paddingTop: 160, paddingBottom: 400 };
    expect(sameVirtualWindow(a, { ...a })).toBe(true);
    expect(sameVirtualWindow(a, { ...a, end: 11 })).toBe(false);
    expect(sameVirtualWindow(a, { ...a, paddingTop: 162 })).toBe(false);
  });

  test("scrollTopForItem scrolls only when item is outside viewport margins", () => {
    expect(scrollTopForItem(100, 200, 78, 250, 500, 12)).toBe(250);
    expect(scrollTopForItem(100, 50, 78, 250, 500, 12)).toBe(138);
    expect(scrollTopForItem(100, 800, 78, 250, 500, 12)).toBe(490);
  });
});
