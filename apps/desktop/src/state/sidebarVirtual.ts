import type { RowVariant } from "./sidebarRows";

/** Lists at or below this count render directly without windowing. */
export const SIDEBAR_VIRTUAL_THRESHOLD = 30;

/** Extra pixels kept mounted above and below the scroll viewport. */
export const SIDEBAR_VIRTUAL_OVERSCAN_PX = 400;

/** Fallback viewport height used before the scroll container is measured. */
export const DEFAULT_VIEWPORT_HEIGHT = 900;

/** Vertical gap between consecutive sidebar rows, matching `ui/SidebarFolds.tsx` `ROW_GAP`. */
export const SIDEBAR_ROW_GAP = 2;

/** Pixel height of a nested branch row (always compact). */
export const NESTED_ROW_HEIGHT = 36;

/** Pixel height of the "+N more" / "Show fewer" control under a branch group. */
export const BRANCH_TOGGLE_HEIGHT = 24;

/** Exact pixel height of a top-level thread row for its layout variant (`ui/SidebarRowLayout.tsx`). */
export function sidebarRowHeight(variant: RowVariant, compact: boolean): number {
  if (compact) return 36;
  if (variant === "card") return 78;
  if (variant === "folder") return 54;
  return 36;
}

/** Total pixel height of one top-level item including any nested branch rows and toggle below it. */
export function sidebarGroupHeight(
  variant: RowVariant,
  compact: boolean,
  branchCount: number,
  hasBranchToggle: boolean,
): number {
  let height = sidebarRowHeight(variant, compact);
  if (branchCount > 0) height += branchCount * (NESTED_ROW_HEIGHT + SIDEBAR_ROW_GAP);
  if (hasBranchToggle) height += BRANCH_TOGGLE_HEIGHT + SIDEBAR_ROW_GAP;
  return height;
}

export interface VirtualMetrics {
  /** Top offset of each item within the list, in pixels. */
  tops: number[];
  /** Height of each item, in pixels. */
  heights: number[];
  /** Total height of the entire list, in pixels. */
  totalHeight: number;
}

/** Compute prefix-sum top offsets and total height for item heights separated by `gap`. */
export function measureVirtualList(heights: readonly number[], gap = SIDEBAR_ROW_GAP): VirtualMetrics {
  const n = heights.length;
  const tops = new Array<number>(n);
  let y = 0;
  for (let i = 0; i < n; i++) {
    tops[i] = y;
    y += heights[i]! + (i < n - 1 ? gap : 0);
  }
  return { tops, heights: heights as number[], totalHeight: y };
}

export interface VirtualWindow {
  /** First item index in the mounted slice (inclusive). */
  start: number;
  /** Last item index in the mounted slice (exclusive). */
  end: number;
  /** Top padding replacing unmounted items before `start`, in pixels. */
  paddingTop: number;
  /** Bottom padding replacing unmounted items from `end` onward, in pixels. */
  paddingBottom: number;
}

/**
 * Compute the mounted slice `[start, end)` and top/bottom padding for a list inside a scroll
 * container, given the visible band `[viewTop, viewBottom]` in the list's own coordinates.
 */
export function computeVirtualWindow(
  metrics: VirtualMetrics,
  viewTop: number,
  viewBottom: number,
  overscan = SIDEBAR_VIRTUAL_OVERSCAN_PX,
): VirtualWindow {
  const { tops, heights, totalHeight } = metrics;
  const n = tops.length;
  if (n === 0) return { start: 0, end: 0, paddingTop: 0, paddingBottom: 0 };

  if (viewBottom + overscan < 0 || viewTop - overscan > totalHeight) {
    return { start: 0, end: 0, paddingTop: totalHeight, paddingBottom: 0 };
  }

  const minY = Math.max(0, viewTop - overscan);
  const maxY = Math.min(totalHeight, viewBottom + overscan);

  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tops[mid]! + heights[mid]! < minY) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;

  lo = start;
  hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (tops[mid]! <= maxY) lo = mid + 1;
    else hi = mid;
  }
  const end = Math.max(start + 1, Math.min(n, lo));

  const paddingTop = start > 0 ? tops[start]! : 0;
  const lastEnd = tops[end - 1]! + heights[end - 1]!;
  const paddingBottom = end < n ? Math.max(0, totalHeight - lastEnd) : 0;

  return { start, end, paddingTop, paddingBottom };
}

/** Whether two virtual windows describe the exact same slice and spacers. */
export function sameVirtualWindow(a: VirtualWindow, b: VirtualWindow): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.paddingTop === b.paddingTop &&
    a.paddingBottom === b.paddingBottom
  );
}

/**
 * Target `scrollTop` for bringing an item at `[itemTop, itemTop + itemHeight]` (in list coordinates)
 * into a scroll viewport of `viewportHeight` when the list begins at `containerOffsetTop`.
 */
export function scrollTopForItem(
  containerOffsetTop: number,
  itemTop: number,
  itemHeight: number,
  currentScrollTop: number,
  viewportHeight: number,
  margin = 12,
): number {
  const absTop = containerOffsetTop + itemTop;
  const absBottom = absTop + itemHeight;
  if (absTop < currentScrollTop + margin) return Math.max(0, absTop - margin);
  if (absBottom > currentScrollTop + viewportHeight - margin) {
    return Math.max(0, absBottom - viewportHeight + margin);
  }
  return currentScrollTop;
}
