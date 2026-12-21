import { DropdownMenu } from "radix-ui";
import { lazy, Suspense } from "react";
import { createPortal } from "react-dom";
import { create } from "zustand";
import { pickFolder } from "../lib/native";
import type { ProjectGroup } from "../state/sidebarGroups";
import { setPinned, useApp } from "../state/store";
import { changeFolder, isProjectKey, readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { AlarmClock, CircleCheck, CornerUpLeft, Ellipsis, FolderPlus, Pencil, Pin, PinOff } from "./icons";
import { MenuContent, menuItem, Tooltip } from "./primitives";
import { ThreadsHeading } from "./SidebarTitlebar";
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
    <DropdownMenu.Root modal={false}>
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

export function FolderHeading({ manual, previous }: { manual: boolean; previous?: string }) {
  if (previous && previous !== "unassigned" && (manual || isProjectKey(previous))) return null;
  return (
    <div className={previous ? "mt-2 border-border border-t pt-1" : undefined}>
      <div className="flex min-h-8 items-center px-2 font-medium text-fg-muted text-sub">
        {manual ? "Folders" : "Projects"}
      </div>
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
    "flex min-h-9 flex-1 items-center justify-center gap-1 rounded-sm px-2 font-medium text-caption text-fg-muted data-[drop-into]:bg-knob data-[drop-into]:text-knob-fg data-[drop-into]:shadow-knob";
  return (
    <>
      <div className="elevated absolute inset-x-3 top-0 z-30 flex gap-1 rounded-md p-1">
        <div
          data-project-id={active ? "drop-pin" : "drop-active"}
          data-drop-label={pinLabel}
          className={target}
        >
          {active ? <Pin size={14} /> : pinned ? <PinOff size={14} /> : <CornerUpLeft size={14} />}
          {pinLabel}
        </div>
        {(active || pinned) && (
          <div
            data-project-id="drop-new-folder"
            data-drop-label="New group"
            className={`${target} whitespace-nowrap`}
          >
            <FolderPlus size={14} />
            New group
          </div>
        )}
      </div>
      {createPortal(
        <div
          ref={preview}
          aria-hidden
          className="elevated pointer-events-none fixed left-0 top-0 z-50 max-w-52 truncate rounded-md px-3 py-2 text-caption font-medium text-fg"
        >
          {title || "New thread"}
        </div>,
        document.body,
      )}
      <div
        hidden
        aria-hidden
        data-drop-badge
        className="pointer-events-none absolute z-40 rounded-full bg-knob px-2 py-0.5 font-semibold text-caption text-knob-fg shadow-knob"
      />
    </>
  );
}

export function DropPreview() {
  return (
    <div
      hidden
      aria-hidden
      data-drop-preview
      className="pointer-events-none absolute z-20 h-0.5 -translate-y-1/2 rounded-full bg-accent"
    >
      <span className="absolute -left-1 top-1/2 size-1.5 -translate-y-1/2 rounded-full bg-accent" />
    </div>
  );
}

export function BottomDropActions({ home }: { home?: string }) {
  const tile =
    "pointer-events-none flex h-full flex-col items-center justify-center gap-2 rounded-2xl border border-border bg-fill-subtle text-callout font-medium text-fg-muted group-data-[drop-into]:border-current group-data-[drop-into]:bg-current/10 motion-safe:transition-transform motion-safe:group-data-[drop-into]:-translate-y-1";
  return (
    <div data-bottom-actions className="relative z-30 flex h-26 shrink-0">
      {home !== "snoozed" && (
        <div data-project-id="drop-snooze" className="group flex-1 p-2 pr-1">
          <div className={`${tile} group-data-[drop-into]:text-(--rc-chart-violet)`}>
            <AlarmClock size={24} /> Snooze
          </div>
        </div>
      )}
      <div data-project-id="drop-settled" className="group flex-1 p-2 not-only:pl-1">
        <div className={`${tile} group-data-[drop-into]:text-success`}>
          <CircleCheck size={24} /> Settle
        </div>
      </div>
    </div>
  );
}
