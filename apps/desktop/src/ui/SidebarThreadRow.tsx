import { ContextMenu, DropdownMenu } from "radix-ui";
import { memo, useMemo, useRef, useState } from "react";
import { shallow } from "zustand/shallow";
import type { PullRequest, SubagentInfo } from "../acp/rustcode";
import { type HarnessSnapshot, projectName, type SessionSummary } from "../acp/types";
import { focusedDraftField } from "../lib/composerField";
import { isImeEvent } from "../lib/ime";
import { catalogModelTitle } from "../lib/modelNames";
import { primaryModifier } from "../lib/platform";
import { delegateCount, liveSubagents, runningSubagentCalls, type StackAgent } from "../state/agentStack";
import { branchKindOf } from "../state/branches";
import { type DelegateOrigin, originText } from "../state/delegateOrigin";
import { currentChoice } from "../state/harness";
import { hasPendingChange, useOutbox } from "../state/machineOutbox";
import { machineName, selfName, useLocalIdentity, useMachines } from "../state/machines";
import type { PendingSetup } from "../state/setup";
import {
  opensRowMenu,
  pendingRowStatus,
  type RowVariant,
  rowRecedes,
  rowStatus,
  type SectionId,
} from "../state/sidebarRows";
import { snoozePresets, wakeLabel } from "../state/snooze";
import type { AppState } from "../state/store";
import {
  askCustomSnooze,
  dismissPendingSetup,
  harnessesOn,
  renameThread,
  selectThread,
  setThreadStatus,
  settleThread,
  snoozeThread,
  statusOf,
  togglePin,
  useApp,
  worktreeOf,
} from "../state/store";
import { isRunning, shortAge, type TranscriptItem } from "../state/thread";
import { type Waiting, waitingLabel, waitingTitle } from "../state/waiting";
import { HarnessIcon } from "./HarnessIcon";
import {
  AlarmClock,
  Bot,
  Check,
  Clock,
  CloudUpload,
  CornerUpLeft,
  GitBranch,
  GitFork,
  MessageSquareQuote,
  Pin,
  PinOff,
  X,
} from "./icons";
import { LoopBadge } from "./LoopBadge";
import {
  ContextMenuSurface,
  cx,
  MenuContent,
  menuItem,
  menuSeparator,
  noTextHelpers,
  Tooltip,
  titleFieldClass,
} from "./primitives";
import {
  Elapsed,
  PullMark,
  RowActions,
  RowButton,
  RowLayout,
  RowMachine,
  RowStatusLabel,
  renamePlace,
  rowActionRoom,
  STATUS_TINT,
} from "./SidebarRowLayout";
import { projectHandle } from "./sidebarKeys";
import {
  nestInset,
  ROW_BUTTON,
  rowTitleTint,
  SIDEBAR_ROW_CURRENT,
  SIDEBAR_ROW_LIFTED,
  SIDEBAR_ROW_RADIUS,
} from "./sidebarRowStyle";
import { ThreadHoverCard } from "./ThreadHoverCard";
import { ThreadMenuItems } from "./ThreadMenuItems";

/** A row's element wherever it is drawn: the list, a project's group, the settled shelf. */
function rowElement(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(id)}"]`);
}

const NO_AGENTS: SubagentInfo[] = [];
const NO_CALLS: TranscriptItem[] = [];
/** `MouseEvent.button` of the middle button (a pressed scroll wheel): it settles the row. */
const MIDDLE_BUTTON = 1;
/** How long after its snooze ends a row that mounts still plays its return. */
const JUST_BACK_MS = 30_000;

