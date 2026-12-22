import { cx } from "./primitives";

/**
 * The shape and fills every sidebar row shares: the
 * project headers and the thread rows, so hovering or opening any of them reads the same.
 */
export const SIDEBAR_ROW_RADIUS = "rounded-md";

/** The fill of the row that is open: the current view or the selected thread. */
export const SIDEBAR_ROW_CURRENT = "bg-fill-strong glass-filter";

/**
 * The one separator in the sidebar, above the list and above the shelves: inset past the 12px
 * list gutter by the 4px a row's own padding gives it, so both hairlines share their two ends.
 */
export const SIDEBAR_RULE = "rule-b [--rc-rule-inset:0.25rem]";

/**
 * The columns the nav rows, the project headers, the thread rows and the section labels share: a
 * 20px mark, an 8px gap, then the text. A row's own 8px inset puts the mark 20px from the edge.
 */
export const SIDEBAR_MARK_COLUMN = "flex size-5 shrink-0 items-center justify-center";

/** A section's heading: Pinned, Threads, Snoozed and Settled read alike. */
export const SIDEBAR_SECTION_LABEL = "font-medium text-sub text-fg-faint";

/** A row picked up to drag: opaque raised surface with elevation shadow so rows underneath stay quiet. */
export const SIDEBAR_ROW_LIFTED = "bg-surface-2 shadow-2";

/** Where a row's text starts, from its left edge: past its 8px inset and the mark column. */
export const SIDEBAR_TEXT_X = 36;

/** A nested row's 14px mark and the gap after it, so each level's mark sits under the title it hangs from. */
export const SIDEBAR_NEST_STEP = 22;

/** How far in a nested row's fill starts: 8px before its mark. */
export const nestInset = (depth: number) =>
  depth > 0 ? SIDEBAR_TEXT_X - 8 + (depth - 1) * SIDEBAR_NEST_STEP : 0;

/** Where the rail under a row at `depth` runs: through the middle of that row's mark. */
export const railX = (depth: number) => (depth > 0 ? nestInset(depth) + 15 : 18);

/** The rail that ties nested rows to the row they hang from. */
export const SIDEBAR_RAIL = "pointer-events-none absolute w-px bg-fg/15";

export const ROW_BUTTON =
  "flex size-6 items-center justify-center rounded-sm text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong data-[state=open]:bg-fill data-[state=open]:text-fg";

/** The space over and under a thread row's lines, 20px for the first. */
export const ROW_PAD = 8;

/**
 * How strong a row's title reads, the same in every list: a thread with something new, the open one
 * and a picked one stand out, and the rest are one step under their project's name.
 */
export function rowTitleTint({
  recedes,
  nested,
  compact,
}: {
  recedes: boolean;
  nested?: boolean;
  compact?: boolean;
}): string {
  return cx(
    "min-w-0 flex-1",
    nested || compact ? "truncate text-callout" : "truncate text-body leading-5",
    recedes ? "font-medium text-fg/90 group-hover:text-fg" : "font-semibold text-fg",
  );
}
