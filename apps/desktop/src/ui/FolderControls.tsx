import { DropdownMenu } from "radix-ui";
import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import type { SessionSummary } from "../acp/types";
import type { ProjectGroup } from "../state/sidebarGroups";
import { useApp } from "../state/store";
import { inlineGroups, readFolders } from "../state/threadFolders";
import { splitThreadKey } from "../state/threadKeys";
import { startNewThreadFromContext } from "../state/threadOpen";
import { Eye, EyeOff, FolderPlus, Layers } from "./icons";
import { menuItem, menuSeparator, Tooltip } from "./primitives";
import { ThreadsHeading } from "./SidebarTitlebar";
import { TOOL_BUTTON } from "./SidebarToolbar";

export type GroupRequest = {
  destinations?: SessionSummary[][];
  ids: string[];
  group?: ProjectGroup;
  onCreated?: () => void;
};
const useGroupEditor = create<{ request: GroupRequest | null }>(() => ({ request: null }));
export function openGroupEditor(ids: string[], group?: ProjectGroup, onCreated?: () => void) {
  useGroupEditor.setState({ request: { ids, group, onCreated } });
}

export function newGroupThread(key: string) {
  const group = readFolders().find((f) => f.key === key);
  if (!group || !inlineGroups()) return startNewThreadFromContext(key);
  const members = new Set(group.ids);
  const projects = new Map<string, SessionSummary[]>();
  for (const t of useApp.getState().sessions) {
    if (!members.has(t.id) || !t.cwd || t.workspaceUnknown) continue;
    const location = JSON.stringify([splitThreadKey(t.id).host, t.worktree?.repo || t.cwd]);
    const rows = projects.get(location) ?? [];
    rows.push(t);
    projects.set(location, rows);
  }
  if (projects.size < 2) return startNewThreadFromContext(key);
  useGroupEditor.setState({
    request: { ids: [], group: { ...group, items: [] }, destinations: [...projects.values()] },
  });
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

export function ThreadHeadings({
  section,
  toolbar,
  ...props
}: React.ComponentProps<typeof FolderHeading> & {
  section: Pick<ProjectGroup, "items" | "hidden"> & { projects?: ProjectGroup[] };
  toolbar: boolean;
}) {
  const controls = <FolderHeading {...props} />;
  if (props.inline) return <ThreadsHeading controls={controls} />;
  return (
    <>
      {toolbar && controls}
      {!section.projects && <ThreadsHeading />}
    </>
  );
}

export function FolderHeading({
  inline,
  hasEmpty,
  showEmpty,
  setShowEmpty,
}: {
  inline?: boolean;
  hasEmpty?: boolean;
  showEmpty?: boolean;
  setShowEmpty?: (value: boolean) => void;
}) {
  const label = (showEmpty ? "Hide empty " : "Show empty ") + (inline ? "groups" : "folders");
  const create = inline ? "New group" : "New folder";
  if (inline)
    return (
      <>
        <DropdownMenu.Item
          className={menuItem}
          onSelect={() => openGroupEditor([], undefined, () => setShowEmpty?.(true))}
        >
          <Layers size={16} />
          {create}
        </DropdownMenu.Item>
        {hasEmpty && (
          <DropdownMenu.Item className={menuItem} onSelect={() => setShowEmpty?.(!showEmpty)}>
            {showEmpty ? <EyeOff size={16} /> : <Eye size={16} />}
            {label}
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator className={menuSeparator} />
      </>
    );
  return (
    <div
      data-drag-part=""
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
      <Tooltip label={create}>
        <button
          type="button"
          aria-label={create}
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
  inline,
  mixed,
}: {
  group: ProjectGroup;
  children: React.ReactNode;
  inline?: boolean;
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
      {!inline && (active || (mixed && group.items.length > 0)) && (
        <ThreadsHeading create={active} mixed={mixed} />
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
