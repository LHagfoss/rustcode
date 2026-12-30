// The composer's foot and the strip under its box: the limit wait, the worktree toggle, the
// machine chip, the folder, access and + menus. Split out of ui/Composer.tsx.

import { formatBinding } from "../lib/keys";

// The composer, after ContentView.swift's Composer: one glass box floating over
// the transcript, holding the attachments, the field (with a slash-command token
// in front of it; pasted links stay inline as text) and its foot: + on the left,
// the model pill and send/queue/stop on the right. What the thread works in and
// what it may do hang off that box's bottom edge as a strip of their own (the
// folder, the worktree, access, the meter), because they describe the thread and
// not the message. What waits for the thread is not here: queued messages are rows at the end of the transcript
// (ui/QueuedMessages.tsx), and one of them is edited in this field. Keys follow
// the SwiftUI app: ⏎ send (or queue while running), ⇧⏎ newline, ⌘⏎ steer, Esc
// closes suggestions, then leaves a queued edit, then clears the draft, then
// stops the turn.

import { lazy, Suspense, useEffect, useState } from "react";
import { projectName } from "../acp/types";
import { suggestBranch, validBranch, worktreeWorkflow } from "../acp/v2";
import { pickFolder } from "../lib/native";
import type { Attachment } from "../state/compose";
import { modeLabel, PERMISSION_MODES, type PermissionMode } from "../state/permissions";
import {
  cancelWait,
  featureMissing,
  HOME_FOLDER,
  hasOwnPermissionMode,
  inheritedModeOf,
  limitTime,
  openSettings,
  permissionModeOf,
  resumeWaitNow,
  setNewWorktree,
  setPermissionMode,
  setProjectCwd,
  startNewThread,
  useApp,
  worktreeOf,
} from "../state/store";
import { isRunning, type ThreadState } from "../state/thread";
import { CardMenuItem, CardPopover, menuKeys } from "./cardPopover";
import {
  Check,
  ChevronDown,
  Clock,
  Folder,
  GitBranch,
  Paperclip,
  Plus,
  Shield,
  ShieldCheck,
  ShieldOff,
  SquarePen,
  WifiOff,
} from "./icons";
import { ProjectMark } from "./ProjectMark";
import { ProjectPicker, useMoveBlockedReason } from "./ProjectPicker";
import { cx, MenuShortcut, menuSeparator, noTextHelpers, Pill, Tooltip } from "./primitives";

/**
 * The thread waits to go on by itself: its plan's limit resetting, a provider that
 * was overloaded retrying, or the machine's network coming back. Send now skips the
 * wait; Cancel stops it continuing on its own.
 */
export function LimitWaitRow({ threadId }: { threadId: string }) {
  const wait = useApp((s) => s.limitWaits[threadId]);
  const offline = useApp((s) => s.internetWaits[threadId]);
  // Once it is continuing, the turn says so; the wait is settled when it ends.
  const running = useApp((s) => isRunning(s.threads[threadId]));
  if ((!wait && !offline) || running) return null;
  const text = offline
    ? "Offline · resumes automatically"
    : wait?.reason === "overload"
      ? `Overloaded · retry ${limitTime(wait.until)}`
      : wait
        ? `Rate limit · ${limitTime(wait.until)}`
        : "";
  return (
    <div className="flex h-7 items-center gap-1.5 px-4 pt-1 text-caption text-fg-muted">
      {offline ? <WifiOff size={12} className="shrink-0" /> : <Clock size={12} className="shrink-0" />}
      <span className="min-w-0 truncate">{text}</span>
      <Pill quiet size="sm" className="ml-auto shrink-0" onClick={() => resumeWaitNow(threadId)}>
        Send now
      </Pill>
      <Pill quiet size="sm" className="shrink-0" onClick={() => cancelWait(threadId)}>
        Cancel
      </Pill>
    </div>
  );
}

/**
 * "New worktree" for a new thread: the thread runs on its own branch in its
 * own folder, so parallel threads never edit the same checkout. The branch
 * name follows the message until the user edits it.
 */
