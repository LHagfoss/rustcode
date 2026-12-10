import { type ReactNode, useMemo } from "react";
import type { SessionSummary } from "../acp/types";
import { type BranchRow, branchRails } from "../state/branches";
import type { HiddenKind } from "../state/sidebarRows";
import { ChevronDown } from "./icons";
import { HiddenDot } from "./ProjectHeader";
import { cx } from "./primitives";

/** The most forks and side chats drawn under one thread's row. */
export const MAX_BRANCH_ROWS = 6;

/** Rows the Settled shelf lists before "Show more", and how many each press adds. */
export const SHELF_FIRST = 10;
export const SHELF_STEP = 25;

/**
 * A shelf's header, T3 Code's: the label, a dot for what a folded shelf hides, its count, and a
 * chevron that turns as the shelf opens. The rows under it come and go at once.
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
      className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left font-medium text-fg-muted text-sub hover:text-fg"
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <HiddenDot kind={open ? undefined : hidden} />
      <span className="shrink-0 font-normal tabular">{count}</span>
      <ChevronDown
        size={12}
        className={cx("shrink-0 transition-transform duration-150", !open && "-rotate-90")}
      />
    </button>
  );
}

/** The foot of an open Settled shelf that holds more: T3 Code's "Show N more" row. */
export function ShelfMore({ left, onMore }: { left: number; onMore: () => void }) {
  if (left <= 0) return null;
  return (
    <button
      type="button"
      onClick={onMore}
      className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-body text-fg-muted hover:bg-fill-subtle hover:text-fg"
    >
      <span className="flex size-5 shrink-0 items-center justify-center">
        <ChevronDown size={16} />
      </span>
      Show {Math.min(SHELF_STEP, left)} more
    </button>
  );
}

/** How far each level of nested rows steps in, and where its rail runs: T3 Code's outline rows. */
const BRANCH_INDENT = 20;
const RAIL_X = 12;
const ELBOW_WIDTH = 8;
/** From a row's top to the middle of its title line, where its elbow meets it. */
const TITLE_MIDDLE = 18;
/** The gap between rows: each row's lines reach up across it, so a rail is one unbroken line. */
const ROW_GAP = 1;

/**
 * One nested row's tree lines: the rails of the levels that go on below it, and its own elbow into
 * the middle of its title line. One opacity group, so the two never add up where they meet.
 */
function BranchRail({ depth, continues, active }: { depth: number; continues: boolean[]; active: boolean }) {
  const own = depth - 1;
  return (
    <span
      aria-hidden
      className={cx(
        "pointer-events-none absolute bottom-0 left-0 z-1 text-fg",
        active ? "opacity-40" : "opacity-20",
      )}
      style={{ top: -ROW_GAP, width: own * BRANCH_INDENT + RAIL_X + ELBOW_WIDTH }}
    >
      {continues.map(
        (on, level) =>
          on && (
            <span
              key={level}
              className="absolute inset-y-0 w-px bg-current"
              style={{ left: level * BRANCH_INDENT + RAIL_X }}
            />
          ),
      )}
      <span
        className="absolute top-0 rounded-bl-sm border-current border-b border-l"
        style={{
          left: own * BRANCH_INDENT + RAIL_X,
          width: ELBOW_WIDTH,
          height: TITLE_MIDDLE + ROW_GAP,
        }}
      />
    </span>
  );
}

/**
 * The forks, side chats and delegates under a row, each indented by how deep it is, then "+N more"
 * to list the rest and "Show fewer" to fold them back to the newest few.
 */
export function BranchRows({
  under,
  render,
  onMore,
  onLess,
  activeId,
  parentId,
}: {
  under: { rows: BranchRow[]; more: number };
  render: (session: SessionSummary) => ReactNode;
  onMore: () => void;
  onLess: () => void;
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
          <BranchRail depth={depth} continues={rails[i] ?? []} active={active} />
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
