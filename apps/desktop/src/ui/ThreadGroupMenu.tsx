import type { ContextMenu, DropdownMenu } from "radix-ui";
import type { SessionSummary } from "../acp/types";
import { byProjectName, projectDrop, sidebarProjects } from "../state/sidebarGroups";
import { PREF, usePref } from "../state/sidebarPrefs";
import { moveThread, moveThreadToMachine, useApp } from "../state/store";
import { changeFolder, showUnderProject, useFolders } from "../state/threadFolders";
import { LOCAL_HOST } from "../state/threadKeys";
import { openGroupEditor } from "./FolderControls";
import { ChevronRight, Folder, FolderOpen, FolderPlus } from "./icons";
import { cx, menuItem, menuSurface, surfaceCollisionPadding } from "./primitives";
import { RowMachine } from "./SidebarRowLayout";

type MenuProps = { Menu: typeof ContextMenu | typeof DropdownMenu };
export function ThreadGroupMenu({ Menu, ids, onClear }: MenuProps & { ids: string[]; onClear?: () => void }) {
  const folders = useFolders();
  const [mixed] = usePref(PREF.groupByProject, false);
  const groups = folders.filter((f) => f.key !== "unassigned").sort((a, b) => a.label.localeCompare(b.label));
  const loose = folders.find((f) => f.key === "unassigned")?.looseIds ?? [];
  const grouped = groups.some((f) => ids.some((id) => f.ids.includes(id)));
  const move = (label: string) => {
    changeFolder("move", label, ids);
    onClear?.();
  };
  return (
    <>
      <Menu.Sub>
        <Menu.SubTrigger className={menuItem}>
          <Folder size={13} />
          Add to group
          <ChevronRight size={12} className="ml-auto text-fg-muted" />
        </Menu.SubTrigger>
        <Menu.Portal>
          <Menu.SubContent
            sideOffset={4}
            collisionPadding={surfaceCollisionPadding}
            className={cx(menuSurface, "min-w-[220px]")}
          >
            <Menu.Item
              className={menuItem}
              onSelect={() => {
                openGroupEditor(ids);
                onClear?.();
              }}
            >
              <FolderPlus size={13} />
              New group…
            </Menu.Item>
            {groups
              .filter((f) => ids.some((id) => !f.ids.includes(id)))
              .map((f) => (
                <Menu.Item key={f.key} className={menuItem} onSelect={() => move(f.label)}>
                  {f.label}
                </Menu.Item>
              ))}
          </Menu.SubContent>
        </Menu.Portal>
      </Menu.Sub>
      {mixed && (grouped || ids.some((id) => loose.includes(id))) && (
        <Menu.Item
          className={menuItem}
          onSelect={() => {
            showUnderProject(ids);
            onClear?.();
          }}
        >
          Show under project
        </Menu.Item>
      )}
      {(grouped || (mixed && ids.some((id) => !loose.includes(id)))) && (
        <Menu.Item className={menuItem} onSelect={() => move("Unassigned")}>
          <FolderOpen size={13} />
          {mixed ? "Keep loose" : "Remove from group"}
        </Menu.Item>
      )}
    </>
  );
}

export function ProjectMoveMenu({ Menu, session }: MenuProps & { session: SessionSummary }) {
  const sessions = useApp((s) => s.sessions);
  return (
    <Menu.Sub>
      <Menu.SubTrigger className={menuItem}>
        <FolderOpen size={13} />
        Move to project
        <ChevronRight size={12} className="ml-auto text-fg-muted" />
      </Menu.SubTrigger>
      <Menu.Portal>
        <Menu.SubContent
          sideOffset={4}
          collisionPadding={surfaceCollisionPadding}
          className={cx(menuSurface, "min-w-[220px]")}
        >
          <ProjectChoices Menu={Menu} session={session} sessions={sessions} />
        </Menu.SubContent>
      </Menu.Portal>
    </Menu.Sub>
  );
}
function ProjectChoices({
  Menu,
  session,
  sessions,
}: MenuProps & { session: SessionSummary; sessions: SessionSummary[] }) {
  const choices = byProjectName(sidebarProjects(sessions)).flatMap((group) => {
    const move = projectDrop(group, session, sessions);
    if (move.kind === "none") return [];
    return (
      <Menu.Item
        key={group.key}
        className={menuItem}
        onSelect={() => {
          if (move.kind === "move") void moveThread(session.id, move.path);
          else void moveThreadToMachine(session.id, move.host, { cwd: move.path });
        }}
      >
        {group.label}
        {move.kind === "moveMachine" && (
          <RowMachine hostId={move.host === LOCAL_HOST ? undefined : move.host} />
        )}
      </Menu.Item>
    );
  });
  return choices.length ? (
    choices
  ) : (
    <Menu.Item disabled className={menuItem}>
      No other projects
    </Menu.Item>
  );
}
