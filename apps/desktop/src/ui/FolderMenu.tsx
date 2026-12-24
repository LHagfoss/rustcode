import { DropdownMenu } from "radix-ui";
import { pickFolder } from "../lib/native";
import type { ProjectGroup } from "../state/sidebarGroups";
import { askConfirm, setPinned, useApp } from "../state/store";
import { changeFolder, readFolders, saveFolders, useFolders } from "../state/threadFolders";
import { openGroupEditor } from "./FolderControls";
import { CornerUpLeft, Ellipsis, FolderOpen, Pencil, Pin, PinOff, Trash2 } from "./icons";
import { ProjectIconItem } from "./ProjectIconMenu";
import { MenuContent, menuItem } from "./primitives";
import { folderIconProject } from "./projectIcons";
import { ROW_BUTTON } from "./sidebarRowStyle";

export default function FolderMenu({ group }: { group: ProjectGroup }) {
  const cwd = useFolders().find((f) => f.key === group.key)?.defaultCwd;
  const pinned = useApp((s) => group.items.some((t) => s.pinned.includes(t.id)));
  const project = folderIconProject(cwd, group.items);
  function setDefault(defaultCwd?: string) {
    saveFolders(
      readFolders().map((f) => (f.key === group.key ? { ...f, defaultCwd, repositoryName: undefined } : f)),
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
          <FolderOpen size={14} />
          {cwd ? "Change default directory…" : "Set default directory…"}
        </DropdownMenu.Item>
        {cwd && (
          <DropdownMenu.Item className={menuItem} onSelect={() => setDefault()}>
            <CornerUpLeft size={14} />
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
        <DropdownMenu.Item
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
        </DropdownMenu.Item>
      </MenuContent>
    </DropdownMenu.Root>
  );
}
