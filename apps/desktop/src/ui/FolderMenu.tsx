import type { ContextMenu, DropdownMenu } from "radix-ui";
import { pickFolder } from "../lib/native";
import { changeFolder } from "../state/changeFolder";
import type { ProjectGroup } from "../state/sidebarGroups";
import { askConfirm, setPinned, useApp } from "../state/store";
import { readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { openGroupEditor } from "./FolderControls";
import { CornerUpLeft, FolderOpen, Pencil, Pin, PinOff, Trash2 } from "./icons";
import { menuItem } from "./primitives";

export default function FolderMenuItems({
  group,
  Item,
}: {
  group: ProjectGroup;
  Item: typeof ContextMenu.Item | typeof DropdownMenu.Item;
}) {
  const cwd = useFolders().find((f) => f.key === group.key)?.defaultCwd;
  const pinned = useApp((s) => group.items.some((t) => s.pinned.includes(t.id)));
  function setDefault(defaultCwd?: string) {
    saveFolders(
      readFolders().map((f) => (f.key === group.key ? { ...f, defaultCwd, repositoryName: undefined } : f)),
    );
  }
  return (
    <>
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
                pinned
                  ? folder.ids.filter((id) => useApp.getState().pinned.includes(id))
                  : group.items.map((t) => t.id),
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
