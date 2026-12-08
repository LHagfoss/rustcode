import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { SessionSummary } from "../acp/types";
import type { BranchRow } from "../state/branches";
import type { HiddenKind } from "../state/sidebarRows";
import { ChevronDown, ChevronRight, ChevronUp } from "./icons";
import { HiddenDot } from "./ProjectHeader";
import { cx } from "./primitives";
import { RollingNumber } from "./RollingNumber";
import { SIDEBAR_MARK_COLUMN, SIDEBAR_SECTION_LABEL } from "./sidebarRowStyle";

/** The most forks and side chats drawn under one thread's row. */
export const MAX_BRANCH_ROWS = 6;

/** Rows a shelf lists before "Show more", and how many each press adds. */
export const SHELF_FIRST = 5;
export const SHELF_STEP = 25;

/**
 * An open shelf's header stays in view while its rows scroll under it, where the sidebar's fill
 * hides them. Over a window material the fill is see-through and the rows would read through the
 * header, so there it scrolls with its shelf (`--rc-shelf-position`, index.css).
 */
const SHELF_STUCK_TOP = "[position:var(--rc-shelf-position,sticky)] top-0 z-10 bg-shelf-stuck";

const REVEAL_MS = 220;
const REVEAL_STAGGER_MS = 18;
const REVEAL_STAGGER_ROWS = 12;

/**
 * A shelf's header: the label, a dot for what a folded shelf hides, its count, and one chevron
 * that turns as the shelf opens. An open shelf's header sticks to the top of the list while its
 * rows scroll under it, so folding it again is one press wherever the list is scrolled.
 */
export function ShelfHeader({
  label,
  count,
  hidden,
  open,
  onToggle,
}: {
  label: string;
  count: number;
  hidden?: HiddenKind;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className={cx(
        "group/h flex h-[34px] w-full items-center gap-2 px-2 rounded-lg text-left hover:bg-fill-subtle hover:text-fg",
        open && SHELF_STUCK_TOP,
        SIDEBAR_SECTION_LABEL,
      )}
    >
      <span className={cx(SIDEBAR_MARK_COLUMN, "text-fg-faint")}>
        <ChevronRight
          size={12}
          strokeWidth={2.5}
          className={cx("transition-transform duration-200 ease-snappy", open && "rotate-90")}
        />
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <HiddenDot kind={open ? undefined : hidden} />
      <RollingNumber value={count} className="shrink-0 font-normal text-fg-faint" />
    </button>
  );
}

function sectionRows(anchor: HTMLElement | null) {
  return [...(anchor?.closest("section")?.querySelectorAll<HTMLElement>("[data-row-id]") ?? [])];
}

/**
 * Fades in the rows a "Show more" press adds to the section around `anchor`, one after another
 * from the top, so the eye lands where the list grew instead of on a jump. `mark` records the
 * rows on screen just before the press.
 */
function useRevealNewRows(anchor: React.RefObject<HTMLElement | null>, shown: number) {
  const before = useRef<Set<string> | null>(null);
  useLayoutEffect(() => {
    const seen = before.current;
    before.current = null;
    if (!seen || !shown) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let index = 0;
    for (const row of sectionRows(anchor.current)) {
      if (seen.has(row.dataset.rowId ?? "")) continue;
      row.animate(
        [
          { opacity: 0, transform: still ? "none" : "translateY(-4px)" },
          { opacity: 1, transform: "none" },
        ],
        {
          duration: REVEAL_MS,
          delay: Math.min(index, REVEAL_STAGGER_ROWS) * REVEAL_STAGGER_MS,
          easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
          fill: "backwards",
        },
      );
      index += 1;
    }
  }, [anchor, shown]);
  return () => {
    before.current = new Set(sectionRows(anchor.current).map((row) => row.dataset.rowId ?? ""));
  };
}

const footButton =
  "flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-sub text-fg-muted hover:bg-fill-subtle hover:text-fg";

/**
 * The foot of a long shelf, after its last row: "Show N more" while rows are left, and "Show
 * less" once it lists more than its first few, which folds it back and keeps its header on
 * screen. It is part of the list, never over it: a bar pinned above the rows let them read
 * through it wherever the sidebar is see-through. The two share the row in equal halves, as
 * "Show more" and "Show less": the count of what is left needs the whole row.
 */
export function ShelfMore({
  total,
  shown,
  expanded,
  onMore,
  onLess,
}: {
  total: number;
  shown: number;
  expanded: boolean;
  onMore: () => void;
  onLess: () => void;
}) {
  const foot = useRef<HTMLDivElement>(null);
  const mark = useRevealNewRows(foot, shown);
  const left = total - shown;
  const canMore = left > 0;
  const canLess = expanded;
  if (!canMore && !canLess) return null;
  const both = canMore && canLess;
  const step = Math.min(SHELF_STEP, left);
  return (
    <div ref={foot} className="mt-1 grid grid-cols-2 gap-1">
      {canMore && (
        <button
          type="button"
          onClick={() => {
            mark();
            onMore();
          }}
          aria-label={`Show ${step} more, ${left} left`}
          className={cx(footButton, !both && "col-span-2")}
        >
          <span className="flex size-5 shrink-0 items-center justify-center">
            <ChevronDown size={12} strokeWidth={2.5} />
          </span>
          <span className="truncate">{both ? "Show more" : `Show ${step} more`}</span>
          {!both && <span className="shrink-0 text-fg-faint tabular">· {left} left</span>}
        </button>
      )}
      {canLess && (
        <button
          type="button"
          onClick={() => {
            onLess();
            requestAnimationFrame(() =>
              foot.current?.closest("section")?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
            );
          }}
          className={cx(footButton, !both && "col-span-2")}
        >
          <span className="flex size-5 shrink-0 items-center justify-center">
            <ChevronUp size={12} strokeWidth={2.5} />
          </span>
          <span className="truncate">Show less</span>
        </button>
      )}
    </div>
  );
}

/**
 * The forks and side chats under a row, each indented by how deep it is, then "+N more" to list
 * the rest and "Show fewer" to fold them back to the newest few.
 */
export function BranchRows({
  under,
  render,
  onMore,
  onLess,
}: {
  under: { rows: BranchRow[]; more: number };
  render: (session: SessionSummary) => ReactNode;
  onMore: () => void;
  onLess: () => void;
}) {
  const canLess = under.more === 0 && under.rows.length > MAX_BRANCH_ROWS;
  return (
    <>
      {under.rows.map(({ session, depth }) => (
        <div key={session.id} className="relative" style={{ paddingLeft: depth * 16 }}>
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-1 w-px bg-border"
            style={{ left: (depth - 1) * 16 + 6 }}
          />
          {render(session)}
        </div>
      ))}
      {(under.more > 0 || canLess) && (
        <button
          type="button"
          onClick={canLess ? onLess : onMore}
          className="ml-4 rounded-md px-2 py-1 text-left text-caption text-fg-muted hover:bg-fill-subtle hover:text-fg"
        >
          {canLess ? "Show fewer" : `+${under.more} more`}
        </button>
      )}
    </>
  );
}