export function WorktreeToggle({ draft }: { draft: string }) {
  const wt = useApp((s) => s.newWorktree);
  const missing = useApp((s) => (s.features.worktrees ? null : featureMissing("worktrees")));
  const project = useApp((s) => s.projectCwd);
  const workflow = !missing && project && project !== HOME_FOLDER ? worktreeWorkflow(draft) : undefined;
  const suggested = suggestBranch(draft || "new thread");
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the draft until edited
  useEffect(() => {
    if (wt.on && !wt.edited && wt.branch !== suggested) setNewWorktree({ branch: suggested });
  }, [suggested, wt.on, wt.edited]);
  const valid = !wt.branch.trim() || validBranch(wt.branch.trim());
  return (
    // Not `shrink`: the toggle keeps its button's width so it never runs under the mode beside it;
    // the folder name is the one label that gives way.
    <div className="flex min-w-0 shrink-0 items-center gap-1">
      <Tooltip
        side="bottom"
        label={
          missing ??
          (workflow
            ? workflow === "full-stop"
              ? "Full Stop keeps this worktree after merge. Click to edit the branch name."
              : "Full Send cleans up after a verified merge. Click to edit the branch name."
            : wt.on
              ? "Runs on its own branch and folder"
              : "Run on a new branch, in its own folder")
        }
      >
        <button
          type="button"
          aria-pressed={wt.on}
          aria-label={workflow ? "Edit worktree branch" : "Run in a new worktree"}
          disabled={!!missing}
          onClick={() => setNewWorktree({ on: !wt.on, branch: suggested, edited: false })}
          className={cx(
            "flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2 text-callout disabled:opacity-40",
            wt.on || workflow
              ? "bg-fill-strong text-fg"
              : "text-fg-muted enabled:hover:bg-fill enabled:hover:text-fg enabled:active:bg-fill-strong",
          )}
        >
          <GitBranch size={14} className="shrink-0" />
          {!wt.on && (
            <span className="@max-md/composer:hidden">
              {workflow === "full-stop"
                ? "Keep worktree"
                : workflow === "full-send"
                  ? "Clean after merge"
                  : "Worktree"}
            </span>
          )}
        </button>
      </Tooltip>
      {wt.on && (
        <Tooltip
          side="bottom"
          label={!valid ? "Invalid git branch name (avoid spaces, .., ~, ^, :, ?, *, [, \\)" : undefined}
        >
          <input
            value={wt.branch}
            onChange={(e) => setNewWorktree({ branch: e.target.value, edited: true })}
            aria-label="Branch name"
            aria-invalid={!valid}
            {...noTextHelpers}
            placeholder={suggested}
            size={Math.min(32, Math.max(12, wt.branch.length + 1))}
            className={cx(
              "h-6 min-w-0 max-w-[220px] rounded-sm bg-fill px-2 font-mono text-caption rc-in",
              valid ? "focus:bg-fill-strong" : "bg-danger/12 text-danger",
            )}
          />
        </Tooltip>
      )}
    </div>
  );
}

/**
 * The folder button under the composer: the project picker (ui/ProjectPicker.tsx), which starts a
 * new thread in a project or moves the open thread to another one.
 */
export function FolderMenu({ thread, cwd, host }: { thread?: ThreadState; cwd: string; host: string }) {
  const blocked = useMoveBlockedReason(thread);
  const repo = useApp((s) => (thread ? worktreeOf(s, thread.id)?.repo : undefined));
  return (
    <ProjectPicker
      thread={thread}
      cwd={cwd}
      repo={repo}
      host={host}
      // Always above the button, pinned: the list is what it is about, and the card above it has
      // the room (docs/design.md › Composer strip).
      side="top"
      tooltip={blocked ? `${cwd} · ${blocked}` : cwd || "Choose a folder"}
      trigger={
        <button
          type="button"
          // The name is the trigger's own text at full width and its icon's label when it drops
          // out under a container width, so the button keeps a name either way.
          aria-label={cwd ? `Project folder: ${projectName(cwd)}` : "Choose a folder"}
          disabled={!!thread && !cwd}
          className={cx(
            footerButton,
            "min-w-0 shrink data-[state=open]:bg-fill disabled:hover:bg-transparent",
          )}
        >
          <ProjectMark
            project={{ path: repo || cwd, host }}
            name={projectName(repo || cwd)}
            size={12}
            fallback={<Folder size={14} className="shrink-0" />}
          />
          <span className="min-w-0 max-w-[220px] truncate @max-lg/composer:max-w-[96px] @max-sm/composer:hidden">
            {cwd === HOME_FOLDER ? "Home folder" : cwd ? projectName(cwd) : "Choose a folder"}
          </span>
          <ChevronDown size={12} className="shrink-0 text-fg-muted" />
        </button>
      }
    />
  );
}

