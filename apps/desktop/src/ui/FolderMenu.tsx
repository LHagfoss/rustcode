import type { ContextMenu, DropdownMenu } from "radix-ui";
import { pickFolder } from "../lib/native";
import { changeFolder } from "../state/changeFolder";
import { markRestored, setFolderShelf } from "../state/folderShelves";
import type { ProjectGroup } from "../state/sidebarGroups";
import { snoozePresets } from "../state/snooze";
import { askConfirm, setPinned, snoozeThread, toast, unsettleThreads, useApp } from "../state/store";
import { readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { requestSettle } from "../state/threadStatus";
import { newGroupThread, openGroupEditor } from "./FolderControls";
import {
  Check,
  ChevronRight,
  Clock,
  CornerUpLeft,
  FolderOpen,
  ListChecks,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from "./icons";
import { menuItem, menuSurface, surfaceCollisionPadding } from "./primitives";

export default function FolderMenuItems({
  inline,
  group,
  Menu,
  onPickThreads,
}: {
  inline?: boolean;
  group: ProjectGroup;
  onPickThreads?: (ids: string[]) => void;
  Menu: typeof ContextMenu | typeof DropdownMenu;
}) {
  const { Item } = Menu;

  const noun = inline ? "group" : "folder";
  const ids = group.items.map((t) => t.id);
  const { defaultCwd: cwd, shelf, ids: members = [] } = useFolders().find((f) => f.key === group.key) ?? {};
  const sleeping = group.parked ? group.parked === "snoozed" : !!shelf?.until;
  function settle() {
    if (inline && ids.length) return requestSettle(ids);
    const park = () => setFolderShelf(group.key, { ids });
    if (ids.length) return requestSettle(ids, park);
    park();
    toast("Settled", "info", {
      detail: group.label,
      action: { label: "Undo", run: () => setFolderShelf(group.key) },
    });
  }
  function reopen() {
    if (ids.length) markRestored(ids);
    setFolderShelf(group.key);
    if (sleeping) {
      for (const id of ids) void snoozeThread(id, null);
    } else unsettleThreads(ids);
  }
  function snooze(until: number) {
    for (const id of ids) void snoozeThread(id, until);
    if (!inline || !ids.length) setFolderShelf(group.key, { ids, until });
  }
  const pinned = useApp((s) => group.items.some((t) => s.pinned.includes(t.id)));
  function setDefault(defaultCwd?: string) {
    saveFolders(
      readFolders().map((f) => (f.key === group.key ? { ...f, defaultCwd, repositoryName: undefined } : f)),
    );
  }
  return (
    <>
      {inline && (
        <Item className={menuItem} onSelect={() => newGroupThread(group.key)}>
          <Plus size={14} /> New thread in group
        </Item>
      )}
      {ids.length > 0 && onPickThreads && (
        <Item className={menuItem} onSelect={() => onPickThreads(ids)}>
          <ListChecks size={14} /> Select threads
        </Item>
      )}
      {group.parked || shelf ? (
        <Item className={menuItem} onSelect={reopen}>
          <CornerUpLeft size={14} /> {sleeping ? "Wake" : "Reopen"} {noun}
        </Item>
      ) : (
        <>
          <Item className={menuItem} onSelect={settle}>
            <Check size={14} /> Settle {noun}
            {ids.length > 0 && <span className="ml-auto text-fg-muted">{ids.length}</span>}
          </Item>
          <Menu.Sub>
            <Menu.SubTrigger className={menuItem}>
              <Clock size={14} /> Snooze {noun} <ChevronRight className="ml-auto text-fg-muted" size={12} />
            </Menu.SubTrigger>
            <Menu.Portal>
              <Menu.SubContent
                className={menuSurface}
                collisionPadding={surfaceCollisionPadding}
                sideOffset={4}
              >
                {snoozePresets(Date.now()).map((p) => (
                  <Item className={menuItem} key={p.label} onSelect={() => snooze(p.at)}>
                    {p.label}
                  </Item>
                ))}
              </Menu.SubContent>
            </Menu.Portal>
          </Menu.Sub>
        </>
      )}
      {!inline && (
        <Item
          className={menuItem}
          onSelect={async () => {
            const picked = await pickFolder(cwd ?? useApp.getState().defaultCwd);
            if (picked) setDefault(picked);
          }}
        >
          <FolderOpen size={14} />
          {cwd ? "Change default directory…" : "Set default directory…"}
        </Item>
      )}
      {!inline && cwd && (
        <Item className={menuItem} onSelect={() => setDefault()}>
          <CornerUpLeft size={14} />
          <span className="max-w-56 truncate" title={cwd}>
            Clear default directory ({cwd})
          </span>
        </Item>
      )}
      {!group.parked && !shelf && !!group.items.length && (
        <Item
          className={menuItem}
          onSelect={() =>
            setPinned(
              pinned ? (inline ? members : ids).filter((id) => useApp.getState().pinned.includes(id)) : ids,
              !pinned,
            )
          }
        >
          {pinned ? <PinOff size={14} /> : <Pin size={14} />}
          {pinned ? "Unpin" : "Pin"} {noun}
        </Item>
      )}
      <Item className={menuItem} onSelect={() => openGroupEditor([], group)}>
        <Pencil size={14} />
        {inline ? "Edit group…" : "Rename folder…"}
      </Item>
      <Item
        className={menuItem}
        onSelect={() =>
          askConfirm({
            title: inline ? `Ungroup “${group.label}”?` : `Delete folder “${group.label}”?`,
            message: `This removes the ${noun} on paired computers too. Threads and files stay where they are.`,
            action: inline ? "Ungroup threads" : "Delete folder",
            run: () => {
              changeFolder("delete", group.label);
            },
          })
        }
      >
        <Trash2 size={14} /> {inline ? "Ungroup threads" : "Delete folder"}
      </Item>
    </>
  );
}
