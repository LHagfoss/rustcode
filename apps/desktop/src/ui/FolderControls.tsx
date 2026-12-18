import { DropdownMenu } from "radix-ui";
import { lazy, Suspense } from "react";
import { create } from "zustand";
import type { ProjectGroup } from "../state/sidebarGroups";
import { setPinned, useApp } from "../state/store";
import { changeFolder, readFolders } from "../state/threadFolders";
import { Ellipsis, FolderPlus, Pencil, Pin, PinOff } from "./icons";
import { MenuContent, menuItem, Tooltip } from "./primitives";
import { TOOL_BUTTON } from "./SidebarToolbar";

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
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={`Group actions for ${group.label}`} className={TOOL_BUTTON}>
          <Ellipsis size={16} />
        </button>
      </DropdownMenu.Trigger>
      <MenuContent align="end">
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
            {pinned ? "Unpin group" : "Pin group"}
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Item className={menuItem} onSelect={() => openGroupEditor([], group)}>
          <Pencil size={14} />
          Rename group…
        </DropdownMenu.Item>
        <DropdownMenu.Item className={menuItem} onSelect={() => changeFolder("delete", group.label)}>
          {group.items.length ? "Ungroup threads" : "Delete folder"}
        </DropdownMenu.Item>
      </MenuContent>
    </DropdownMenu.Root>
  );
}

export function LooseThreads({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <div data-project-id={id} className="min-h-8 rounded-lg data-[drop-into]:bg-accent/10">
      {children}
    </div>
  );
}

export function ThreadDropActions({ home }: { home?: string }) {
  const active = home?.startsWith("threads");
  const target =
    "flex min-h-8 flex-1 items-center justify-center rounded-md text-center text-callout text-fg-muted data-[drop-into]:bg-accent/10 data-[drop-into]:outline-2 data-[drop-into]:outline-accent";
  return (
    <div className="elevated absolute inset-x-3 top-0 z-30 flex gap-1 p-1">
      <div data-project-id={active ? "drop-pin" : "drop-active"} className={target}>
        {active ? "Pin" : home?.startsWith("pinned") ? "Unpin" : "Return to active"}
      </div>
      {(active || home?.startsWith("pinned")) && (
        <div data-project-id="drop-new-folder" className={target}>
          New folder
        </div>
      )}
      {home !== "settled" && (
        <div data-project-id="drop-settled" className={target}>
          Settle
        </div>
      )}
    </div>
  );
}
