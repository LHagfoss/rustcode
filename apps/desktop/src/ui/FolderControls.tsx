import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import type { ProjectGroup } from "../state/sidebarGroups";
import { AlarmClock, CircleCheck, CornerUpLeft, Eye, EyeOff, FolderPlus, Pin, PinOff } from "./icons";
import { cx, Tooltip } from "./primitives";
import { ThreadsHeading } from "./SidebarTitlebar";
import { TOOL_BUTTON } from "./SidebarToolbar";

export type GroupRequest = { ids: string[]; group?: ProjectGroup; onCreated?: () => void };
const useGroupEditor = create<{ request: GroupRequest | null }>(() => ({ request: null }));
export function openGroupEditor(ids: string[], group?: ProjectGroup, onCreated?: () => void) {
  useGroupEditor.setState({ request: { ids, group, onCreated } });
}

const GroupEditor = lazy(() => import("./GroupEditor"));
export function GroupDialog() {
  const request = useGroupEditor((s) => s.request);
  return (
    request && (
      <Suspense fallback={null}>
        <GroupEditor request={request} onClose={() => useGroupEditor.setState({ request: null })} />
      </Suspense>
    )
  );
}

export function FolderHeading({
  hasEmpty,
  showEmpty,
  setShowEmpty,
}: {
  hasEmpty?: boolean;
  showEmpty?: boolean;
  setShowEmpty?: (value: boolean) => void;
}) {
  const label = showEmpty ? "Hide empty folders" : "Show empty folders";
  return (
    <div
      data-drag-part
      className="flex min-h-8 items-center justify-between pl-2 font-medium text-fg-muted text-sub"
    >
      <span className="flex-1">Folders</span>
      {hasEmpty && (
        <Tooltip label={label}>
          <button
            type="button"
            aria-label={label}
            className={TOOL_BUTTON}
            onClick={() => setShowEmpty?.(!showEmpty)}
          >
            {showEmpty ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        </Tooltip>
      )}
      <Tooltip label="New folder">
        <button
          type="button"
          aria-label="New folder"
          className={TOOL_BUTTON}
          onClick={() => openGroupEditor([], undefined, () => setShowEmpty?.(true))}
        >
          <FolderPlus size={16} />
        </button>
      </Tooltip>
    </div>
  );
}

export function LooseThreads({
  group,
  children,
  mixed,
}: {
  group: ProjectGroup;
  children: React.ReactNode;
  mixed: boolean;
}) {
  const { key: id } = group;
  const active = id === "unassigned";
  return (
    <div
      data-project-id={id}
      data-drop-label="Loose"
      className="min-h-8 rounded-lg data-[drop-into]:bg-surface data-[drop-into]:ring-1 data-[drop-into]:ring-inset data-[drop-into]:ring-accent/40"
    >
      {(active || (mixed && group.items.length > 0)) && (
        <ThreadsHeading
          total={group.items.length}
          working={group.hidden?.working}
          create={active}
          mixed={mixed}
        />
      )}
      {children}
    </div>
  );
}

function canKeepLoose(home?: string) {
  return home && /^(threads|pinned):(folder-|name:|no-folder:)/.test(home);
}

export function LooseDropSpace({ home }: { home?: string }) {
  return (
    <div aria-hidden className="relative min-h-2 flex-1">
      {canKeepLoose(home) && (
        <div
          data-project-id="drop-loose-space"
          data-drop-label="Keep loose"
          className="absolute inset-0 rounded-lg data-[drop-into]:bg-surface data-[drop-into]:ring-1 data-[drop-into]:ring-inset data-[drop-into]:ring-accent/40"
        />
      )}
    </div>
  );
}

export function ThreadDropActions({
  mac,
  home,
  title,
  preview,
}: {
  mac: boolean;
  home?: string;
  title?: string | null;
  preview: React.RefObject<HTMLDivElement | null>;
}) {
  const active = home?.startsWith("threads");
  const pinned = home?.startsWith("pinned");

  const pinLabel = active ? "Pin" : pinned ? "Unpin" : "Return to active";
  const target =
    "flex min-h-9 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-sm font-medium text-caption text-fg-muted data-[drop-into]:bg-knob data-[drop-into]:text-knob-fg data-[drop-into]:shadow-knob";
  return (
    <>
      <div
        className={cx(
          "elevated absolute inset-x-3 bottom-full z-30 flex gap-1 rounded-md p-1",
          mac && "translate-y-8",
        )}
      >
        <div
          data-project-id={active ? "drop-pin" : "drop-active"}
          data-drop-label={pinLabel}
          className={target}
        >
          {active ? <Pin size={14} /> : pinned ? <PinOff size={14} /> : <CornerUpLeft size={14} />}
          {active || pinned ? pinLabel : "Activate"}
        </div>
        <div data-project-id="drop-new-folder" data-drop-label="New folder" className={target}>
          <FolderPlus size={14} />
          <span className="hidden @min-[280px]:inline whitespace-nowrap">New folder</span>
          <span className="@min-[280px]:hidden">Folder</span>
        </div>
        {home !== "settled" && home !== "snoozed" && (
          <div data-project-id="drop-snooze" className={target}>
            <AlarmClock size={14} />
            Snooze
          </div>
        )}
        {home !== "settled" && (
          <div data-project-id="drop-settled" className={target}>
            <CircleCheck size={14} />
            Settle
          </div>
        )}
      </div>
      {createPortal(
        <div
          ref={preview}
          hidden
          aria-hidden
          className="elevated pointer-events-none fixed left-0 top-0 z-50 max-w-52 rounded-md px-3 py-2 text-caption font-medium text-fg"
        >
          <div className="truncate">{title || "New thread"}</div>
        </div>,
        document.body,
      )}
    </>
  );
}

export function DropPreview() {
  return (
    <div
      hidden
      aria-hidden
      data-drop-preview
      className="pointer-events-none absolute inset-x-2 z-10 h-0.5 -translate-y-1/2 rounded-full bg-accent"
    >
      <span className="absolute -left-1 top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-accent" />
    </div>
  );
}
