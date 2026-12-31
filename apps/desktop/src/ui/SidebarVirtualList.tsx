import {
  Fragment,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { SessionSummary } from "../acp/types";
import type { BranchRow } from "../state/branches";
import type { RowVariant } from "../state/sidebarRows";
import {
  computeVirtualWindow,
  DEFAULT_VIEWPORT_HEIGHT,
  measureVirtualList,
  SIDEBAR_ROW_GAP,
  SIDEBAR_VIRTUAL_THRESHOLD,
  sameVirtualWindow,
  scrollTopForItem,
  sidebarGroupHeight,
  type VirtualWindow,
} from "../state/sidebarVirtual";
import { GroupRow, MAX_BRANCH_ROWS, ROW_GAP } from "./SidebarFolds";

export interface ListViewportHub {
  scrollEl: RefObject<HTMLElement | null>;
  subscribe: (listener: () => void) => () => void;
  registerRowScroller: (fn: (id: string) => boolean) => () => void;
  scrollToRow: (id: string) => boolean;
}

/**
 * Shared scroll and resize hub for the sidebar's `<nav>` container so scrolling only notifies
 * virtualized lists without re-rendering the entire `Sidebar`.
 */
export function useListViewportHub(scrollEl: RefObject<HTMLElement | null>): ListViewportHub {
  const listeners = useRef<Set<() => void>>(new Set());
  const scrollers = useRef<Set<(id: string) => boolean>>(new Set());

  useEffect(() => {
    const el = scrollEl.current;
    if (!el) return;
    let frame: number | undefined;
    const notify = () => {
      frame = undefined;
      for (const listener of listeners.current) listener();
    };
    const schedule = () => {
      if (frame === undefined) frame = requestAnimationFrame(notify);
    };
    el.addEventListener("scroll", schedule, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener("scroll", schedule);
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [scrollEl]);

  return useMemo<ListViewportHub>(
    () => ({
      scrollEl,
      subscribe(listener) {
        listeners.current.add(listener);
        return () => {
          listeners.current.delete(listener);
        };
      },
      registerRowScroller(fn) {
        scrollers.current.add(fn);
        return () => {
          scrollers.current.delete(fn);
        };
      },
      scrollToRow(id) {
        for (const fn of scrollers.current) {
          if (fn(id)) return true;
        }
        return false;
      },
    }),
    [scrollEl],
  );
}

function offsetTopWithin(el: HTMLElement, ancestor: HTMLElement): number {
  return el.getBoundingClientRect().top - ancestor.getBoundingClientRect().top + ancestor.scrollTop;
}

/**
 * Renders a sidebar row list, windowing to the visible slice plus overscan once the list exceeds
 * `SIDEBAR_VIRTUAL_THRESHOLD`. Keeps any actively dragged row mounted so pointer capture survives
 * edge-scrolling across a large list.
 */
export function SidebarVirtualList({
  items,
  hub,
  variant,
  compact,
  branchesOf,
  draggedId,
  grouped,
  mainId,
  renderItem: render,
}: {
  items: readonly SessionSummary[];
  hub: ListViewportHub;
  variant: RowVariant;
  compact: boolean;
  branchesOf: (id: string) => { rows: BranchRow[]; more: number } | undefined;
  draggedId: string | null;
  grouped?: boolean;
  mainId?: string;
  renderItem: (session: SessionSummary) => ReactNode;
}) {
  const renderItem = (session: SessionSummary) =>
    grouped ? (
      <GroupRow main={session.id === mainId} compact={compact} last={items.at(-1) === session}>
        {render(session)}
      </GroupRow>
    ) : (
      render(session)
    );
  const virtual = items.length > SIDEBAR_VIRTUAL_THRESHOLD;
  const containerRef = useRef<HTMLDivElement>(null);

  const metrics = useMemo(() => {
    if (!virtual) return null;
    const heights = items.map((s) => {
      const under = branchesOf(s.id);
      const branchCount = under?.rows.length ?? 0;
      const hasToggle = !!under && (under.more > 0 || (under.more === 0 && branchCount > MAX_BRANCH_ROWS));
      return sidebarGroupHeight(variant, compact, branchCount, hasToggle);
    });
    return measureVirtualList(heights, grouped ? 0 : SIDEBAR_ROW_GAP);
  }, [virtual, items, variant, compact, branchesOf, grouped]);

  const computeCurrent = useCallback((): VirtualWindow => {
    if (!metrics) return { start: 0, end: items.length, paddingTop: 0, paddingBottom: 0 };
    const scrollEl = hub.scrollEl.current;
    const containerEl = containerRef.current;
    if (!scrollEl || !containerEl) {
      return computeVirtualWindow(metrics, 0, DEFAULT_VIEWPORT_HEIGHT);
    }
    const containerTop = offsetTopWithin(containerEl, scrollEl);
    const viewTop = scrollEl.scrollTop - containerTop;
    const viewBottom = viewTop + (scrollEl.clientHeight || DEFAULT_VIEWPORT_HEIGHT);
    return computeVirtualWindow(metrics, viewTop, viewBottom);
  }, [metrics, hub, items.length]);

  const [win, setWin] = useState<VirtualWindow>(() => computeCurrent());

  const updateWindow = useCallback(() => {
    const next = computeCurrent();
    setWin((prev) => (sameVirtualWindow(prev, next) ? prev : next));
  }, [computeCurrent]);

  useLayoutEffect(() => {
    if (!virtual) return;
    updateWindow();
    return hub.subscribe(updateWindow);
  }, [virtual, hub, updateWindow]);

  useEffect(() => {
    if (!virtual || !metrics) return;
    return hub.registerRowScroller((id) => {
      const idx = items.findIndex((s) => {
        if (s.id === id) return true;
        const under = branchesOf(s.id);
        return !!under?.rows.some((r) => r.session.id === id);
      });
      if (idx < 0) return false;
      const scrollEl = hub.scrollEl.current;
      const containerEl = containerRef.current;
      if (!scrollEl || !containerEl) return false;
      const containerTop = offsetTopWithin(containerEl, scrollEl);
      const target = scrollTopForItem(
        containerTop,
        metrics.tops[idx]!,
        metrics.heights[idx]!,
        scrollEl.scrollTop,
        scrollEl.clientHeight || DEFAULT_VIEWPORT_HEIGHT,
      );
      if (target !== scrollEl.scrollTop) scrollEl.scrollTop = target;
      updateWindow();
      return true;
    });
  }, [virtual, hub, items, metrics, branchesOf, updateWindow]);

  if (!virtual || !metrics) {
    return (
      <div className="flex flex-col" style={{ gap: grouped ? 0 : ROW_GAP }}>
        {items.map((s) => (
          <Fragment key={s.id}>{renderItem(s)}</Fragment>
        ))}
      </div>
    );
  }

  const stale =
    (win.end === 0 && win.paddingTop === 0 && metrics.totalHeight > 0) ||
    win.end > items.length ||
    win.paddingTop > metrics.totalHeight;
  const activeWin = stale ? computeCurrent() : win;
  const start = Math.min(activeWin.start, items.length);
  const end = Math.min(activeWin.end, items.length);
  const dragIdx = draggedId ? items.findIndex((s) => s.id === draggedId) : -1;
  const visible = items.slice(start, end);
  const carried = dragIdx >= 0 && (dragIdx < start || dragIdx >= end) ? items[dragIdx] : undefined;
  if (carried) {
    if (dragIdx < start) visible.unshift(carried);
    else visible.push(carried);
  }

  return (
    <div
      ref={containerRef}
      className="relative flex flex-col"
      style={{
        gap: grouped ? 0 : ROW_GAP,
        paddingTop: activeWin.paddingTop,
        paddingBottom: activeWin.paddingBottom,
      }}
    >
      {visible.map((s) => (
        <div
          key={s.id}
          className={s === carried ? "pointer-events-none invisible absolute inset-x-0" : "contents"}
          style={s === carried ? { top: metrics.tops[dragIdx] } : undefined}
        >
          {renderItem(s)}
        </div>
      ))}
    </div>
  );
}
