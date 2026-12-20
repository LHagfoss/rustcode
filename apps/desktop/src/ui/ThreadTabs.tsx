import "./ThreadTabs.css";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { peekThread, selectThread, useApp } from "../state/store";
import { canNavigateThreadHistory, navigateThreadHistory } from "../state/threadHistory";

import {
  closeTab,
  dismissLauncher,
  launchTab,
  moveTab,
  restoreTab,
  splitPane,
  useTabs,
} from "../state/threadTabs";
import { ChevronLeft, ChevronRight, PanelRight, Plus, RotateCw, X } from "./icons";
import { Columns3 } from "./iconsExtra";
import { cx, Tooltip } from "./primitives";

function TabAction({
  label,
  children,
  onClick,
  disabled = false,
}: {
  label: string;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <Tooltip label={label}>
      <button
        type="button"
        className="rc-icon-button flex size-6 shrink-0 disabled:opacity-30"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </button>
    </Tooltip>
  );
}

function OtherThread({ id }: { id: string }) {
  const title = useApp(
    (s) => s.sessions.find((row) => row.id === id)?.title || s.threads[id]?.title || "New thread",
  );
  return (
    <Tooltip label={title}>
      <button
        type="button"
        className="min-w-0 flex-1 truncate px-2 text-left text-callout text-fg-muted hover:text-fg"
        onClick={() => {
          dismissLauncher();
          selectThread(id);
        }}
      >
        {title}
      </button>
    </Tooltip>
  );
}

export function ThreadTabs({ children }: { children: ReactNode }) {
  const selected = useApp((s) => s.selectedId);
  const { open, closed, launcher } = useTabs();
  const active = useRef<HTMLDivElement>(null);
  const drag = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (
      launcher ||
      ((!selected || open.includes(selected)) && active.current?.dataset.thread === (selected ?? ""))
    )
      active.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected, open, launcher]);
  const restore = closed[0];
  const hidden = useApp((s) => s.sidebarHidden);
  const slot = !hidden && typeof document !== "undefined" && document.getElementById("thread-history");
  const history = (
    <div className="rc-tab-history flex">
      <TabAction
        label="Back to previous thread"
        disabled={!canNavigateThreadHistory(-1)}
        onClick={() => navigateThreadHistory(-1)}
      >
        <ChevronLeft size={14} />
      </TabAction>
      <TabAction
        label="Forward to next thread"
        disabled={!canNavigateThreadHistory(1)}
        onClick={() => navigateThreadHistory(1)}
      >
        <ChevronRight size={14} />
      </TabAction>
    </div>
  );
  return (
    <div className="rc-thread-tabs flex min-w-0 items-center gap-1">
      {slot ? createPortal(history, slot) : history}
      <nav
        aria-label="Thread tabs"
        onWheel={(e) => {
          if (!e.ctrlKey && !e.metaKey && !e.deltaX && e.deltaY) e.currentTarget.scrollLeft += e.deltaY;
        }}
        className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]"
      >
        {(selected ? open : [...open, null]).map((id) => (
          <div
            key={id ?? "draft"}
            ref={!launcher && selected === id ? active : null}
            data-thread={id ?? ""}
            aria-current={!launcher && selected === id ? "page" : undefined}
            className={cx(
              "flex shrink-0 items-center rounded-t-sm px-1",
              !launcher && selected === id ? "bg-main" : "hover:bg-fill-subtle",
            )}
            draggable={!!id}
            onKeyDown={(event) => {
              if (
                !id ||
                !event.altKey ||
                !event.shiftKey ||
                !["ArrowLeft", "ArrowRight"].includes(event.key) ||
                event.target instanceof HTMLInputElement
              )
                return;
              event.preventDefault();
              const target = open[open.indexOf(id) + (event.key === "ArrowLeft" ? -1 : 1)];
              if (target) moveTab(id, target);
            }}
            onDragStart={(e) => {
              drag.current = id;
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("application/x-rustcode-tab", "move");
            }}
            onDragEnd={() => {
              drag.current = null;
            }}
            onDragOver={(e) => {
              if (id && drag.current) e.preventDefault();
            }}
            onDrop={(e) => {
              if (id && drag.current) {
                e.preventDefault();
                moveTab(drag.current, id);
                drag.current = null;
              }
            }}
            onAuxClick={(e) => {
              if (e.button === 1 && id) {
                e.preventDefault();
                closeTab(id);
              }
            }}
          >
            {id === selected && !launcher ? (
              children
            ) : id ? (
              <OtherThread id={id} />
            ) : (
              <button type="button" className="px-2 text-callout" onClick={dismissLauncher}>
                New thread
              </button>
            )}
            {id && id !== selected && selected && (
              <TabAction label="Open thread beside current thread" onClick={() => peekThread(id)}>
                <PanelRight size={13} />
              </TabAction>
            )}
            {id && (
              <TabAction label="Close thread tab" onClick={() => closeTab(id)}>
                <X size={12} />
              </TabAction>
            )}
          </div>
        ))}
        {launcher && (
          <div
            ref={active}
            aria-current="page"
            className="flex shrink-0 items-center gap-2 rounded-t-sm bg-main px-2 text-callout"
          >
            New tab
            <TabAction label="Close new tab" onClick={dismissLauncher}>
              <X size={12} />
            </TabAction>
          </div>
        )}
      </nav>
      <TabAction label="New thread tab" onClick={launchTab}>
        <Plus size={16} />
      </TabAction>
      <TabAction label="Split pane" onClick={splitPane}>
        <Columns3 size={14} />
      </TabAction>
      {restore && (
        <TabAction label="Reopen closed tab" onClick={restoreTab}>
          <RotateCw className="-scale-x-100" size={14} />
        </TabAction>
      )}
    </div>
  );
}