// A button in the composer's footer: quiet until hovered, and its fill is its open state. It is
// not `shrink-0`: a long folder name gives way to the controls to its right (see FolderMenu).
// Its height is the footer's one height at every width, so the air around it stays even.
export const footerButton =
  "flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-callout text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong";

const PERMISSION_ICON: Record<PermissionMode, typeof Shield> = {
  ask: Shield,
  edits: ShieldCheck,
  full: ShieldOff,
};

/**
 * What the thread may do without asking. Full access is tinted so it is never on unnoticed. A thread
 * follows its project's default (Settings › Permissions) until a mode is picked here; the menu says
 * which, and "Use default" goes back to following it.
 */
export function PermissionMenu({
  threadId,
  cwd,
  compact,
  dense,
  className,
}: {
  threadId?: string;
  /** Places the pill where it is used outside the strip, as Thread info's Access row does. */
  className?: string;
  /** A new thread's folder, whose project may have its own default. */
  cwd?: string;
  compact?: boolean;
  /** Smaller caption-sized trigger for compact surfaces like floating Thread info. */
  dense?: boolean;
}) {
  const mode = useApp((s) => permissionModeOf(s, threadId, cwd));
  const own = useApp((s) =>
    threadId ? hasOwnPermissionMode(s, threadId) : s.newThreadPermissionMode !== null,
  );
  const inherited = useApp((s) => inheritedModeOf(s, threadId, cwd));
  const current = PERMISSION_MODES.find((m) => m.id === mode)!;
  const Icon = PERMISSION_ICON[mode];
  const source = own ? "Set for this thread" : "Default";
  return (
    <CardPopover
      role="menu"
      label="Permissions"
      side="top"
      tooltip={`${current.label} · ${current.detail}${own ? "" : " (the default)"}`}
      onKeyDown={menuKeys}
      className="w-[280px]"
      trigger={
        <button
          type="button"
          aria-label={`Permissions: ${current.label}${own ? "" : ", the default"}`}
          className={cx(
            dense
              ? "flex h-6 shrink-0 items-center gap-1 rounded-full px-1.5 font-medium text-caption text-fg-muted hover:bg-fill hover:text-fg data-[state=open]:bg-fill"
              : cx(footerButton, "shrink-0 data-[state=open]:bg-fill"),
            mode === "full" && "text-warning hover:text-warning",
            className,
          )}
        >
          <Icon size={dense ? 12 : 14} />
          {!compact && <span className="@max-md/composer:hidden">{current.label}</span>}
          <ChevronDown size={dense ? 11 : 12} className={cx("text-fg-muted", !dense && "ml-auto")} />
        </button>
      }
    >
      <div>
        <div className="px-2 pt-1 pb-1.5 text-caption text-fg-muted">{source}</div>
        {PERMISSION_MODES.map((m) => {
          const ItemIcon = PERMISSION_ICON[m.id];
          const checked = m.id === mode;
          return (
            <CardMenuItem
              key={m.id}
              role="menuitemradio"
              aria-checked={checked}
              onSelect={() => setPermissionMode(threadId, m.id)}
              className={cx("items-start gap-2 py-1.5", checked && "bg-fill-subtle")}
            >
              <ItemIcon
                size={13}
                className={cx("mt-[3px] shrink-0", m.id === "full" ? "text-warning" : "text-fg-muted")}
              />
              <span className="flex min-w-0 flex-col">
                <span className="text-body text-fg">{m.label}</span>
                <span className="text-caption text-fg-muted">{m.detail}</span>
              </span>
              {checked && <Check size={13} className="ms-auto mt-[3px] shrink-0 text-fg-muted" />}
            </CardMenuItem>
          );
        })}
        <div role="separator" className={menuSeparator} />
        {own && (
          <CardMenuItem role="menuitem" onSelect={() => setPermissionMode(threadId, null)}>
            <span className="text-body text-fg">Use default</span>
            <span className="ms-auto text-caption text-fg-muted">{modeLabel(inherited)}</span>
          </CardMenuItem>
        )}
        <CardMenuItem role="menuitem" onSelect={() => openSettings("permissions")}>
          <span className="text-body text-fg">Permission settings…</span>
        </CardMenuItem>
      </div>
    </CardPopover>
  );
}

