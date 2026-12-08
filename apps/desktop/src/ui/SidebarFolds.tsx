import { type ReactNode, useLayoutEffect, useMemo, useRef } from "react";
import type { SessionSummary } from "../acp/types";
import { type BranchRow, branchRails } from "../state/branches";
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
/**
 * How far each level of nested rows steps in, and where its rail runs: under the middle of the
 * parent's 20px mark column, which a row's 8px inset starts. Each elbow ends just before the
 * child's mark, so the line reads as hanging from one status circle into the next.
 */
const BRANCH_INDENT = 24;
const RAIL_X = 18;
const ELBOW_END = BRANCH_INDENT + 12;
/** A row's height per density, and half a status circle with a pixel of air below it. */
const ROW_HEIGHT = { compact: 34, detailed: 54 };
const MARK_BELOW_MIDDLE = 8;
/**
 * The rail's colour, mixed solid against the sidebar rather than faded with opacity: the elbow
 * runs into the row to meet its status circle, and a see-through line showed the row's selected
 * or hovered fill through it.
 */
const RAIL_TONE = {
  active: "text-[color-mix(in_srgb,var(--color-accent)_75%,var(--color-sidebar))]",
  idle: "text-[color-mix(in_srgb,var(--color-fg)_30%,var(--color-sidebar))]",
};

/** The gap between rows: each row's lines reach up across it, so a rail is one unbroken line. */
const ROW_GAP = 2;
/** From a row's top to the middle of its first line, where its elbow meets it. */
const FIRST_LINE_MIDDLE = { compact: 17, detailed: 18 };

/**
 * One nested row's tree lines: the rails of the levels that go on below it, and its own elbow
 * into the middle of its first line, drawn over the row's fill.
 */
function BranchRail({
  depth,
  continues,
  compact,
  active,
  first,
}: {
  depth: number;
  /** Right under its parent: its line reaches up to the parent's circle, not just its row's edge. */
  first: boolean;
  continues: boolean[];
  compact: boolean;
  active: boolean;
}) {
  const middle = (compact ? FIRST_LINE_MIDDLE.compact : FIRST_LINE_MIDDLE.detailed) + ROW_GAP;
  const density = compact ? "compact" : "detailed";
  const reach = first ? ROW_HEIGHT[density] - FIRST_LINE_MIDDLE[density] - MARK_BELOW_MIDDLE : 0;
  const top = middle + reach;
  const own = depth - 1;
  return (
    <span
      aria-hidden
      className={cx(
        "pointer-events-none absolute inset-y-0 left-0 z-1",
        active ? RAIL_TONE.active : RAIL_TONE.idle,
      )}
      style={{ top: -ROW_GAP - reach, width: own * BRANCH_INDENT + ELBOW_END }}
    >
      {continues.map(
        (on, level) =>
          on && (
            <span
              key={level}
              className="absolute bottom-0 w-px bg-current"
              style={{ left: level * BRANCH_INDENT + RAIL_X, top: level < own ? reach : 0 }}
            />
          ),
      )}
      <span
        className="absolute top-0 rounded-bl-sm border-b border-l border-current"
        style={{
          left: own * BRANCH_INDENT + RAIL_X,
          width: ELBOW_END - RAIL_X,
          height: top + 1,
        }}
      />
    </span>
  );
}

export function BranchRows({
  under,
  render,
  onMore,
  onLess,
  compact = false,
  activeId,
  parentId,
}: {
  under: { rows: BranchRow[]; more: number };
  render: (session: SessionSummary) => ReactNode;
  onMore: () => void;
  onLess: () => void;
  /** The rows are one line high, so each elbow meets a shorter first line. */
  compact?: boolean;
  /** The open thread: the lines take the accent while it is the parent or one of these rows. */
  activeId?: string;
  parentId?: string;
}) {
  const canLess = under.more === 0 && under.rows.length > MAX_BRANCH_ROWS;
  const rails = useMemo(() => branchRails(under.rows), [under.rows]);
  const active =
    activeId !== undefined &&
    (activeId === parentId || under.rows.some(({ session }) => session.id === activeId));
  return (
    <>
      {under.rows.map(({ session, depth }, i) => (
        <div key={session.id} className="relative" style={{ paddingLeft: depth * BRANCH_INDENT }}>
          <BranchRail
            depth={depth}
            continues={rails[i] ?? []}
            compact={compact}
            active={active}
            first={i === 0 || (under.rows[i - 1]?.depth ?? 0) < depth}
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