/** Snooze in a row's hover slot: the presets, and a time of your own. */
function SnoozeButton({
  id,
  open,
  onOpenChange,
}: {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={onOpenChange}>
      <Tooltip label="Snooze thread">
        <DropdownMenu.Trigger asChild>
          <button type="button" aria-label="Snooze thread" className={ROW_BUTTON}>
            <Clock size={13} />
          </button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <MenuContent align="end" sideOffset={4} className="min-w-[200px]">
        {open &&
          snoozePresets(Date.now()).map((preset) => (
            <DropdownMenu.Item
              key={preset.label}
              className={menuItem}
              onSelect={() => snoozeThread(id, preset.at)}
            >
              <span className="flex-1">{preset.label}</span>
              <span className="text-caption text-fg-muted">
                {wakeLabel(preset.at, Date.now()).replace("Tomorrow ", "")}
              </span>
            </DropdownMenu.Item>
          ))}
        <DropdownMenu.Separator className={menuSeparator} />
        <DropdownMenu.Item className={menuItem} onSelect={() => askCustomSnooze(id)}>
          Custom…
        </DropdownMenu.Item>
      </MenuContent>
    </DropdownMenu.Root>
  );
}

/**
 * The fill of a row that is picked or carried, drawn as its own child under the row's content.
 *
 * The row is a `<button>`, and a fill set on one (a `bg-fill` from a `color-mix` token, under the
 * base layer's background transition) never lands: WebKit holds the value the button had before
 * the state changed. A child element mounts with the fill it is given, so it shows. The
 * hovered and the open row are the list's own highlight (`ui/GlideHighlight.tsx`).
 */
function RowFill({ picked, lifted, inset }: { picked?: boolean; lifted?: boolean; inset: number }) {
  return (
    <span
      aria-hidden
      className={cx(
        "pointer-events-none absolute inset-0",
        SIDEBAR_ROW_RADIUS,
        lifted ? SIDEBAR_ROW_LIFTED : picked ? "bg-accent/12" : SIDEBAR_ROW_CURRENT,
      )}
      style={{ left: inset }}
    />
  );
}

function rowModelInfo(
  harnesses: HarnessSnapshot | null,
  harnessId: string | undefined,
  modelId: string | undefined,
) {
  const external = !!harnessId && harnessId !== "rustcode";
  const harness = external ? harnesses?.harnesses.find((h) => h.id === harnessId) : undefined;
  const harnessName = harness?.name ?? (external ? harnessId : undefined);
  const model = catalogModelTitle(modelId, harness);
  return { harness, harnessName, model };
}

function RowModelLabel({
  harnessId,
  harnessIconName,
  harnessName,
  model,
  iconOnly,
}: {
  harnessId?: string;
  harnessIconName?: string;
  harnessName?: string;
  model?: string;
  iconOnly?: boolean;
}) {
  return (
    <span
      className="flex min-w-0 items-center gap-1 opacity-85"
      role="img"
      aria-label={model || harnessName || "RustCode"}
    >
      {model && !iconOnly && <span className="truncate">{model}</span>}
      <HarnessIcon id={harnessId || "rustcode"} name={harnessIconName} size={14} />
    </span>
  );
}

/** Everything a row reads from the app's state, in one subscription: the sidebar mounts hundreds of rows and the store changes with every streamed chunk. */
function readRow(s: AppState, session: SessionSummary) {
  const thread = s.threads[session.id];
  const running = isRunning(thread);
  return {
    request: thread?.permissions[0],
    running,
    calls: running ? runningSubagentCalls(thread?.items) : NO_CALLS,
    startedAt: thread?.turn?.startedAt,
    wake: s.snoozed[session.id],
    status: statusOf(s, session.id),
    worktree: worktreeOf(s, session.id),
    harnesses: harnessesOn(s, session.host) ?? s.harnesses,
    choice: currentChoice(thread, session),
    finishedAt: s.finished[session.id],
    failedAt: s.failed[session.id],
    wokeAt: s.woke[session.id],
    ownAgents: s.agents[session.id] ?? NO_AGENTS,
  };
}

type RowState = ReturnType<typeof readRow>;

function sameRowState(a: RowState, b: RowState): boolean {
  return (
    Object.is(a.request, b.request) &&
    a.running === b.running &&
    shallow(a.calls, b.calls) &&
    a.startedAt === b.startedAt &&
    a.wake === b.wake &&
    a.status === b.status &&
    Object.is(a.worktree, b.worktree) &&
    Object.is(a.harnesses, b.harnesses) &&
    a.choice.harness === b.choice.harness &&
    a.choice.model === b.choice.model &&
    a.finishedAt === b.finishedAt &&
    a.failedAt === b.failedAt &&
    a.wokeAt === b.wokeAt &&
    Object.is(a.ownAgents, b.ownAgents)
  );
}

