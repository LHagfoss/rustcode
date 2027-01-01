import type { ContextMenu, DropdownMenu } from "radix-ui";
import { useMemo } from "react";
import type { SessionSummary } from "../acp/types";
import { openTerminalAt, openThreadLog, revealPath } from "../lib/native";
import { appPlatform, fileManagerName, trashName } from "../lib/platform";
import { hasShell } from "../lib/shell";
import { autoCompactOffFor, setAutoCompactForThread } from "../state/autoCompactRun";
import { copyThreadLink } from "../state/deepLinks";
import { delegateOriginOf } from "../state/delegateOrigin";
import {
  machineGlyph,
  machineName,
  machineTint,
  platformIcon,
  selfName,
  useLocalIdentity,
  useMachines,
} from "../state/machines";
import { registeredProjects } from "../state/projectBook";
import { withRunningTurnNote } from "../state/runningTurnNote";
import { snoozePresets, wakeLabel } from "../state/snooze";
import {
  askConfirm,
  askCustomSnooze,
  errorText,
  featureMissing,
  markUnread,
  moveMachineBlockedReason,
  planMachineMoveDestination,
  removeWorktree,
  repairThread,
  selectThread,
  setPinned,
  setThreadStatus,
  setView,
  snoozeThread,
  statusOf,
  toast,
  trashThread,
  unsettleThreads,
  useApp,
  useMovingMachine,
  worktreeOf,
} from "../state/store";
import { isRunning } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { requestSettle } from "../state/threadStatus";
import { canTakeOver, moveOrTakeOver } from "../state/threadTakeover";
import {
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleDot,
  Clock,
  Copy,
  CornerUpLeft,
  Ellipsis,
  Eye,
  FileDiff,
  FileText,
  FolderOpen,
  FolderX,
  GitBranch,
  Laptop,
  Pencil,
  Pin,
  PinOff,
  Sparkles,
  SquareTerminal,
  Trash2,
  Wrench,
} from "./icons";
import { DeviceGlyphIcon } from "./MachineGlyph";
import { ProjectIconItem } from "./ProjectIconMenu";
import {
  cx,
  MenuQuickActions,
  menuItem,
  menuItemDanger,
  menuLabel,
  menuSeparator,
  menuSurface,
  surfaceCollisionPadding,
} from "./primitives";
import { ShowOnMenu } from "./ShowOnMenu";
import { ProjectMoveMenu, ThreadGroupMenu } from "./ThreadGroupMenu";
import { ThreadQuickActions } from "./ThreadQuickActions";

