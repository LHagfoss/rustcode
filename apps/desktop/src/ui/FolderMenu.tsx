import type { ContextMenu, DropdownMenu } from "radix-ui";
import { pickFolder } from "../lib/native";
import { changeFolder } from "../state/changeFolder";
import { markRestored, setFolderShelf } from "../state/folderShelves";
import type { ProjectGroup } from "../state/sidebarGroups";
import { snoozePresets } from "../state/snooze";
import { askConfirm, setPinned, snoozeThread, toast, unsettleThreads, useApp } from "../state/store";
import { readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { requestSettle } from "../state/threadStatus";
import { openGroupEditor } from "./FolderControls";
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
  Trash2,
} from "./icons";
import { menuItem, menuSurface, surfaceCollisionPadding } from "./primitives";

export default function FolderMenuItems({
  group,
  Menu,
  onPickThreads,
}: {
  group: ProjectGroup;
  onPickThreads?: (ids: string[]) => void;
  Menu: typeof ContextMenu | typeof DropdownMenu;
}) {
  const { Item } = Menu;
  const ids = group.items.map((t) => t.id);
  const { defaultCwd: cwd, shelf } = useFolders().find((f) => f.key === group.key) ?? {};
  function settle() {
    const park = () => setFolderShelf(group.key, { ids });
    if (ids.length) return requestSettle(ids, park);
    park();
    toast(`Settled “${group.label}”`, "info", {
      action: { label: "Undo", run: () => setFolderShelf(group.key) },
    });
  }
  function reopen() {
    if (ids.length) markRestored(ids);
    setFolderShelf(group.key);
    if (shelf?.until) {
      for (const id of ids) void snoozeThread(id, null);
    } else unsettleThreads(ids);
  }
  function snooze(until: number) {
    for (const id of ids) void snoozeThread(id, until);
    setFolderShelf(group.key, { ids, until });
  }
  const pinned = useApp((s) => group.items.some((t) => s.pinned.includes(t.id)));
  function setDefault(defaultCwd?: string) {
    saveFolders(
      readFolders().map((f) => (f.key === group.key ? { ...f, defaultCwd, repositoryName: undefined } : f)),
    );
  }
  return (
    <>
      {ids.length > 0 && onPickThreads && (
        <Item className={menuItem} onSelect={() => onPickThreads(ids)}>
          <ListChecks size={14} /> Select threads
        </Item>
      )}
      {shelf ? (
        <Item className={menuItem} onSelect={reopen}>
          <CornerUpLeft size={14} /> {shelf.until ? "Wake folder" : "Reopen folder"}
        </Item>
      ) : (
        <>
          <Item className={menuItem} onSelect={settle}>
            <Check size={14} /> Settle folder
            {ids.length > 0 && <span className="ml-auto text-fg-muted">{ids.length}</span>}
          </Item>
          <Menu.Sub>
            <Menu.SubTrigger className={menuItem}>
              <Clock size={14} /> Snooze folder <ChevronRight className="ml-auto text-fg-muted" size={12} />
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
      {cwd && (
        <Item className={menuItem} onSelect={() => setDefault()}>
          <CornerUpLeft size={14} />
          <span className="max-w-56 truncate" title={cwd}>
            Clear default directory ({cwd})
          </span>
        </Item>
      )}
      {!shelf && !!group.items.length && (
        <Item
          className={menuItem}
          onSelect={() =>
            setPinned(pinned ? ids.filter((id) => useApp.getState().pinned.includes(id)) : ids, !pinned)
          }
        >
          {pinned ? <PinOff size={14} /> : <Pin size={14} />}
          {pinned ? "Unpin folder" : "Pin folder"}
        </Item>
      )}
      <Item className={menuItem} onSelect={() => openGroupEditor([], group)}>
        <Pencil size={14} />
        Rename folder…
      </Item>
      <Item
        className={menuItem}
        onSelect={() =>
          askConfirm({
            title: `Delete folder “${group.label}”?`,
            message:
              "This removes the folder on paired computers too. Threads and files stay where they are.",
            action: "Delete folder",
            run: () => {
              changeFolder("delete", group.label);
            },
          })
        }
      >
        <Trash2 size={14} /> Delete folder
      </Item>
    </>
  );
}
