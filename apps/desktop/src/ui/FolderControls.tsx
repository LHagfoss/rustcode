import { DropdownMenu } from "radix-ui";
import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { pickFolder } from "../lib/native";
import type { ProjectGroup } from "../state/sidebarGroups";
import { setPinned, useApp } from "../state/store";
import { changeFolder, readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { AlarmClock, CircleCheck, CornerUpLeft, Ellipsis, FolderPlus, Pencil, Pin, PinOff } from "./icons";
import { ProjectIconItem } from "./ProjectIconMenu";
import { MenuContent, menuItem, Tooltip } from "./primitives";
import { folderIconProject } from "./projectIcons";
import { ThreadsHeading } from "./SidebarTitlebar";
import { FilterMenu, SortMenu, TOOL_BUTTON } from "./SidebarToolbar";
import { ROW_BUTTON } from "./sidebarRowStyle";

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

export function FolderControls({ group }: { group?: ProjectGroup }) {
  const cwd = useFolders().find((f) => f.key === group?.key)?.defaultCwd;
  const pinned = useApp((s) => group?.items.some((t) => s.pinned.includes(t.id)));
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
  const project = folderIconProject(cwd, group.items);
  function setDefault(defaultCwd?: string) {
    saveFolders(
      readFolders().map((f) => (f.key === group?.key ? { ...f, defaultCwd, repositoryName: undefined } : f)),
    );
  }
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={`Folder actions for ${group.label}`} className={ROW_BUTTON}>
          <Ellipsis size={16} />
        </button>
      </DropdownMenu.Trigger>
      <MenuContent align="end">
        <DropdownMenu.Item
          className={menuItem}
          onSelect={async () => {
            const picked = await pickFolder(cwd ?? useApp.getState().defaultCwd);
            if (picked) setDefault(picked);
          }}
        >
          {cwd ? "Change default directory…" : "Set default directory…"}
        </DropdownMenu.Item>
        {cwd && (
          <DropdownMenu.Item className={menuItem} onSelect={() => setDefault()}>
            <span className="max-w-56 truncate" title={cwd}>
              Clear default directory ({cwd})
            </span>
          </DropdownMenu.Item>
        )}
        {!!group.items.length && (
          <DropdownMenu.Item
            className={menuItem}
            onSelect={() => {
              const folder = readFolders().find((f) => f.key === group.key);
              if (folder)
                setPinned(
                  pinned
                    ? folder.ids.filter((id) => useApp.getState().pinned.includes(id))
                    : group.items.map((t) => t.id),
                  !pinned,
                );
            }}
          >
            {pinned ? <PinOff size={14} /> : <Pin size={14} />}
            {pinned ? "Unpin folder" : "Pin folder"}
          </DropdownMenu.Item>
        )}
        {project && <ProjectIconItem Item={DropdownMenu.Item} project={project} />}
        <DropdownMenu.Item className={menuItem} onSelect={() => openGroupEditor([], group)}>
          <Pencil size={14} />
          Rename folder…
        </DropdownMenu.Item>
        <DropdownMenu.Item className={menuItem} onSelect={() => changeFolder("delete", group.label)}>
          Delete folder
        </DropdownMenu.Item>
      </MenuContent>
    </DropdownMenu.Root>
  );
}

export function FolderHeading({ previous, actions }: { previous?: string; actions?: React.ReactNode }) {
  if (previous && previous !== "unassigned") return null;
  return (
    <div data-drag-part className={previous ? "mt-2 border-border border-t pt-1" : undefined}>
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
  const { key: id, runKey } = group;
  const active = id === "unassigned";
  return (
    <div
      data-project-id={id}
      data-drop-label="Loose"
      className="min-h-8 rounded-lg data-[drop-into]:bg-surface data-[drop-into]:ring-1 data-[drop-into]:ring-inset data-[drop-into]:ring-accent/40"
    >
      {(active || (mixed && group.items.length > 0)) && (
        <div className={mixed ? "mt-2 border-border border-t pt-1" : undefined}>
          <ThreadsHeading create={active && (!runKey || runKey === "loose-0")} />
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
