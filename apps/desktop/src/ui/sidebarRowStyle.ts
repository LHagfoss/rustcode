import { cx } from "./primitives";

/**
 * The shape and fills every sidebar row shares: the nav rows (New thread, Dashboard, Jobs), the
 * project headers and the thread rows, so hovering or opening any of them reads the same.
 */
export const SIDEBAR_ROW_RADIUS = "rounded-lg";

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
export const SIDEBAR_TEXT_COLUMN = "pl-9";

/** A section's heading: Pinned, Threads, Snoozed and Settled read alike. */
export const SIDEBAR_SECTION_LABEL = "font-medium text-sub text-fg-faint";

/** A row picked up to drag: the selected fill over a blur of the rows it passes, so they never show through. */
export const SIDEBAR_ROW_LIFTED = "shadow-1";

/**
 * How strong a row reads, shared by the row of a live thread and the row of the setup that becomes
 * one (`SidebarThreadRow.tsx`: `ThreadRow`, `PendingRow`). A thread being set up drew its title
 * bold and white, then the row it turned into receded, so the same thread changed weight in front
 * of the reader. Both take the title from `rowTitleTint` and the mark from `rowMarkTint`.
 *
 * One weight for every title, whatever the thread is doing: its status word says that. The open
 * row reads strong; a compact row recedes until it is hovered or opened, at the 13px of the project
 * header above it, and a detailed row keeps its weight.
 */
export function rowTitleTint(compact: boolean, lit: boolean): string {
  return compact
    ? cx("min-w-0 flex-1 truncate text-callout", lit ? "text-fg" : "text-fg-muted group-hover:text-fg")
    : "min-w-0 flex-1 truncate text-body font-medium text-fg";
}

/** The row's project mark: strong when the row wants you or is open, receding until hovered. */
export function rowMarkTint(lit: boolean): string {
  return cx(
    "transition-opacity duration-150 ease-snappy",
    lit ? "opacity-100" : "opacity-60 group-hover:opacity-100",
  );
}
