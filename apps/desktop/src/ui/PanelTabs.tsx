import { DropdownMenu } from "radix-ui";
import { type ReactNode, useRef, useState } from "react";
import { setPanel, showPanel, type useApp } from "../state/store";
import { useTabs } from "../state/threadTabs";
import { type LucideIcon, Plus, X } from "./icons";
import { ArrowDown } from "./iconsExtra";
import { closeSurface, moveSurface, openSurface, type Pane } from "./paneLayout";
import { cx, MenuContent, menuItem, Tooltip } from "./primitives";

export type PanelKind = NonNullable<ReturnType<typeof useApp.getState>["panel"]>;
export interface PanelTab {
  kind: PanelKind;
  label: string;
  icon: LucideIcon;
}

export function PanelTabs({
  tabs,
  active,
  height,
  endInset,
  end,
  children,
}: {
  tabs: PanelTab[];
  active: PanelKind;
  height: number;
  endInset: number;
  end: (kind: PanelKind, index: number) => ReactNode;
  children: (kind: PanelKind) => ReactNode;
}) {
  const split = useTabs((s) => s.split);
  const [seen, setSeen] = useState(split);
  const [panes, setPanes] = useState<Pane[]>(() => openSurface([], active));
  const [ratio, setRatio] = useState(50);
  const drag = useRef<PanelKind | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const available = panes.flatMap((p) => p.tabs);
  const spare = tabs.find((t) => !available.includes(t.kind));
  const current = panes.find((p) => p.tabs.includes(active));
  if (current?.active !== active) setPanes(openSurface(panes, active));
  else if (seen !== split) {
    setSeen(split);
    if (spare && panes.length === 1) setPanes(openSurface(panes, spare.kind, 1));
  }
  function select(kind: PanelKind, index: number) {
    setPanes(openSurface(panes, kind, index));
    showPanel(kind);
  }
  function close(kind: PanelKind, index: number) {
    const next = closeSurface(panes, kind);
    if (!next.length) {
      setPanel(null);
      return;
    }
    setPanes(next);
    if (active === kind) showPanel((next[index] ?? next[0]!).active);
  }
  const resize = (value: number) => setRatio(Math.min(75, Math.max(25, value)));
  return (
    <div ref={host} className="rc-tools flex min-h-0 flex-1 flex-col">
      {panes.map((pane, index) => (
        <section
          key={index === 0 ? "top" : "bottom"}
          aria-label={index ? "Lower pane" : "Tool pane"}
          className="flex min-h-0 flex-col"
          style={{ flex: index ? 100 - ratio : ratio }}
        >
          {index === 1 && (
            <div
              role="separator"
              aria-label="Resize panes"
              aria-orientation="horizontal"
              aria-valuenow={Math.round(ratio)}
              aria-valuemin={25}
              aria-valuemax={75}
              tabIndex={0}
              className="h-2 shrink-0 cursor-row-resize touch-none hover:bg-fill-strong"
              onDoubleClick={() => resize(50)}
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={(e) => {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                const box = host.current!.getBoundingClientRect();
                resize(((e.clientY - box.top) / box.height) * 100);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                  e.preventDefault();
                  resize(ratio + (e.key === "ArrowUp" ? -5 : 5));
                }
              }}
            />
          )}
          <div
            data-tauri-drag-region
            className="flex shrink-0 items-center gap-1"
            style={{ height, paddingRight: index ? 0 : endInset }}
          >
            <div
              role="tablist"
              aria-label="Side panel views"
              className="flex h-full min-w-0 items-stretch gap-1 overflow-x-auto [scrollbar-width:none]"
            >
              {pane.tabs.map((kind) => {
                const tab = tabs.find((t) => t.kind === kind);
                if (!tab) return null;
                const Icon = tab.icon;
                return (
                  <div
                    key={kind}
                    draggable
                    onDragStart={(e) => {
                      drag.current = kind;
                      e.dataTransfer.setData("application/x-rustcode-surface", kind);
                    }}
                    onDragEnd={() => {
                      drag.current = null;
                    }}
                    onDragOver={(e) => {
                      if (drag.current) e.preventDefault();
                    }}
                    onDrop={(e) => {
                      const moved = drag.current;
                      if (!moved) return;
                      e.preventDefault();
                      drag.current = null;
                      setPanes(moveSurface(panes, moved, kind));
                      showPanel(moved);
                    }}
                    className={cx(
                      "rc-tool-tab group flex shrink-0 items-center rounded-t-sm pl-2",
                      pane.active === kind ? "bg-main text-fg" : "text-fg-muted hover:bg-fill",
                    )}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={pane.active === kind}
                      aria-label={tab.label}
                      onClick={() => select(kind, index)}
                      onAuxClick={(e) => {
                        if (e.button === 1) close(kind, index);
                      }}
                      className="flex h-full items-center gap-1.5 text-callout"
                    >
                      <Icon size={14} />
                      {tab.label}
                    </button>
                    <button
                      type="button"
                      aria-label={`Close ${tab.label} tab`}
                      className="rc-icon-button flex size-6"
                      onClick={() => close(kind, index)}
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
            <DropdownMenu.Root modal={false}>
              <Tooltip label="Add tab">
                <DropdownMenu.Trigger
                  aria-label="Add tool tab"
                  className="rc-icon-button flex size-6 shrink-0"
                >
                  <Plus size={16} />
                </DropdownMenu.Trigger>
              </Tooltip>
              <MenuContent align="start" className="min-w-[180px]">
                {tabs.map(({ kind, label, icon: Icon }) => (
                  <DropdownMenu.Item key={kind} className={menuItem} onSelect={() => select(kind, index)}>
                    <Icon size={14} />
                    {label}
                  </DropdownMenu.Item>
                ))}
              </MenuContent>
            </DropdownMenu.Root>
            <span data-tauri-drag-region className="flex-1 self-stretch" />
            {panes.length === 1 && spare && (
              <Tooltip label={`Split down with ${spare.label}`}>
                <button
                  type="button"
                  aria-label="Split pane down"
                  className="rc-icon-button flex size-6 shrink-0"
                  onClick={() => select(spare.kind, 1)}
                >
                  <ArrowDown size={14} />
                </button>
              </Tooltip>
            )}
            {end(pane.active, index)}
          </div>
          <div className="rc-tool-surface flex min-h-0 flex-1 flex-col overflow-hidden bg-main">
            {children(pane.active)}
          </div>
        </section>
      ))}
    </div>
  );
}
