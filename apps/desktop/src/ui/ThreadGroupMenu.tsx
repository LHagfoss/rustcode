import type { ContextMenu, DropdownMenu } from "radix-ui";
import type { SessionSummary } from "../acp/types";
import { changeFolder } from "../state/changeFolder";
import { byProjectName, projectDrop, sidebarProjects } from "../state/sidebarGroups";
import { useGroupMains } from "../state/sidebarPrefs";
import { moveThread, moveThreadToMachine, useApp } from "../state/store";
import { sidebarFolders, useFolders, useInlineGroups } from "../state/threadFolders";
import { LOCAL_HOST } from "../state/threadKeys";
import { openGroupEditor } from "./FolderControls";
import { GroupIcon } from "./GroupIcon";
import { ChevronRight, Folder, FolderOpen, FolderPlus, Star } from "./icons";
import { cx, menuItem, menuSurface, surfaceCollisionPadding } from "./primitives";
import { RowMachine } from "./SidebarRowLayout";

type MenuProps = { Menu: typeof ContextMenu | typeof DropdownMenu };
export function ThreadGroupMenu({
  Menu,
  ids,
  onClear,
  onFile,
}: MenuProps & { ids: string[]; onClear?: () => void; onFile?: (key?: string) => void }) {
  const sessions = useApp((s) => s.sessions);
  const inline = useInlineGroups();
  const folders = sidebarFolders(
    useFolders(),
    sessions.filter((t) => ids.includes(t.id)),
  );
  const groups = folders.filter((f) => f.key !== "unassigned").sort((a, b) => a.label.localeCompare(b.label));
  const [mains, setMains] = useGroupMains();
  const id = ids.length === 1 ? ids[0] : undefined;
  const key = inline && id && groups.find((f) => f.ids.includes(id))?.key;
  const grouped = groups.some((f) => ids.some((id) => f.ids.includes(id)));
  const move = (label: string) => {
    changeFolder("move", label, ids, inline ? Number.MAX_SAFE_INTEGER : 1);
    onClear?.();
  };
  return (
    <>
      <Menu.Sub>
        <Menu.SubTrigger className={menuItem}>
          <Folder size={13} />
          {grouped ? "Move to" : "Add to"} {inline ? "group" : "folder"}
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
              {inline ? "New group…" : "New folder…"}
            </Menu.Item>
            {groups
              .filter((f) => ids.some((id) => !f.ids.includes(id)))
              .map((f) => (
                <Menu.Item
                  key={f.key}
                  className={menuItem}
                  onClick={(e) => onFile?.(e.detail === 0 ? f.key : undefined)}
                  onSelect={() => move(f.label)}
                >
                  {inline ? <GroupIcon id={f.key} /> : <Folder size={13} />} {f.label}{" "}
                  {f.shelf && <span className="ml-auto text-caption text-fg-muted">Reopen</span>}
                </Menu.Item>
              ))}
          </Menu.SubContent>
        </Menu.Portal>
      </Menu.Sub>
      {key && id && (
        <Menu.Item
          className={menuItem}
          onSelect={() => {
            setMains((prev) => {
              const next = { ...prev };
              if (next[key] === id) delete next[key];
              else next[key] = id;
              return next;
            });
            onClear?.();
          }}
        >
          <Star size={13} />
          {mains[key] === id ? "Clear main thread" : "Set as main thread"}
        </Menu.Item>
      )}
      {grouped && (
        <Menu.Item className={menuItem} onSelect={() => move("Unassigned")}>
          <FolderOpen size={13} />
          Remove from {inline ? "group" : "folder"}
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