/** [`readRow`] kept as the same object while every field is: zustand's `shallow` builds two maps per call. */
function useRowState(session: SessionSummary): RowState {
  const last = useRef<RowState | undefined>(undefined);
  return useApp((s) => {
    const next = readRow(s, session);
    const prev = last.current;
    if (prev && sameRowState(prev, next)) return prev;
    last.current = next;
    return next;
  });
}

export const ThreadRow = memo(function ThreadRow({
  session,
  selected,
  context,
  grouped,
  pinned = false,
  wait,
  now,
  from,
  pull,
  agents,
  navActive,
  picked,
  bulk,
  dragging,
  pinKey,
  settleKey,
  onClearSelection,
  compact,
  variant,
  depth = 0,
  parent,
  section,
}: {
  session: SessionSummary;
  grouped?: boolean;
  selected: boolean;
  /** The open thread is one this row started: the row is kept lit as its context, not opened. */
  context?: boolean;
  /** Whether this thread is pinned in the sidebar. */
  pinned?: boolean;
  /** Background work this thread is waiting on, computed once for the sidebar list. */
  wait?: Waiting;
  /** Being dragged to another place in its section: no hover card, and no pointer of its own. */
  dragging?: boolean;
  now: number;
  /**
   * No parent row above it (a search result, or a parent in another project the filter left out):
   * the thread it came from, which its third line names and opens.
   */
  from?: DelegateOrigin;
  /** The thread's branch's pull request, from the project's read (state/pulls.ts). */
  pull?: PullRequest;
  /** Threads this one started and still runs: the stack on its second line, in place of child rows. */
  agents?: StackAgent[];
  /** The row the keyboard is on: it holds the list's one tab stop, ↑ ↓ move it. */
  navActive?: boolean;
  /** In the sidebar's multi-selection (⌘-click), which is not the same as the thread being open. */
  picked?: boolean;
  /** The picked threads, when there is more than one: this row's menu then acts on all of them. */
  bulk?: SessionSummary[];
  /** Pin's and Settle's keys (Settings › Keyboard), on the hover actions' tooltips. */
  pinKey?: string;
  settleKey?: string;
  onClearSelection?: () => void;
  /** The sidebar's compact density: one line, the rest on the hover card. */
  compact?: boolean;
  /** How the row is laid out: a card, a project folder's row, a nested one, or one line. */
  variant: RowVariant;
  /** How many threads up the one whose row it hangs under is. */
  depth?: number;
  /** Rows hang from it. */
  parent?: boolean;
  /** The section determines status visibility and whether to dim the project mark. */
  section?: SectionId;
}) {
  const host = useMachines((s) => s.machines.find((m) => m.id === session.host));
  const localName = useLocalIdentity().displayName;
  const machine = host ? machineName(host) : session.host ? undefined : (localName ?? selfName());

  const {
    request,
    running,
    calls,
    startedAt,
    wake,
    status,
    worktree,
    harnesses,
    choice,
    finishedAt,
    failedAt,
    wokeAt,
    ownAgents,
  } = useRowState(session);
  const unsynced = useOutbox((o) => hasPendingChange(o.byHost, session.id));
  // Its own subagents count with the threads it started: one stack, whichever way they were spawned.
  const stack = useMemo(() => {
    const own = liveSubagents(calls, ownAgents, running, session.harness);
    return own.length ? [...own, ...(agents ?? [])] : agents;
  }, [calls, ownAgents, running, session.harness, agents]);
  const delegates = useMemo(
    () => delegateCount(stack, (id) => harnesses?.harnesses.find((h) => h.id === id)?.name ?? id),
    [stack, harnesses],
  );
  // Done or Failed while you were elsewhere, until you open it.
  const fresh = !!finishedAt && !selected;
  const failed = !!failedAt && !selected;
  const back = wokeAt !== undefined && !selected;
  const justBack = back && Date.now() - wokeAt < JUST_BACK_MS;
  // What the row's one status chip says, or nothing when it shows its age instead
  // (state/sidebarRows.ts `rowStatus`).
  const chip = rowStatus({
    request,
    running: running || status === "running",
    stalled: status === "stalled",
    // A settled thread is done by the user's word: what it handed out may still run, but the row
    // does not say it waits (it would read as work the user has to come back to).
    waiting: status !== "done" && wait ? { label: waitingLabel(wait), title: waitingTitle(wait) } : undefined,
    failed,
    fresh,
    back,
    review: status === "review",
  });
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState("");
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const showActions = !dragging && !renaming && (hovered || focused || menuOpen);
  /** The menu was opened with Shift+F10 or the ContextMenu key: the row takes the keyboard back. */
  const menuFromKeys = useRef(false);
  const folderOnClose = useRef<string | undefined>(undefined);
  const { harness, harnessName, model } = rowModelInfo(harnesses, choice.harness, choice.model);
  // Where the row runs: the worktree's repository, else the thread's own folder.
  const path = worktree?.repo || session.cwd || "";
  const project = projectName(path);
  const menuIsOpen = useRef(false);
  /** Rename was picked in the menu: it starts once the menu has closed, instead of giving focus back. */
  const renameOnClose = useRef(false);
  const startRename = () => {
    setTitle(session.title ?? "");
    if (menuIsOpen.current) renameOnClose.current = true;
    else setRenaming(true);
  };
  const commit = () => {
    setRenaming(false);
    if (title.trim() && title.trim() !== session.title) void renameThread(session.id, title, { user: true });
  };
  // Renaming edits the title in place, over the row's first line: the row keeps its height and
  // its other lines, so the list does not jump while you type.
  const renameBox = renaming && (
    <div className="absolute z-10" style={renamePlace(variant, depth)}>
      <input
        dir="auto"
        autoFocus
        value={title}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (isImeEvent(e) || (e.key !== "Enter" && e.key !== "Escape")) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Enter") commit();
          else setRenaming(false);
          queueMicrotask(() => rowElement(session.id)?.focus());
        }}
        aria-label="Thread title"
        {...noTextHelpers}
        className={cx("h-6 w-full px-1.5", titleFieldClass)}
      />
    </div>
  );
  const done = status === "done";
  // A fork or a side chat says so with a small glyph, whether it is nested or a row of its own.
  const branch = session.parent ? branchKindOf(session.parent) : undefined;
  // The open thread is a delegated one with no row of its own: its parent stands in as the context.
  const lit = selected || !!context;
  const recedes = !lit && !picked && rowRecedes(chip);
  const titleTint = rowTitleTint({ recedes, nested: depth > 0, compact });
  const fromText = from ? originText(from) : undefined;
  const marks = (
    <>
      {pinned && <Pin size={12} className="shrink-0 rotate-45 text-fg-muted" />}
      {branch && (
        <span
          role="img"
          aria-label={branch === "fork" ? "A fork" : "A side chat"}
          className="shrink-0 text-fg-muted"
        >
          {branch === "fork" ? <GitFork size={12} /> : <MessageSquareQuote size={12} />}
        </span>
      )}
      <LoopBadge threadId={session.id} />
      {fromText && (
        <CornerUpLeft size={12} className="shrink-0 text-fg-muted" aria-label={`Started ${fromText}`} />
      )}
    </>
  );
  const meta = (
    <RowMachine
      hostId={session.host}
      unsynced={unsynced}
      iconOnly={!!(grouped && worktree?.branch && pull)}
    />
  );
  const worktreeLabel = worktree?.branch ? (
    <span className="flex min-w-[35%] grow items-center gap-1">
      <GitBranch size={12} className="shrink-0" />
      <span dir="rtl" className="min-w-0 truncate">
        <bdi dir="ltr">{worktree.branch}</bdi>
      </span>
    </span>
  ) : undefined;
  const modelLabel = (
    <RowModelLabel
      harnessId={choice.harness}
      harnessIconName={harness?.name}
      harnessName={harnessName}
      model={model}
      iconOnly={!!(worktree?.branch || pull)}
    />
  );
  const outline = variant === "outline";
  const shownChip =
    wake || (section === "settled" && (chip?.kind === "working" || chip?.kind === "completed"))
      ? undefined
      : chip;
  const compactMachine = session.host && (compact || variant === "outline" || variant === "slim") && (
    <RowMachine hostId={session.host} iconOnly />
  );
  const end = (delegates || pull || compactMachine || (outline && unsynced)) && (
    <span className="flex shrink-0 items-center gap-1.5 text-fg-muted text-sub">
      {delegates && (
        <span role="img" aria-label={delegates.title} className="flex shrink-0 items-center gap-1 tabular">
          <Bot size={14} />
          {delegates.count}
        </span>
      )}
      {pull && <PullMark pull={pull} />}
      {compactMachine}
      {outline && unsynced && <CloudUpload size={12} aria-label="Waiting to sync" />}
    </span>
  );
  const rowState = wake ? (
    <span className="inline-flex items-center gap-1 text-status-working">
      <AlarmClock size={12} className="shrink-0" />
      {wakeLabel(wake, now)}
    </span>
  ) : shownChip ? (
    <RowStatusLabel status={shownChip} startedAt={startedAt} brief={outline} />
  ) : (
    <span className="tabular-nums">{shortAge(session.updatedAt, now)}</span>
  );
  const threadTitle = session.title || "New thread";
  const titleBreak = variant === "card" ? -1 : threadTitle.lastIndexOf(" ");
  const rowLabel = [
    threadTitle,
    chip?.title ?? chip?.label,
    project,
    worktree?.branch,
    pull && `Pull request #${pull.number}`,
    machine ?? (session.host ? "Loading machine" : undefined),
    model,
  ]
    .filter(Boolean)
    .join(", ");
  const canSnooze = !done && !wake;
  const hoverStatus =
    chip?.kind === "working" && startedAt !== undefined ? (
      <>
        Working <Elapsed since={startedAt} />
      </>
    ) : (
      (chip?.title ?? chip?.label ?? (done ? "Settled" : "Idle"))
    );
  return (
    <ContextMenu.Root
      onOpenChange={(open) => {
        menuIsOpen.current = open;
        // A menu opened from the keyboard hands it back to the row when it closes, so ↑ ↓, P and
        // D keep working; one the pointer opened returns focus where the pointer went.
        if (open || !menuFromKeys.current || renameOnClose.current) return;
        menuFromKeys.current = false;
        setTimeout(() => {
          if (!useApp.getState().confirm) rowElement(session.id)?.focus();
        }, 0);
      }}
    >
      <ContextMenu.Trigger asChild>
        <div
          data-drag-part
          data-glide-row={!dragging && !picked ? "" : undefined}
          data-glide-inset={nestInset(depth) || undefined}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onFocus={(e) => {
            if (e.target instanceof Element && e.target.matches(":focus-visible")) setFocused(true);
          }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false);
          }}
          className={cx(
            "group relative [contain:layout_style]",
            SIDEBAR_ROW_RADIUS,
            dragging && "z-20 cursor-grabbing bg-fill-subtle ring-1 ring-inset ring-border",
            justBack && "rc-wake",
          )}
        >
          {/* A moment's hover says what the row has no room for: its project, harness and model,
              what it is doing, its branch and folder, and the last thing said in it. */}
          <ThreadHoverCard
            session={session}
            project={project}
            machine={machine}
            hostState={host?.state}
            harness={harnessName}
            model={model}
            branch={worktree?.branch}
            status={hoverStatus}
            statusTint={chip && STATUS_TINT[chip.kind]}
            delegates={delegates?.title}
            from={fromText}
            pull={pull}
            unsynced={unsynced}
            now={now}
            disabled={dragging || renaming}
          >
            <button
              type="button"
              data-row-id={session.id}
              data-focus-default={navActive || undefined}
              tabIndex={navActive ? 0 : -1}
              onClick={() => selectThread(session.id)}
              onMouseDown={(e) => {
                if (e.button === MIDDLE_BUTTON) e.preventDefault();
                if (selected && e.button === 0 && !e.shiftKey && !primaryModifier(e) && focusedDraftField())
                  e.preventDefault();
              }}
              onAuxClick={(e) => {
                if (e.button !== MIDDLE_BUTTON) return;
                e.preventDefault();
                if (!done) settleThread(session.id);
              }}
              onDoubleClick={startRename}
              onKeyDown={(e) => {
                if (e.key === "F2") {
                  e.preventDefault();
                  startRename();
                  return;
                }
                // Shift+F10 and the ContextMenu key open the menu the row's right-click opens,
                // anchored on the row itself rather than wherever the pointer last was.
                if (!opensRowMenu(e)) return;
                e.preventDefault();
                menuFromKeys.current = true;
                const rect = e.currentTarget.getBoundingClientRect();
                e.currentTarget.dispatchEvent(
                  new MouseEvent("contextmenu", {
                    bubbles: true,
                    cancelable: true,
                    clientX: rect.left + 16,
                    clientY: rect.top + Math.min(rect.height / 2, 24),
                  }),
                );
              }}
              aria-label={rowLabel}
              aria-current={selected ? "page" : undefined}
              aria-pressed={picked || undefined}
              data-glide-current={lit && !dragging && !picked ? "" : undefined}
              className={cx(
                SIDEBAR_ROW_RADIUS,
                "relative block w-full text-left forced-colors:aria-[current=page]:outline forced-colors:aria-[current=page]:-outline-offset-2",
              )}
            >
              {(picked || dragging) && <RowFill picked={picked} lifted={dragging} inset={nestInset(depth)} />}
              <span className="relative block">
                <RowLayout
                  variant={variant}
                  depth={depth}
                  parent={parent}
                  compact={compact}
                  project={project}
                  iconProject={session.workspaceUnknown ? undefined : { path, host: session.host }}
                  dim={section === "snoozed" && !lit}
                  model={modelLabel}
                  marks={renaming ? null : marks}
                  title={
                    <span
                      dir="auto"
                      className={cx(titleTint, titleBreak > 0 && "flex", renaming && "invisible")}
                    >
                      {titleBreak > 0 ? (
                        <>
                          <span className="min-w-0 truncate">{threadTitle.slice(0, titleBreak)}</span>
                          <span className="max-w-1/2 shrink-0 truncate whitespace-pre">
                            {threadTitle.slice(titleBreak)}
                          </span>
                        </>
                      ) : (
                        threadTitle
                      )}
                    </span>
                  }
                  status={renaming ? null : rowState}
                  actionRoom={rowActionRoom({ pinned, canSnooze })}
                  acting={showActions}
                  branch={worktreeLabel}
                  meta={meta}
                  end={end}
                />
              </span>
            </button>
          </ThreadHoverCard>
          {renameBox}
          {showActions && (
            <RowActions>
              {pinned && (
                <RowButton label="Unpin" hint={pinKey} onClick={() => togglePin(session.id)}>
                  <PinOff size={14} />
                </RowButton>
              )}
              {wake ? (
                <RowButton label="Wake thread now" onClick={() => snoozeThread(session.id, null)}>
                  <AlarmClock size={14} />
                </RowButton>
              ) : done ? (
                <RowButton label="Unsettle" onClick={() => void setThreadStatus(session.id, "idle")}>
                  <CornerUpLeft size={14} />
                </RowButton>
              ) : (
                <>
                  <SnoozeButton id={session.id} open={menuOpen} onOpenChange={setMenuOpen} />
                  <RowButton label="Settle" hint={settleKey} onClick={() => settleThread(session.id)}>
                    <Check size={14} />
                  </RowButton>
                </>
              )}
            </RowActions>
          )}
        </div>
      </ContextMenu.Trigger>
      <ContextMenuSurface
        className="w-[280px]"
        onCloseAutoFocus={(e) => {
          if (useApp.getState().confirm) e.preventDefault();
          const folder = folderOnClose.current;
          if (folder) {
            folderOnClose.current = undefined;
            e.preventDefault();
            projectHandle(document, folder)?.focus();
            return;
          }
          if (!renameOnClose.current) return;
          renameOnClose.current = false;
          e.preventDefault();
          setRenaming(true);
        }}
      >
        <ThreadMenuItems
          session={session}
          Menu={ContextMenu}
          Item={ContextMenu.Item}
          Separator={ContextMenu.Separator}
          onRename={startRename}
          bulk={bulk}
          onClear={onClearSelection}
          onFile={(key) => {
            menuFromKeys.current = false;
            folderOnClose.current = key;
          }}
        />
      </ContextMenuSurface>
    </ContextMenu.Root>
  );
});