/** The thread's menu: the sidebar row's and the chat header title's (ui/SidebarThreadRow.tsx, ui/ThreadTitle.tsx). */
export function ThreadMenuItems({
  session,
  Menu,
  Item,
  Separator,
  onRename,
  bulk,
  onClear,
  onFile,
}: {
  session: SessionSummary;
  Menu: typeof DropdownMenu | typeof ContextMenu;
  Item: typeof DropdownMenu.Item | typeof ContextMenu.Item;
  Separator: typeof DropdownMenu.Separator | typeof ContextMenu.Separator;
  onRename: () => void;
  /** The sidebar's multi-selection, when this row is in it: the menu acts on all of them. */
  bulk?: SessionSummary[];
  onClear?: () => void;
  onFile?: (key?: string) => void;
}) {
  const autoCompactOff = useApp((s) => autoCompactOffFor(s, session.id));
  const status = useApp((s) => statusOf(s, session.id));
  const worktree = useApp((s) => worktreeOf(s, session.id));
  const statusMissing = useApp((s) => (s.features.status ? null : featureMissing("status")));
  const multiple = bulk && bulk.length > 1;
  const targets = multiple ? bulk.map((x) => x.id) : [session.id];
  const sleeping = useApp((s) => s.snoozed);
  const anySleeping = targets.some((id) => id in sleeping);
  const allSleeping = targets.every((id) => id in sleeping);
  const allPinned = useApp((s) => (bulk ?? []).every((x) => s.pinned.includes(x.id)));
  const bulkSettled = useApp((s) => (bulk ?? []).some((x) => statusOf(s, x.id) === "done"));
  const bulkAllSettled = useApp((s) => !!bulk?.length && bulk.every((x) => statusOf(s, x.id) === "done"));
  const canFiles = hasShell();
  const machines = useMachines((s) => s.machines);
  const local = useLocalIdentity();
  const machineEntry = machines.find((m) => m.id === session.host);
  const machineNameText = machineEntry ? machineName(machineEntry) : undefined;
  const remote = !!session.host;
  const host = session.host ?? "";
  const rawId = splitThreadKey(session.id).id;
  const movingTo = useMovingMachine(session.id);
  const threadRunning = useApp(
    (s) => isRunning(s.threads[session.id]) || statusOf(s, session.id) === "running",
  );
  const diskCopy = useMachines((s) => s.diskCopies[host]?.has(session.id));
  const away = remote && machineEntry?.state !== "connected";
  const moveBlocked = moveMachineBlockedReason({
    running: threadRunning,
    sourceHost: host,
    sourceConnected: !host || machineEntry?.state === "connected",
    sourceMachineName: machineNameText,
    moving: !!movingTo,
    hasCopy: away && (diskCopy || canTakeOver(session.id)),
  });
  const localProjects = useMemo(() => (machines.length ? registeredProjects() : []), [machines.length]);
  const platform = appPlatform();
  const hereGlyph = platformIcon(platform === "mac" ? "macos" : platform);
  const sessions = useApp((s) => s.sessions);
  const links = useApp((s) => s.links.links);
  const origin = useMemo(
    () => (bulk && bulk.length > 1 ? undefined : delegateOriginOf(sessions, session.id, links)),
    [bulk, sessions, session.id, links],
  );
  function applySnooze(at: number | null) {
    for (const id of targets) {
      if (at !== null || id in sleeping) void snoozeThread(id, at);
    }
    onClear?.();
  }
  const snoozeItems = (
    <>
      {anySleeping && (
        <Item className={menuItem} onSelect={() => applySnooze(null)}>
          <Clock size={13} /> Unsnooze
        </Item>
      )}
      {!allSleeping && (
        <Menu.Sub>
          <Menu.SubTrigger className={menuItem}>
            <Clock size={13} /> Snooze
            <ChevronRight size={12} strokeWidth={2.5} className="ml-auto text-fg-muted" />
          </Menu.SubTrigger>
          <Menu.Portal>
            <Menu.SubContent
              sideOffset={4}
              alignOffset={-5}
              collisionPadding={surfaceCollisionPadding}
              className={menuSurface}
            >
              {snoozePresets(Date.now()).map((p) => (
                <Item key={p.label} className={menuItem} onSelect={() => applySnooze(p.at)}>
                  <span className="flex-1">{p.label}</span>
                  <span className="text-caption text-fg-muted">
                    {wakeLabel(p.at, Date.now()).replace("Tomorrow ", "")}
                  </span>
                </Item>
              ))}
              <Separator className={menuSeparator} />
              <Item
                className={menuItem}
                onSelect={() => {
                  askCustomSnooze(multiple ? targets : session.id);
                  onClear?.();
                }}
              >
                Custom…
              </Item>
            </Menu.SubContent>
          </Menu.Portal>
        </Menu.Sub>
      )}
    </>
  );
  if (multiple) {
    const n = bulk.length;
    const ids = targets;
    return (
      <>
        <div className={menuLabel}>{n} threads selected</div>
        <MenuQuickActions
          Item={Item}
          actions={[
            {
              label: allPinned ? "Unpin" : "Pin",
              description: `${allPinned ? "Unpin" : "Pin"} ${n} Threads`,
              icon: allPinned ? <PinOff /> : <Pin />,
              checked: allPinned,
              onSelect: () => {
                setPinned(ids, !allPinned);
                onClear?.();
              },
            },
            {
              label: "Unread",
              description: `Mark ${n} Unread`,
              icon: <CircleDot />,
              onSelect: () => {
                for (const id of ids) markUnread(id);
                onClear?.();
              },
            },
            ...(!bulkAllSettled
              ? [
                  {
                    label: "Settle",
                    description: `Settle ${n} Threads`,
                    icon: <CircleCheck />,
                    onSelect: () => {
                      requestSettle(ids, onClear);
                    },
                  },
                ]
              : []),
            ...(bulkSettled
              ? [
                  {
                    label: "Unsettle",
                    description: `Unsettle ${n} Threads`,
                    icon: <CircleDashed />,
                    onSelect: () => {
                      unsettleThreads(ids);
                      onClear?.();
                    },
                  },
                ]
              : []),
          ]}
        />
        <ThreadGroupMenu Menu={Menu} onFile={onFile} ids={ids} onClear={onClear} />
        {snoozeItems}
        <ShowOnMenu threads={bulk} Menu={Menu} Item={Item} />
      </>
    );
  }
  return (
    <>
      <ThreadQuickActions threadId={session.id} Item={Item} />
      {origin?.listed && origin.id && (
        <Item className={menuItem} onSelect={() => selectThread(origin.id!)}>
          <CornerUpLeft size={13} />
          <span className="min-w-0 truncate">
            Open “{origin.title}”{origin.project ? ` · ${origin.project}` : ""}
          </span>
        </Item>
      )}
      {!remote && (
        <Item className={menuItem} disabled={!canFiles} onSelect={onRename}>
          <Pencil size={13} /> Rename…
        </Item>
      )}
      {!session.workspaceUnknown && (worktree?.repo || session.cwd) && (
        <ProjectIconItem Item={Item} project={{ path: worktree?.repo || session.cwd, host }} />
      )}
      <ThreadGroupMenu Menu={Menu} onFile={onFile} ids={[session.id]} />
      <ProjectMoveMenu Menu={Menu} session={session} />
      {machines.length > 0 && (
        <Menu.Sub>
          <Menu.SubTrigger className={menuItem}>
            <Laptop size={13} />{" "}
            {remote && machineEntry?.state !== "connected" ? "Continue on machine" : "Move to machine"}
            <ChevronRight size={12} strokeWidth={2.5} className="ml-auto text-fg-muted" />
          </Menu.SubTrigger>
          <Menu.Portal>
            <Menu.SubContent
              sideOffset={4}
              alignOffset={-5}
              collisionPadding={surfaceCollisionPadding}
              className={cx(menuSurface, "min-w-[240px]")}
            >
              {moveBlocked && <div className="px-2 py-1 text-caption text-fg-muted">{moveBlocked}</div>}
              {[
                {
                  id: "",
                  name: local.displayName ?? selfName(),
                  glyph: local.icon ?? hereGlyph,
                  tint: local.tint,
                  reachable: true,
                },
                ...machines.map((m) => ({
                  id: m.id,
                  name: machineName(m),
                  glyph: machineGlyph(m),
                  tint: machineTint(m),
                  reachable: m.state === "connected",
                })),
              ]
                .filter((target) => target.id !== host)
                .map((target) => {
                  const dest = target.reachable
                    ? planMachineMoveDestination({
                        sessionId: rawId,
                        fromHost: host,
                        fromCwd: session.cwd,
                        toHost: target.id,
                        sessions,
                        localProjects,
                      })
                    : null;
                  return (
                    <Item
                      key={target.id || "local"}
                      className={cx(menuItem, "gap-2")}
                      disabled={!!moveBlocked || !target.reachable}
                      onSelect={() => void moveOrTakeOver(session.id, target.id, away)}
                    >
                      <DeviceGlyphIcon glyph={target.glyph} tint={target.tint} size={13} />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate">{away && !target.id ? "Continue here" : target.name}</span>
                        <span className="truncate text-caption text-fg-muted">
                          {dest
                            ? dest.returning
                              ? `Returns to ${dest.displayFolder}`
                              : dest.displayFolder
                            : "Offline"}
                        </span>
                      </span>
                    </Item>
                  );
                })}
            </Menu.SubContent>
          </Menu.Portal>
        </Menu.Sub>
      )}
      {snoozeItems}
      {worktree && (
        <>
          <Separator className={menuSeparator} />
          <div className="flex items-center gap-1.5 px-2 pt-0.5 pb-1 text-caption text-fg-muted">
            <GitBranch size={12} /> <span className="break-all font-mono">{worktree.branch}</span>
          </div>
          {!remote && (
            <>
              <Item className={menuItem} disabled={!canFiles} onSelect={() => revealPath(worktree.path)}>
                <FolderOpen size={13} /> Open in {fileManagerName()}
              </Item>
              <Item
                className={menuItem}
                disabled={!canFiles}
                onSelect={() => void openTerminalAt(worktree.path).catch((e) => toast(String(e), "error"))}
              >
                <SquareTerminal size={13} /> Open in Terminal
              </Item>
              <Item className={cx(menuItem, menuItemDanger)} onSelect={() => void removeWorktree(session.id)}>
                <FolderX size={13} /> Remove Worktree…
              </Item>
            </>
          )}
        </>
      )}
      <Separator className={menuSeparator} />
      {/* What a thread needs now and then, not every day: kept one level down so the menu leads
          with what is used. */}
      <Menu.Sub>
        <Menu.SubTrigger className={menuItem}>
          <Ellipsis size={13} /> More
          <ChevronRight size={12} strokeWidth={2.5} className="ml-auto text-fg-faint" />
        </Menu.SubTrigger>
        <Menu.Portal>
          <Menu.SubContent
            sideOffset={4}
            alignOffset={-5}
            collisionPadding={surfaceCollisionPadding}
            className={menuSurface}
          >
            {status !== "review" && (
              <Item className={menuItem} onSelect={() => void setThreadStatus(session.id, "review")}>
                <Eye size={13} /> Mark for Review
              </Item>
            )}
            {status === "review" && (
              <Item className={menuItem} onSelect={() => void setThreadStatus(session.id, "idle")}>
                <CircleDashed size={13} /> Clear Status
              </Item>
            )}
            {statusMissing && (
              <div className="px-2 pb-1 text-caption text-fg-muted">Kept by the app: {statusMissing}</div>
            )}
            {!remote && (
              <Item className={menuItem} onSelect={() => setView({ kind: "review", threadId: session.id })}>
                <FileDiff size={13} /> Review Changes
              </Item>
            )}
            <Separator className={menuSeparator} />
            <Item className={menuItem} onSelect={() => setAutoCompactForThread(session.id, autoCompactOff)}>
              <Sparkles size={13} /> {autoCompactOff ? "Turn On Auto-compact" : "Turn Off Auto-compact"}
            </Item>
            <Item className={menuItem} onSelect={() => copyThreadLink(session.id)}>
              <Copy size={13} /> Copy Thread Link
            </Item>
            {!remote && (
              <Item
                className={menuItem}
                disabled={!canFiles}
                onSelect={() =>
                  void openThreadLog(session.id).catch((e) =>
                    toast(`Could not open the thread log: ${errorText(e)}`, "error"),
                  )
                }
              >
                <FileText size={13} /> Open Thread Log
              </Item>
            )}
            <Item className={menuItem} onSelect={() => void repairThread(session.id)}>
              <Wrench size={13} /> Repair Thread
            </Item>
          </Menu.SubContent>
        </Menu.Portal>
      </Menu.Sub>
      <Separator className={menuSeparator} />
      <ShowOnMenu threads={[session]} Menu={Menu} Item={Item} />
      {remote && machineEntry?.state === "connected" && machineNameText && (
        <Item
          className={cx(menuItem, menuItemDanger)}
          onSelect={() =>
            askConfirm({
              title: `Delete this thread on ${machineNameText}?`,
              message: withRunningTurnNote(
                `"${session.title || "New thread"}" and its history are deleted on ${machineNameText}. This cannot be undone.`,
                "delete",
                threadRunning ? 1 : 0,
              ),
              action: "Delete",
              destructive: true,
              run: () =>
                void import("../state/threadTakeoverRun").then((m) => m.deleteRemoteThread(session.id)),
            })
          }
        >
          <Trash2 size={13} /> Delete on {machineNameText}
        </Item>
      )}
      {!remote && (
        <Item
          className={cx(menuItem, menuItemDanger)}
          disabled={!canFiles}
          onSelect={() =>
            askConfirm({
              title: `Move this thread to the ${trashName()}?`,
              message: withRunningTurnNote(
                `"${session.title || "New thread"}" and its history move to the ${trashName()}, where you can still get them back.`,
                "trash",
                threadRunning ? 1 : 0,
              ),
              action: `Move to ${trashName()}`,
              destructive: true,
              run: () => void trashThread(session.id),
            })
          }
        >
          <Trash2 size={13} /> Move to {trashName()}
        </Item>
      )}
      {remote && machineNameText && (
        <div className="px-2 pt-1 pb-0.5 text-caption text-fg-faint">
          Files, git and the shell run on {machineNameText}.
        </div>
      )}
    </>
  );
}