/** An open thread's access, in the composer's row only while it differs from what the thread would inherit. */
export function ThreadPermissionChip({ threadId, compact }: { threadId: string; compact?: boolean }) {
  const differs = useApp(
    (s) =>
      hasOwnPermissionMode(s, threadId) && permissionModeOf(s, threadId) !== inheritedModeOf(s, threadId),
  );
  return differs ? <PermissionMenu threadId={threadId} compact={compact} /> : null;
}

const ClipboardPreview = lazy(() => import("./ClipboardPreview"));

/** The attach menu at the start of the composer's row, after the SwiftUI app's AddPanel. */
export function PlusMenu({
  onAttach,
  onPasteImage,
  attachLabel,
  onSendLater,
  sendLaterDisabled,
  sendLaterTip,
  cwd,
}: {
  onAttach: () => void;
  onPasteImage?: (attachments: Attachment[]) => void;
  attachLabel: string;
  onSendLater: () => void;
  /** Nothing to schedule yet, or the app cannot send now: the row says so instead of opening. */
  sendLaterDisabled: boolean;
  /** Why the row is disabled, said on the row itself. */
  sendLaterTip: string;
  cwd: string;
}) {
  const [gallery, setGallery] = useState(false);
  return (
    <CardPopover
      role="menu"
      onOpenChange={(open) => {
        if (!open) setGallery(false);
      }}
      anchorToTrigger
      side="top"
      avoidCollisions
      label="Attach and more"
      tooltip="Attach and more"
      onKeyDown={menuKeys}
      className="w-[240px]"
      trigger={
        <button
          type="button"
          aria-label="Attach and more"
          className="group flex size-8 shrink-0 rc-icon-button text-fg-muted hover:bg-fill hover:text-fg data-[state=open]:bg-accent/12 data-[state=open]:text-accent"
        >
          <Plus
            size={18}
            className="transition-transform duration-150 ease-out group-data-[state=open]:rotate-45 motion-reduce:transition-none"
          />
        </button>
      }
    >
      {onPasteImage && (
        <Suspense fallback={null}>
          <ClipboardPreview onPaste={onPasteImage} gallery={gallery} setGallery={setGallery} />
        </Suspense>
      )}
      {(!gallery || !onPasteImage) && (
        <>
          <div role="group" aria-label="Message">
            <CardMenuItem onSelect={onAttach}>
              <Paperclip className="text-fg-muted" />
              <span className="truncate">{attachLabel}</span>
            </CardMenuItem>
            <Tooltip label={sendLaterDisabled ? sendLaterTip : undefined} side="right">
              <span className="block">
                <CardMenuItem
                  onSelect={onSendLater}
                  disabled={sendLaterDisabled}
                  aria-label={sendLaterDisabled ? `Send Later: ${sendLaterTip}` : "Send Later…"}
                >
                  <Clock className="text-fg-muted" />
                  <span className="truncate">Send Later…</span>
                </CardMenuItem>
              </span>
            </Tooltip>
          </div>
          <div role="separator" className={menuSeparator} />
          <div role="group" aria-label="New thread">
            <CardMenuItem onSelect={() => startNewThread()}>
              <SquarePen className="text-fg-muted" />
              <span className="truncate">New Thread</span>
              <MenuShortcut>{formatBinding("mod+n")}</MenuShortcut>
            </CardMenuItem>
            <CardMenuItem
              onSelect={() =>
                void pickFolder(cwd).then((p) => {
                  if (!p) return;
                  setProjectCwd(p);
                  startNewThread(p);
                })
              }
            >
              <Folder className="text-fg-muted" />
              <span className="truncate">New Thread in Folder…</span>
            </CardMenuItem>
          </div>
        </>
      )}
    </CardPopover>
  );
}
