import { type ComponentType, type ReactNode, useMemo } from "react";
import type { SessionSummary } from "../acp/types";
import { type BranchRow, branchRails } from "../state/branches";
import type { HiddenKind } from "../state/sidebarRows";
import { ChevronDown } from "./icons";
import { HiddenDot } from "./ProjectHeader";
import { cx } from "./primitives";
import {
  nestInset,
  rowPad,
  SIDEBAR_MARK_COLUMN,
  SIDEBAR_NEST_STEP,
  SIDEBAR_ROW_RADIUS,
  SIDEBAR_TEXT_X,
} from "./sidebarRowStyle";

/** The most forks and side chats drawn under one thread's row. */
export const MAX_BRANCH_ROWS = 6;

/** Rows the Settled shelf lists before "Show more", and how many each press adds. */
export const SHELF_FIRST = 10;
export const SHELF_STEP = 25;

/**
 * A shelf's header, an icon and the label, a dot for what a folded shelf hides, its count, and a
 * chevron that turns as the shelf opens. The rows under it come and go at once.
 */
export function ShelfHeader({
  icon: Icon,
  label,
  count,
  hidden,
  open,
  onToggle,
}: {
  icon: ComponentType<{ size?: number }>;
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
      data-glide-row
      className={cx(
        "relative flex h-8 w-full items-center gap-2 px-2 text-left text-body text-fg-muted hover:text-fg",
        SIDEBAR_ROW_RADIUS,
      )}
    >
      <span className={SIDEBAR_MARK_COLUMN}>
        <Icon size={14} />
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <HiddenDot kind={open ? undefined : hidden} />
      <span className="shrink-0 text-fg-faint text-sub tabular">{count}</span>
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
      data-glide-row
      className={cx(
        "relative flex h-8 w-full items-center gap-2 px-2 text-left text-body text-fg-muted hover:text-fg",
        SIDEBAR_ROW_RADIUS,
      )}
    >
      <span className={SIDEBAR_MARK_COLUMN}>
        <ChevronDown size={14} />
      </span>
      Show {Math.min(SHELF_STEP, left)} more
    </button>
  );
}

/** A rail's place under the first letters of the title it hangs from, and how far its elbow reaches. */
const RAIL_X = SIDEBAR_TEXT_X + 2;
const ELBOW_WIDTH = 8;
/** The gap between rows: each row's lines reach up across it, so a rail is one unbroken line. */
export const ROW_GAP = 2;

/**
 * One nested row's tree lines: the rails of the levels that go on below it, and its own elbow into
 * the middle of its title line, from the foot of its parent's lines when that is the row above.
 */
function BranchRail({
  depth,
  continues,
  active,
  first,
  compact,
}: {
  depth: number;
  continues: boolean[];
  active: boolean;
  /** The row above is the one it hangs from. */
  first: boolean;
  compact: boolean;
}) {
  const railAt = (level: number) => RAIL_X + level * SIDEBAR_NEST_STEP;
  const pad = rowPad(compact);
  const reach = first ? pad : 0;
  return (
    <span
      aria-hidden
      className={cx(
        "pointer-events-none absolute bottom-0 left-0 z-1 w-full text-fg",
        active ? "opacity-40" : "opacity-20",
      )}
      style={{ top: -ROW_GAP }}
    >
      {continues.map(
        (on, level) =>
          on && (
            <span
              key={level}
              className="absolute inset-y-0 w-px bg-current"
              style={{ left: railAt(level) }}
            />
          ),
      )}
      <span
        className="absolute rounded-bl-sm border-current border-b border-l"
        style={{
          top: -reach,
          left: railAt(depth - 1),
          width: ELBOW_WIDTH,
          height: reach + ROW_GAP + pad + 10,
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
  compact,
}: {
  under: { rows: BranchRow[]; more: number };
  render: (session: SessionSummary, depth: number) => ReactNode;
  onMore: () => void;
  onLess: () => void;
  /** The open thread: the lines take the accent while it is the parent or one of these rows. */
  activeId?: string;
  parentId?: string;
  compact: boolean;
}) {
  const canLess = under.more === 0 && under.rows.length > MAX_BRANCH_ROWS;
  const rails = useMemo(() => branchRails(under.rows), [under.rows]);
  const active =
    activeId !== undefined &&
    (activeId === parentId || under.rows.some(({ session }) => session.id === activeId));
  return (
    <>
      {under.rows.map(({ session, depth }, i) => (
        <div key={session.id} className="relative">
          <BranchRail
            depth={depth}
            continues={rails[i] ?? []}
            active={active}
            first={depth > (under.rows[i - 1]?.depth ?? 0)}
            compact={compact}
          />
          {render(session, depth)}
        </div>
      ))}
      {(under.more > 0 || canLess) && (
        <button
          type="button"
          onClick={canLess ? onLess : onMore}
          data-glide-row
          data-glide-inset={nestInset(1)}
          className={cx(
            "relative h-6 w-full text-left text-caption text-fg-muted hover:text-fg",
            SIDEBAR_ROW_RADIUS,
          )}
          style={{ paddingLeft: SIDEBAR_TEXT_X + SIDEBAR_NEST_STEP }}
        >
          {canLess ? "Show fewer" : `+${under.more} more`}
        </button>
      )}
    </>
  );
}