/**
 * A thread sent before the engine has its session (state/setup.ts): the message's title, where it
 * will run, and what it is doing with its own clock. Failed, it keeps the error and the one action
 * it has, Dismiss; there is no session yet for a menu to act on.
 */
export const PendingRow = memo(function PendingRow({
  pending,
  selected,
  navActive,
  compact,
  variant,
}: {
  pending: PendingSetup;
  selected: boolean;
  navActive?: boolean;
  /** The sidebar's compact density: the first line alone. */
  compact?: boolean;
  variant: RowVariant;
}) {
  const harnesses = useApp((s) => harnessesOn(s, pending.host) ?? s.harnesses);
  const { harness, harnessName, model } = rowModelInfo(harnesses, pending.harness, pending.model);
  const modelLabel =
    pending.harness || pending.model ? (
      <RowModelLabel
        harnessId={pending.harness}
        harnessIconName={harness?.name}
        harnessName={harnessName}
        model={model}
      />
    ) : undefined;
  const project = projectName(pending.worktree?.repo || pending.cwd);
  const failure = pending.failure;
  const status = pendingRowStatus(pending);
  const meta = failure ? (
    <span className="min-w-0 truncate">{failure.text}</span>
  ) : variant !== "outline" ? (
    <RowMachine hostId={pending.host} />
  ) : undefined;
  const branch =
    !failure && pending.worktree?.branch && variant === "folder" ? (
      <span className="flex min-w-0 items-center gap-1">
        <GitBranch size={12} className="shrink-0" />
        <span className="min-w-0 truncate">{pending.worktree.branch}</span>
      </span>
    ) : undefined;
  return (
    <div className={cx("group relative [contain:layout_style]", SIDEBAR_ROW_RADIUS)} data-glide-row>
      <Tooltip label={failure ? `${pending.title} · ${failure.text}` : pending.title}>
        <button
          type="button"
          data-row-id={pending.id}
          data-focus-default={navActive || undefined}
          tabIndex={navActive ? 0 : -1}
          onClick={() => selectThread(pending.id)}
          aria-current={selected ? "page" : undefined}
          data-glide-current={selected ? "" : undefined}
          className={cx(
            SIDEBAR_ROW_RADIUS,
            "relative block w-full text-left forced-colors:aria-[current=page]:outline forced-colors:aria-[current=page]:-outline-offset-2",
          )}
        >
          <span className="relative block">
            <RowLayout
              variant={variant}
              compact={compact}
              project={project}
              iconProject={{ path: pending.worktree?.repo || pending.cwd, host: pending.host }}
              model={modelLabel}
              title={
                <span className={rowTitleTint({ recedes: !selected && !failure, compact })}>
                  {pending.title}
                </span>
              }
              status={
                failure && variant !== "card" ? (
                  <span className={cx(variant !== "outline" && "pr-6")}>
                    <RowStatusLabel status={status} />
                  </span>
                ) : (
                  <RowStatusLabel status={status} startedAt={pending.startedAt} />
                )
              }
              branch={branch}
              meta={meta}
              actionRoom="min-w-6"
              acting={!!failure && variant === "card"}
            />
          </span>
        </button>
      </Tooltip>
      {failure && (
        <RowActions>
          <RowButton label="Dismiss" onClick={() => dismissPendingSetup(pending.id)}>
            <X size={12} />
          </RowButton>
        </RowActions>
      )}
    </div>
  );
});
