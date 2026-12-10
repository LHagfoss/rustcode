import { cx } from "./primitives";

/**
 * The shape and fills every sidebar row shares: the nav rows (New thread, Dashboard, Jobs), the
 * project headers and the thread rows, so hovering or opening any of them reads the same.
 */
export const SIDEBAR_ROW_RADIUS = "rounded-sm";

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

/** A row picked up to drag: the selected fill over a blur of the rows it passes, so they never show through. */
export const SIDEBAR_ROW_LIFTED = "shadow-1";

/**
 * How strong a row's title reads, shared by the row of a live thread and the row of the setup that
 * becomes one (`SidebarThreadRow.tsx`: `ThreadRow`, `PendingRow`), so a thread does not change
 * weight in front of the reader as it starts. A row that recedes (`state/sidebarRows.ts`
 * `rowRecedes`) is lighter until hovered; a shelf's row is quieter still.
 */
export function rowTitleTint({ recedes, dim }: { recedes: boolean; dim?: boolean }): string {
  return cx(
    "min-w-0 flex-1 truncate text-body",
    dim
      ? "text-fg-muted group-hover:text-fg"
      : recedes
        ? "text-fg/75 group-hover:text-fg"
        : "font-medium text-fg",
  );
}
