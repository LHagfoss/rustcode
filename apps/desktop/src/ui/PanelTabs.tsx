import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import type { AppState } from "../state/store";
import type { LucideIcon } from "./icons";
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
function PanelTabButton({ tab, active, onSelect }: { tab: PanelTab; active: boolean; onSelect: () => void }) {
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
          "relative inline-flex h-7 shrink-0 items-center rounded-full px-[7px] text-callout",
          active ? "font-medium text-fg" : "text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong",
        )}
      >
        <Icon size={14} className="shrink-0" />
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
  const list = useRef<HTMLDivElement>(null);
  const [mark, setMark] = useState<MarkBox | null>(null);
  const activeLabel = tabs.find((t) => t.kind === active)?.label ?? "";
  const sig = `${active}:${activeLabel}:${tabs.length}`;

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure active tab geometry on tab change
  useLayoutEffect(() => {
    const host = list.current;
    if (!host) return;
    const sync = () => {
      const tab = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!tab) return setMark(null);
      tab.scrollIntoView({ block: "nearest", inline: "nearest" });
      setMark((prev) => ({ x: tab.offsetLeft, w: tab.offsetWidth, ready: prev !== null }));
    };
    sync();
    const observer = new ResizeObserver(sync);
    for (const child of host.children) {
      if (child instanceof HTMLElement && child.getAttribute("role") === "tab") {
        observer.observe(child);
      }
    }
    return () => observer.disconnect();
  }, [sig]);

  return (
    <div
      data-tauri-drag-region
      role="tablist"
      aria-label="Side panel views"
      className="flex shrink-0 items-center gap-1 overflow-hidden border-separator border-b px-2"
      style={{ height, ...(endInset ? { paddingRight: endInset } : null) } as CSSProperties}
    >
      <div
        ref={list}
        className="relative flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {mark && (
          <span
            aria-hidden
            className={cx(
              "pointer-events-none absolute top-0 left-0 h-7 rounded-full bg-fill",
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
            onSelect={() => onSelect(tab.kind)}
          />
        ))}
      </div>
      <span className="flex-1 self-stretch" data-tauri-drag-region />
      <div className="shrink-0">{end}</div>
    </div>
  );
}
