import { type ComponentType, Fragment, type ReactNode, type RefObject, useCallback, useMemo } from "react";
import type { SessionSummary } from "../acp/types";
import { type BranchRow, branchRails } from "../state/branches";
import type { HiddenCounts } from "../state/sidebarRows";
import { ChevronDown, Star } from "./icons";
import { HiddenStatusPills } from "./ProjectHeader";
import { cx } from "./primitives";
import {
  nestInset,
  ROW_PAD,
  railX,
  SIDEBAR_MARK_COLUMN,
  SIDEBAR_RAIL,
  SIDEBAR_ROW_RADIUS,
  SIDEBAR_TEXT_X,
} from "./sidebarRowStyle";

/** The most forks and side chats drawn under one thread's row. */
export const MAX_BRANCH_ROWS = 6;

/** Initial and subsequent batches of settled threads. */
export const SHELF_FIRST = 10;
export const SHELF_STEP = 25;

/**
 * A shelf's header, an icon and the label, status pills for active rows in a folded shelf, its
 * count, and a chevron that turns as the shelf opens. The rows under it come and go at once.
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
  count?: number;
  hidden?: HiddenCounts;
  open: boolean;
  onToggle: () => void;
}) {
  const activeTotal = !open && hidden ? hidden.needs + hidden.working + hidden.finished : 0;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      data-drag-part
      data-glide-row
      className={cx(
        "relative flex h-8 w-full items-center gap-2 px-2 text-left font-medium text-callout text-fg-muted hover:text-fg active:bg-fill-strong",
        SIDEBAR_ROW_RADIUS,
      )}
    >
      <span className={SIDEBAR_MARK_COLUMN}>
        <Icon size={14} />
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {!open && <HiddenStatusPills counts={hidden} />}
      {count !== undefined && (open || activeTotal < count) && (
        <span className="shrink-0 rounded-full bg-fill px-1.5 text-center text-caption text-fg-muted tabular">
          {count}
        </span>
      )}
      <ChevronDown
        size={12}
        className={cx("shrink-0 transition-transform duration-200 ease-snappy", !open && "-rotate-90")}
      />
    </button>
  );
}

/** The panel loads more near the bottom. The inline shelf expands on demand. */
export function ShelfMore({
  left,
  onMore,
  autoScrollRoot,
}: {
  left: number;
  onMore: () => void;
  autoScrollRoot?: RefObject<HTMLElement | null>;
}) {
  const observeEnd = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const observer = new IntersectionObserver(
        ([entry]) => {
          if (entry?.isIntersecting) onMore();
        },
        { root: autoScrollRoot?.current, rootMargin: "0px 0px 120px" },
      );
      observer.observe(node);
      return () => observer.disconnect();
    },
    [autoScrollRoot, onMore],
  );
  if (left <= 0) return null;
  if (autoScrollRoot) return <div ref={observeEnd} aria-hidden className="h-px" />;
  return (
    <button
      type="button"
      onClick={onMore}
      data-glide-row
      className={cx(
        "relative flex h-8 w-full items-center gap-2 px-2 text-left font-medium text-callout text-fg-muted hover:text-fg active:bg-fill-strong",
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

/** The gap between rows: each row's lines reach up across it, so a rail is one unbroken line. */
export const ROW_GAP = 2;

/** How round the hook's corner is. */
const HOOK_RADIUS = 6;
/** From a nested row's top, always one compact line, to the middle of its title. */
const TITLE_MIDDLE = ROW_PAD + 10;

/**
 * The lines beside one nested row: a hook from its parent's rail into the row, ending where the
 * row's fill starts, and the rails that go on below it.
 */
function BranchRails({
  depth,
  continues,
  middle = TITLE_MIDDLE,
  group = false,
}: {
  depth: number;
  continues: boolean[];
  middle?: number;
  group?: boolean;
}) {
  return continues.map((on, level) => {
    const left = group ? 14 : railX(level);
    if (level < depth - 1) {
      return (
        on && (
          <span
            key={level}
            aria-hidden
            className={cx(SIDEBAR_RAIL, "bottom-0 z-1")}
            style={{ left, top: -ROW_GAP }}
          />
        )
      );
    }
    return (
      <Fragment key={level}>
        <span
          aria-hidden
          className="pointer-events-none absolute z-1 border-fg/15 border-b border-l"
          style={{
            left,
            borderColor: group ? "var(--group-rail)" : undefined,
            top: group ? 0 : -ROW_GAP,
            height: (group ? 0 : ROW_GAP) + middle,
            width: (group ? 20 : nestInset(depth)) - left,
            borderBottomLeftRadius: HOOK_RADIUS,
          }}
        />
        {on && (
          <span
            aria-hidden
            className={cx(SIDEBAR_RAIL, "bottom-0 z-1")}
            style={{
              left,
              top: middle - HOOK_RADIUS + 2,
              background: group ? "var(--group-rail)" : undefined,
            }}
          />
        )}
      </Fragment>
    );
  });
}

export function GroupRow({
  children,
  compact,
  main,
  last,
}: {
  children: ReactNode;
  compact: boolean;
  main: boolean;
  last: boolean;
}) {
  return (
    <div className="relative flex flex-col pl-5" style={{ gap: ROW_GAP }}>
      <BranchRails depth={1} continues={[!last]} group middle={compact ? TITLE_MIDDLE : ROW_PAD + 31} />
      {main && (
        <span
          role="img"
          aria-label="Main thread"
          className="pointer-events-none absolute z-1"
          style={{ left: 8, top: (compact ? TITLE_MIDDLE : ROW_PAD + 31) - 6, color: "var(--group-color)" }}
        >
          <Star size={12} fill="currentColor" />
        </span>
      )}
      {children}
    </div>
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
}: {
  under: { rows: BranchRow[]; more: number };
  render: (session: SessionSummary, depth: number, parent: boolean) => ReactNode;
  onMore: () => void;
  onLess: () => void;
}) {
  const canLess = under.more === 0 && under.rows.length > MAX_BRANCH_ROWS;
  const rails = useMemo(() => branchRails(under.rows), [under.rows]);
  return (
    <>
      {under.rows.map(({ session, depth }, i) => (
        <div key={session.id} className="relative">
          <BranchRails depth={depth} continues={rails[i] ?? []} />
          {render(session, depth, (under.rows[i + 1]?.depth ?? 0) > depth)}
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
          style={{ paddingLeft: SIDEBAR_TEXT_X }}
        >
          {canLess ? "Show fewer" : `+${under.more} more`}
        </button>
      )}
    </>
  );
}
