import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import type { ProjectGroup } from "../state/sidebarGroups";
import { AlarmClock, CircleCheck, CornerUpLeft, FolderPlus, Pin, PinOff } from "./icons";
import { Tooltip } from "./primitives";
import { ThreadsHeading } from "./SidebarTitlebar";
import { FilterMenu, SortMenu, TOOL_BUTTON } from "./SidebarToolbar";

export type GroupRequest = { ids: string[]; group?: ProjectGroup };
const useGroupEditor = create<{ request: GroupRequest | null }>(() => ({ request: null }));
export function openGroupEditor(ids: string[], group?: ProjectGroup) {
  useGroupEditor.setState({ request: { ids, group } });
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

const FolderMenu = lazy(() => import("./FolderMenu"));
export function FolderControls({ group }: { group?: ProjectGroup }) {
  if (!group)
    return (
      <Tooltip label="New folder">
        <button
          type="button"
          aria-label="New folder"
          className={TOOL_BUTTON}
          onClick={() => openGroupEditor([])}
        >
          <FolderPlus size={16} />
        </button>
      </Tooltip>
    );
  return (
    <Suspense fallback={null}>
      <FolderMenu group={group} />
    </Suspense>
  );
}

export function FolderHeading({ actions }: { actions: React.ReactNode }) {
  return (
    <div data-drag-part>
      <div className="flex min-h-8 items-center justify-between pl-2 font-medium text-fg-muted text-sub">
        Folders
        {actions}
      </div>
    </div>
  );
}

export function FolderActions({ toolbar, filtering }: { toolbar: boolean; filtering: boolean }) {
  return (
    <div className="flex items-center gap-1">
      <FolderControls />
      {toolbar && (
        <>
          <SortMenu />
          <FilterMenu filtering={filtering} />
        </>
      )}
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
        <div className={mixed ? "mt-2 border-border border-t pt-1" : undefined}>
          <ThreadsHeading create={active} />
        </div>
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
  home,
  title,
  preview,
}: {
  home?: string;
  title?: string | null;
  preview: React.RefObject<HTMLDivElement | null>;
}) {
  const active = home?.startsWith("threads");
  const pinned = home?.startsWith("pinned");

  const pinLabel = active ? "Pin" : pinned ? "Unpin" : "Return to active";
  const target =
    "flex min-h-9 flex-1 flex-col items-center justify-center gap-0.5 rounded-sm font-medium text-caption text-fg-muted data-[drop-into]:bg-knob data-[drop-into]:text-knob-fg data-[drop-into]:shadow-knob";
  return (
    <>
      <div className="elevated absolute inset-x-3 bottom-full z-30 flex gap-1 rounded-md p-1">
        <div
          data-project-id={active ? "drop-pin" : "drop-active"}
          data-drop-label={pinLabel}
          className={target}
        >
          {active ? <Pin size={14} /> : pinned ? <PinOff size={14} /> : <CornerUpLeft size={14} />}
          {pinLabel}
        </div>
        {(active || pinned) && (
          <div data-project-id="drop-new-folder" data-drop-label="New folder" className={target}>
            <FolderPlus size={14} />
            New folder
          </div>
        )}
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
