import type { ContextMenu, DropdownMenu } from "radix-ui";
import { pickFolder } from "../lib/native";
import type { ProjectGroup } from "../state/sidebarGroups";
import { askConfirm, setPinned, useApp } from "../state/store";
import { changeFolder, readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { requestSettle } from "../state/threadStatus";
import { openGroupEditor } from "./FolderControls";
import { Check, CornerUpLeft, FolderOpen, ListChecks, Pencil, Pin, PinOff, Trash2 } from "./icons";
import { menuItem } from "./primitives";

export default function FolderMenuItems({
  group,
  Item,
  onPickThreads,
}: {
  group: ProjectGroup;
  onPickThreads?: (ids: string[]) => void;
  Item: typeof ContextMenu.Item | typeof DropdownMenu.Item;
}) {
  const ids = group.items.map((t) => t.id);
  const cwd = useFolders().find((f) => f.key === group.key)?.defaultCwd;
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
      {ids.length > 0 && (
        <Item className={menuItem} onSelect={() => requestSettle(ids)}>
          <Check size={14} /> Settle {ids.length} {ids.length === 1 ? "thread" : "threads"}
        </Item>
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
      {!!group.items.length && (
        <Item
          className={menuItem}
          onSelect={() => {
            const folder = readFolders().find((f) => f.key === group.key);
            if (folder)
              setPinned(
                pinned ? folder.ids.filter((id) => useApp.getState().pinned.includes(id)) : ids,
                !pinned,
              );
          }}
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
            message: "Threads stay available outside the folder. Files on disk are unaffected.",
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
