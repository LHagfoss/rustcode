import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import type { ProjectGroup } from "../state/sidebarGroups";
import { Eye, EyeOff, FolderPlus } from "./icons";
import { Tooltip } from "./primitives";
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
        <ThreadsHeading group={group} create={active} mixed={mixed} />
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

export function ThreadDragPreview({
  title,
  preview,
}: {
  title?: string | null;
  preview: React.RefObject<HTMLDivElement | null>;
}) {
  return createPortal(
    <div
      ref={preview}
      hidden
      aria-hidden
      className="elevated pointer-events-none fixed left-0 top-0 z-50 max-w-52 rounded-md px-3 py-2 text-caption font-medium text-fg"
    >
      <div className="truncate">{title || "New thread"}</div>
    </div>,
    document.body,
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
