import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { AppState } from "../state/store";
import { ChevronLeft, ChevronRight, type LucideIcon } from "./icons";
import { cx, Tooltip } from "./primitives";

/** The views the panel shows. */
export type PanelKind = NonNullable<AppState["panel"]>;

export interface PanelTab {
  kind: PanelKind;
  label: string;
  icon: LucideIcon;
}

const SLIDE_MS = 220;

interface MarkBox {
  x: number;
  w: number;
  ready: boolean;
}

/** One view's tab: its icon alone, and its name unfolding beside it while it is the one showing. */
function PanelTabButton({
  tab,
  active,
  compact,
  onSelect,
}: {
  tab: PanelTab;
  active: boolean;
  compact: boolean;
  onSelect: () => void;
}) {
  const Icon = tab.icon;
  return (
    <Tooltip label={tab.label}>
      <button
        type="button"
        role="tab"
        aria-selected={active}
        aria-label={tab.label}
        onClick={onSelect}
        className={cx(
          "relative inline-flex h-7 shrink-0 items-center rounded-full text-callout",
          compact ? "px-1" : "px-[7px]",
          active ? "font-medium text-fg" : "text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong",
        )}
      >
        <Icon size={14} className="shrink-0" />
        {!compact && (
          <span
            className="grid transition-[grid-template-columns,opacity] ease-snappy"
            style={{
              gridTemplateColumns: active ? "1fr" : "0fr",
              opacity: active ? 1 : 0,
              transitionDuration: `${SLIDE_MS}ms`,
            }}
          >
            <span className="min-w-0 overflow-hidden whitespace-nowrap">
              <span className="block pr-1 pl-1.5">{tab.label}</span>
            </span>
          </span>
        )}
      </button>
    </Tooltip>
  );
}

/**
 * The panel's tab row: a GPU-composited spring pill glides between tabs as the view changes,
 * and the picked tab's name unfolds while the previous one folds away.
 */
export function PanelTabs({
  tabs,
  active,
  onSelect,
  end,
  height,
  endInset = 0,
}: {
  tabs: PanelTab[];
  active: PanelKind;
  onSelect: (kind: PanelKind) => void;
  end: ReactNode;
  height: number;
  /** Room kept clear at the row's end: the window's own controls on Windows, standing over it. */
  endInset?: number;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [mark, setMark] = useState<MarkBox | null>(null);
  const [compact, setCompact] = useState(false);
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false });
  const activeLabel = tabs.find((t) => t.kind === active)?.label ?? "";
  const sig = `${active}:${activeLabel}:${tabs.length}:${compact}`;

  const updateScrollEdges = (host: HTMLDivElement, available?: number) => {
    const fitsWithoutChevrons = available !== undefined && host.scrollWidth <= available + 1;
    const left = !fitsWithoutChevrons && host.scrollLeft > 1;
    const right = !fitsWithoutChevrons && host.scrollLeft + host.clientWidth < host.scrollWidth - 1;
    setScrollEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure active tab geometry on tab change
  useLayoutEffect(() => {
    const host = list.current;
    const row = bar.current;
    if (!host || !row) return;
    const sync = () => {
      const style = getComputedStyle(row);
      const pad = Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight);
      const endWidth = endRef.current?.offsetWidth ?? 0;
      const available = row.clientWidth - pad - endWidth - 8;
      const needsCompact = available > 0 && available < tabs.length * 30 + 88;
      setCompact((prev) => (prev === needsCompact ? prev : needsCompact));
      const tab = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!tab) {
        setMark(null);
      } else {
        tab.scrollIntoView({ block: "nearest", inline: "nearest" });
        setMark((prev) => ({ x: tab.offsetLeft, w: tab.offsetWidth, ready: prev !== null }));
      }
      updateScrollEdges(host, available);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(row);
    observer.observe(host);
    for (const child of host.children) {
      if (child instanceof HTMLElement && child.getAttribute("role") === "tab") {
        observer.observe(child);
      }
    }
    return () => observer.disconnect();
  }, [sig, endInset]);

  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const idx = tabs.findIndex((t) => t.kind === active);
    if (idx < 0) return;
    let next = -1;
    if (event.key === "ArrowRight") next = (idx + 1) % tabs.length;
    else if (event.key === "ArrowLeft") next = (idx - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next < 0) return;
    event.preventDefault();
    onSelect(tabs[next]!.kind);
    const buttons = list.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    buttons?.[next]?.focus();
  };

  return (
    <div
      ref={bar}
      data-tauri-drag-region
      role="tablist"
      aria-label="Side panel views"
      onKeyDown={onTabKeyDown}
      className="flex shrink-0 items-center gap-1 overflow-hidden border-separator border-b px-2"
      style={{ height, ...(endInset ? { paddingRight: endInset } : null) } as CSSProperties}
    >
      {scrollEdges.left && (
        <button
          type="button"
          aria-label="Scroll tabs left"
          onClick={() => list.current?.scrollBy({ left: -96, behavior: "smooth" })}
          className="inline-flex size-6 shrink-0 rc-icon-button"
        >
          <ChevronLeft size={14} />
        </button>
      )}
      <div
        ref={list}
        onScroll={(e) => updateScrollEdges(e.currentTarget)}
        onWheel={(e) => {
          const el = e.currentTarget;
          if (e.deltaY !== 0 && el.scrollWidth > el.clientWidth) {
            e.preventDefault();
            el.scrollLeft += e.deltaY;
          }
        }}
        className="relative flex min-w-0 items-center gap-0.5 overflow-x-auto p-1 [scrollbar-width:none]"
      >
        {mark && (
          <span
            aria-hidden
            className={cx(
              "pointer-events-none absolute top-1 left-0 h-7 rounded-full bg-fill",
              mark.ready && "transition-[transform,width] duration-200 ease-snappy",
            )}
            style={{ transform: `translateX(${mark.x}px)`, width: mark.w }}
          />
        )}
        {tabs.map((tab) => (
          <PanelTabButton
            key={tab.kind}
            tab={tab}
            active={tab.kind === active}
            compact={compact}
            onSelect={() => onSelect(tab.kind)}
          />
        ))}
      </div>
      {scrollEdges.right && (
        <button
          type="button"
          aria-label="Scroll tabs right"
          onClick={() => list.current?.scrollBy({ left: 96, behavior: "smooth" })}
          className="inline-flex size-6 shrink-0 rc-icon-button"
        >
          <ChevronRight size={14} />
        </button>
      )}
      <span className="flex-1 self-stretch" data-tauri-drag-region />
      <div ref={endRef} className="shrink-0">
        {end}
      </div>
    </div>
  );
}
