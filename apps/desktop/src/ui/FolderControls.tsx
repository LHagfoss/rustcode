import { DropdownMenu } from "radix-ui";
import { lazy, Suspense } from "react";
import { create } from "zustand";
import { pickFolder } from "../lib/native";
import type { ProjectGroup } from "../state/sidebarGroups";
import { setPinned, useApp } from "../state/store";
import { changeFolder, readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { CircleCheck, CornerUpLeft, Ellipsis, FolderOpen, FolderPlus, Pencil, Pin, PinOff } from "./icons";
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
  const cwd = useFolders().find((f) => f.key === group?.key)?.defaultCwd;
  const pinned = useApp((s) => group?.items.some((t) => s.pinned.includes(t.id)));
  if (!group)
    return (
      <Tooltip label="New group">
        <button
          type="button"
          aria-label="New group"
          className={TOOL_BUTTON}
          onClick={() => openGroupEditor([])}
        >
          <FolderPlus size={16} />
        </button>
      </Tooltip>
    );
  function setDefault(defaultCwd?: string) {
    saveFolders(readFolders().map((f) => (f.key === group?.key ? { ...f, defaultCwd } : f)));
  }
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={`Group actions for ${group.label}`} className={TOOL_BUTTON}>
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
            {pinned ? "Unpin group" : "Pin group"}
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Item className={menuItem} onSelect={() => openGroupEditor([], group)}>
          <Pencil size={14} />
          Rename group…
        </DropdownMenu.Item>
        <DropdownMenu.Item className={menuItem} onSelect={() => changeFolder("delete", group.label)}>
          {group.items.length ? "Ungroup threads" : "Delete group"}
        </DropdownMenu.Item>
      </MenuContent>
    </DropdownMenu.Root>
  );
}

export function LooseThreads({
  id,
  children,
  mixed,
}: {
  mixed?: boolean;
  id: string;
  children: React.ReactNode;
}) {
  return (
    <div
      data-project-id={id}
      className="min-h-8 rounded-lg data-[drop-into]:bg-accent/10 data-[drop-into]:outline-2 data-[drop-into]:-outline-offset-2 data-[drop-into]:outline-dashed data-[drop-into]:outline-accent"
    >
      {mixed && <div className="mt-3 mb-1 px-2 font-medium text-caption text-fg-faint">Loose threads</div>}
      {children}
    </div>
  );
}

export function ThreadDropActions({ home }: { home?: string }) {
  const active = home?.startsWith("threads");
  const pinned = home?.startsWith("pinned");
  const grouped = home && /^(threads|pinned):(folder-|name:|no-folder:)/.test(home);
  const target =
    "flex min-h-8 flex-1 items-center justify-center gap-1 rounded-md border border-transparent px-2 font-medium text-caption text-fg-muted data-[drop-into]:border-accent data-[drop-into]:bg-accent/12 data-[drop-into]:text-accent";
  return (
    <>
      <div className="elevated absolute inset-x-2 top-1 z-30 flex gap-1 rounded-xl border border-border-strong p-1 shadow-2">
        <div data-project-id={active ? "drop-pin" : "drop-active"} className={target}>
          {active ? <Pin size={14} /> : pinned ? <PinOff size={14} /> : <CornerUpLeft size={14} />}
          {active ? "Pin" : pinned ? "Unpin" : "Return to active"}
        </div>
        {(active || pinned) && (
          <div data-project-id="drop-new-folder" className={`${target} whitespace-nowrap`}>
            <FolderPlus size={14} />
            New group
          </div>
        )}
        {home !== "settled" && (
          <div data-project-id="drop-settled" className={target}>
            <CircleCheck size={14} />
            Settle
          </div>
        )}
      </div>
      {grouped && (
        <div
          data-project-id="drop-loose"
          className={`${target} elevated absolute inset-x-2 bottom-2 z-30 gap-2 rounded-xl border-border-strong p-2 shadow-2`}
        >
          <FolderOpen size={14} />
          Keep loose
        </div>
      )}
      <div
        hidden
        aria-hidden
        data-drop-preview
        className="pointer-events-none absolute z-20 -translate-y-1/2 rounded-full bg-accent px-3 py-1 text-center font-medium text-caption text-accent-fg shadow-1"
      >
        Drop here
      </div>
    </>
  );
}
