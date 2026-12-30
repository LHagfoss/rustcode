import { pressFocusesField } from "../lib/composerFocus";
import { focusReturn } from "../lib/focusReturn";
import { formatBinding } from "../lib/keys";
import { primaryModifier } from "../lib/platform";
import { openComposerHelp } from "./ComposerHelp";

// The composer, after ContentView.swift's Composer: one glass box floating over
// the transcript, holding the attachments, the field (with a slash-command token
// in front of it; pasted links stay inline as text) and its foot: + on the left,
// the model pill and send/queue/stop on the right. What the thread works in and
// what it may do hang off that box's bottom edge as a strip of their own (the
// folder, the worktree, access, the meter), because they describe the thread and
// not the message. What waits for the thread is not here: queued messages are rows at the end of the transcript
// (ui/QueuedMessages.tsx), and one of them is edited in this field. Keys follow
// the SwiftUI app: ⏎ send (or queue while running), ⇧⏎ newline, ⌘⏎ steer, Esc
// closes suggestions, then leaves a queued edit, then clears an idle draft or stops
// a running turn on the second press.

import { lazy, memo, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { SlashCommand } from "../acp/types";
import { fieldBeat } from "../lib/backdrop/events";
import { type ComposerFieldElement, editField } from "../lib/composerField";
import { insertTranscript } from "../lib/dictation";
import { enterEdit, indentEdits } from "../lib/draftMarkdown";
import { tabMovesFocus } from "../lib/focusModality";
import { clipboardImage, type ImageFile, onFileDrop, pickFiles, projectFiles } from "../lib/native";
import {
  dismissNextPrompt,
  nextPromptDismissed,
  nextPromptEnabled,
  nextPromptFor,
  suggestionKeyAction,
} from "../lib/nextPrompt";
import { isLongPaste, pastedImages } from "../lib/paste";
import { fadeClearedField } from "../lib/sendFlight";
import { escapeStop, STOP_CONFIRM_MS } from "../lib/stopConfirm";
import { withComposerAppCommands } from "../state/commands";
import {
  type Attachment,
  type ComposeExtras,
  commandSubmission,
  commandSuggestions,
  composerNavigation,
  emptyExtras,
  hasExtras,
  hashToken,
  insertCommand,
  insertMention,
  type Mention,
  pruneMentions,
  rankAgents,
  rankThreads,
  sentMessages,
  slashToken,
  trackPastes,
} from "../state/compose";
import { composerText, setComposerText } from "../state/composerInsert";
import { atToken, insertKeyword, insertRef, type MentionScope, rankFiles } from "../state/fileRefs";
import { controlDisabledReason } from "../state/harness";

import { type MentionNode, type MentionSection, mentionNodes, rankMachines } from "../state/mentionDrawer";
import { noteRecentFile, recentFiles, recentFirst } from "../state/recentFiles";
import { scheduledSummary, scheduleRefusalText } from "../state/schedule";
import { draftAction } from "../state/sendActions";
import { setupInProgress } from "../state/setup";
import { composerKey } from "../state/setupDrafts";
import { useStops } from "../state/stopTrace";
import {
  acceptsImages,
  answerPermission,
  cancel,
  cancelEdit,
  cancelQueuedEdit,
  commandsFor,
  harnessesOn,
  saveQueuedEdit,
  scheduleMessage,
  sendDecisionFor,
  setDraft,
  setExtras,
  setQueuedEditExtras,
  startQueuedEdit,
  steerOrSubmit,
  submit,
  submitEdit,
  threadHarness,
  toast,
  useApp,
  useThreadOffline,
} from "../state/store";
import { isLoaded, isRunning, localId, type ThreadState } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { doublesTokenSpace } from "../state/tokenSpace";
import { triageIssueWithAgent } from "../state/triage";
import { AttachmentStrip, attachmentsFromFiles, attachmentsFromPaths } from "./Attachments";
import { ComposerField } from "./ComposerField";
import { PlusMenu, ThreadPermissionChip } from "./ComposerFooter";
import { NoticeStrip } from "./ComposerNotice";
import { ComposerPrimaryActions, primaryAction } from "./ComposerPrimaryActions";
import { ComposerStrip } from "./ComposerStrip";
import { emojiMatches, emojiToken } from "./composerEmoji";
import {
  ALL_MATCHES,
  type DrawerEntry,
  type DrawerPick,
  type DrawerRowItem,
  FILES_FRESH_MS,
  keywordEntries,
  NOT_EXPANDED,
} from "./composerMentions";
import { DeclineNotice, redirectFor } from "./DeclineNotice";
import { DictationButton, MicrophoneNotice, useDictation } from "./Dictation";
import { overFolderDrop, overQuestionDrop } from "./folderDropTarget";
import { CircleHelp, Paperclip, Pencil, Sparkles, X } from "./icons";
import { ModelPicker } from "./ModelPicker";
import { useMachineMentions } from "./machineMentions";
import { cx, Pill, Tooltip } from "./primitives";
import { QueuedAnnouncer } from "./QueuedAnnouncer";

const LinkChip = lazy(() => import("./LinkChip").then((m) => ({ default: m.LinkChip })));
const ComposerDrawer = lazy(() => import("./ComposerDrawer"));
const SendLaterDialog = lazy(() => import("./SendLaterDialog").then((m) => ({ default: m.SendLaterDialog })));

import { StopConfirmHint } from "./StopConfirmHint";
import { useMentionSources } from "./useMentionSources";

export { PermissionMenu } from "./ComposerFooter";

const IssueReportDialog = lazy(() =>
  import("./IssueReportDialog").then((m) => ({ default: m.IssueReportDialog })),
);

const ScheduledCards = lazy(() => import("./ScheduledMessages").then((m) => ({ default: m.ScheduledCards })));

export function ScheduledMessages({ threadId }: { threadId: string }) {
  const rows = useApp((s) => s.scheduled[threadId]);
  if (!rows?.length) return null;
  return (
    <Suspense fallback={null}>
      <ScheduledCards threadId={threadId} rows={rows} />
    </Suspense>
  );
}

// How much of a folder's path the picker shows: its ends, not the whole of a deep path.

/**
 * Whether a popover, menu or dialog is open over the app. Radix closes those
 * on Escape from a document listener, after the field's own handler has run,
 * so the composer checks first. Tooltips do not count.
 */
function overlayOpen(): boolean {
  return !!document.querySelector(
    '[data-radix-popper-content-wrapper]:not(:has([role="tooltip"])), [role="dialog"]:not([inert] *), [role="alertdialog"]:not([inert] *)',
  );
}

/** Re-render for what the composer shows, not for every streamed chunk (`items` is read live). */
function sameComposer(a: ComposerProps, b: ComposerProps): boolean {
  if (
    a.blocked !== b.blocked ||
    a.compact !== b.compact ||
    a.className !== b.className ||
    a.drawerAnchor !== b.drawerAnchor
  )
    return false;
  if (a.thread === b.thread) return true;
  if (!a.thread || !b.thread) return false;
  for (const key of Object.keys(b.thread) as (keyof ThreadState)[]) {
    if (key !== "items" && key !== "toolIndex" && key !== "usage" && a.thread[key] !== b.thread[key])
      return false;
  }
  return Object.keys(a.thread).length === Object.keys(b.thread).length;
}

interface ComposerProps {
  thread?: ThreadState;
  compact?: boolean;
  blocked?: boolean;
  drawerAnchor?: HTMLElement;
  /** A modifier for the box itself: `rc-composer-over` on a new thread's picture (ui/ChatView.tsx). */
  className?: string;
}

export const Composer = memo(function Composer({
  thread,
  compact,
  className,
  drawerAnchor,
  blocked,
}: ComposerProps) {
  const key = useApp((s) => composerKey(thread?.id, s.pendingSetup));
  const queuedEdit = useApp((s) => s.queuedEdits[key]?.queuedId);
  const editing = useApp((s) => s.editing[key]);
  const draft = useApp((s) => composerText(s, key));
  const extras = useApp((s) => s.queuedEdits[key]?.extras ?? editing?.extras ?? s.extras[key] ?? emptyExtras);
  const queueEditMissing = !!queuedEdit && isLoaded(thread) && !thread.queue.some((q) => q.id === queuedEdit);
  // This thread's own session list, or else the menu of its harness (the engine's catalog for a new thread).
  const commands = useApp(useShallow((s) => commandsFor(s, thread?.id ?? null)));
  const projectCwd = useApp((s) => s.projectCwd);
  // The computer this composer speaks for: the thread's own, or the one **Run on** names for a new
  // thread. Its harnesses are what the `@` agents and the model picker offer (docs/desktop.md ›
  // Several machines).
  const newThreadHost = useApp((s) => s.newThreadHost);
  const host = thread ? splitThreadKey(thread.id).host : newThreadHost;
  const harnesses = useApp((s) => harnessesOn(s, host)?.harnesses); // re-render when harness capabilities arrive
  const status = useApp((s) => s.engine.phase);
  const field = useRef<ComposerFieldElement | null>(null);
  // The field's own box: what fades when the message leaves it.
  const drawerRef = useRef<HTMLDivElement>(null);
  const fieldBox = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [caret, setCaret] = useState(0);
  const [selectionEnd, setSelectionEnd] = useState<number | null>(null);
  const [files, setFiles] = useState<{ cwd: string; at: number; paths: string[] } | null>(null);
  const [dropping, setDropping] = useState(false);
  // The send-later dialog: opened from the + menu, with the draft it is scheduling.
  const [sendLater, setSendLater] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);
  const [stopArmedAt, setStopArmedAt] = useState<number | null>(null);
  const stopTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const starting = useApp((s) => !thread && setupInProgress(s.pendingSetup));
  const running = isRunning(thread) || starting;
  const disarmStop = useCallback(() => {
    clearTimeout(stopTimer.current);
    setStopArmedAt(null);
  }, []);
  const armStop = useCallback(() => {
    clearTimeout(stopTimer.current);
    setStopArmedAt(Date.now());
    stopTimer.current = setTimeout(() => setStopArmedAt(null), STOP_CONFIRM_MS);
  }, []);
  useEffect(() => () => clearTimeout(stopTimer.current), []);
  useEffect(() => {
    if (!running || draft) disarmStop();
  }, [running, draft, disarmStop]);
  // A thread on a paired computer that is not connected now is read-only: its turns run there,
  // and the header and a note over the field say which computer it is (state/store.ts `threadOffline`).
  const offline = useThreadOffline(thread?.id);
  // What ⌘⏎ would do with what is in the field now, by the same rule the queued row uses: the
  // placeholder says it, so a message that will wait does not read as one that steers.
  const decision = thread ? sendDecisionFor(thread, extras) : undefined;
  useEffect(() => {
    if (queuedEdit && !offline) field.current?.focus();
  }, [offline, queuedEdit]);
  const standaloneCommand = extras.command?.action !== "skill" && extras.command?.takesArguments === false;
  // `/`: the commands, at the start or anywhere after whitespace, filtered by the
  // token the caret is in. `/usr/bin` is a path, not a command (state/compose.ts).
  const slash = dismissed === draft || extras.command ? null : slashToken(draft, caret);
  const commandQuery = slash?.query ?? null;
  const list = useMemo(() => {
    if (commandQuery === null) return [];
    if (slash?.start !== 0 || queuedEdit) return commandSuggestions(commandQuery, commands);
    return commandSuggestions(commandQuery, withComposerAppCommands(commands));
  }, [commandQuery, commands, queuedEdit, slash?.start]);
  // `@`: one drawer for agents, machines and the project's files, narrowed by a keyword (`@agents`,
  // `@machines`, `@files`); `#` opens it straight on the threads. The project's file list is read when
  // the first `@` opens it, and again once it is stale.
  const at = dismissed === draft || slash ? null : atToken(draft, caret);
  const cwdForFiles = thread?.cwd ?? projectCwd;
  const wantsFiles = !!at && (!at.scope || at.scope === "files") && !!cwdForFiles;
  useEffect(() => {
    if (!wantsFiles || (files?.cwd === cwdForFiles && Date.now() - files.at < FILES_FRESH_MS)) return;
    let live = true;
    void projectFiles(cwdForFiles).then((paths) => {
      if (live) setFiles({ cwd: cwdForFiles, at: Date.now(), paths });
    });
    return () => {
      live = false;
    };
  }, [wantsFiles, cwdForFiles, files]);
  // `#`: the threads this message can point at. It opens like `/` and `@` do, and never inside a
  // word, a heading or code (state/compose.ts `hashToken`).
  const hash = dismissed === draft || slash || at ? null : hashToken(draft, caret);
  const emoji =
    dismissed === draft || selectionEnd !== caret || slash || hash ? null : emojiToken(draft, caret);
  const emojiQuery = emoji?.query;
  // What is typed after the trigger, and the group the trigger narrowed to (`#` narrows to threads).
  const mentionQuery = hash?.query ?? at?.query ?? "";
  const scope: MentionSection | null = hash ? "threads" : (at?.scope ?? null);
  const { home, threadChoices, delegates, agents } = useMentionSources({
    includeThreads: scope === "threads",
    openId: thread?.id,
    host,
    harnesses,
    cwdForFiles,
  });
  const mentioning = !!hash || !!at;
  // `@`'s machines: where the agent should run the work, so it need not look for one.
  const machineMentions = useMachineMentions(host);
  // The sections the reader opened whole with a `Show all` row: a few rows of each is what the
  // drawer offers first, and this is the rest of the ones they asked for.
  const [expanded, setExpanded] = useState<ReadonlySet<MentionSection>>(NOT_EXPANDED);
  // The harnesses' names, for the sub-heading an agent's harness gets (`@` groups by harness).
  const harnessNames = useMemo(
    () => Object.fromEntries((harnesses ?? []).map((h) => [h.id, h.name])),
    [harnesses],
  );
  // What the `@` drawer lists: its keywords, then the agents under their own harness, machines
  // and the files (state/mentionDrawer.ts). Every item is searched; a few of each are drawn first.
  const mention = useMemo((): MentionNode[] => {
    if (!mentioning) return [];
    // The project's files, ranked; while nothing is typed the ones this folder pointed at last
    // come first, since a folder keeps no record of its own of which were touched.
    const paths = (!scope || scope === "files") && files?.cwd === cwdForFiles ? files.paths : [];
    const ranked = rankFiles(paths, mentionQuery, ALL_MATCHES);
    return mentionNodes({
      query: mentionQuery,
      scope,
      keywords: scope ? [] : keywordEntries(mentionQuery, machineMentions.length > 0),
      // Ranked over everything, so a match past the few rows on screen still answers what is typed.
      agents: rankAgents(mentionQuery, agents, ALL_MATCHES),
      machines: rankMachines(machineMentions, mentionQuery),
      delegates,
      threads: scope === "threads" ? rankThreads(threadChoices, mentionQuery, ALL_MATCHES) : [],
      files: mentionQuery.trim() ? ranked : recentFirst(ranked, recentFiles(cwdForFiles)),
      expanded,
      harnessNames,
    });
  }, [
    mentioning,
    mentionQuery,
    scope,
    agents,
    machineMentions,
    delegates,
    threadChoices,
    files,
    cwdForFiles,
    expanded,
    harnessNames,
  ]);
  // The drawer's rows, as drawn: a section's heading, a harness under it, then the bound rows, in
  // one list so the arrow keys walk the rows across the sections and never land on a heading.
  const drawerRows = useMemo((): DrawerRowItem[] => {
    if (slash) {
      return list.map((command, index) => ({ kind: "row", entry: { kind: "command", command }, index }));
    }
    if (emojiQuery !== undefined) {
      return emojiMatches(emojiQuery).map(({ glyph, name }, index) => ({
        kind: "row",
        entry: { kind: "emoji", glyph, name },
        index,
      }));
    }
    const rows: DrawerRowItem[] = [];
    let index = 0;
    for (const node of mention) {
      if (node.kind === "entry") rows.push({ kind: "row", entry: node.entry, index: index++ });
      else if (node.kind === "more")
        rows.push({ kind: "more", section: node.section, hidden: node.hidden, index: index++ });
      else if (node.kind === "less") rows.push({ kind: "less", section: node.section, index: index++ });
      else rows.push(node);
    }
    return rows;
  }, [slash, list, mention, emojiQuery]);
  // What the arrows walk: a row that points at something, or a section's own open/close row.
  const picks = useMemo(
    (): DrawerPick[] =>
      drawerRows.flatMap((row): DrawerPick[] => {
        if (row.kind === "row") return [{ kind: "entry", entry: row.entry }];
        if (row.kind === "more") return [{ kind: "more", section: row.section }];
        if (row.kind === "less") return [{ kind: "less", section: row.section }];
        return [];
      }),
    [drawerRows],
  );
  // What is left to offer at all: an empty drawer says so where the field is about to be typed.
  const anyRows = picks.length > 0;
  // The active completion drawer follows the token at the caret.
  const drawer = slash ? "commands" : emoji ? (anyRows ? "emoji" : null) : hash || at ? "mentions" : null;
  const drawerQuery = emojiQuery ?? mentionQuery;
  const harness = threadHarness(thread);
  const harnessName = harness?.name ?? "This harness";
  const images = acceptsImages(thread);
  const cancelReason = controlDisabledReason("cancel", thread?.harness?.capabilities, harnessName);
  // A Stop in flight (state/stopTrace.ts): the button says so until the turn ends or the Stop fails.
  const stopping = useStops((s) => !!thread?.id && !!s.pending[thread.id]);
  const cwd = thread?.cwd ?? projectCwd;
  const waiting = running && editing?.original !== undefined;
  const canSend = !waiting && (!!draft.trim() || hasExtras(extras));
  // Where the field is in what ↑/↓ walks (`sentMessages`), and the draft the walk started from.
  const history = useRef<{ draft: string; index: number } | null>(null);
  const tokenEnd = useRef<number | null>(null);
  const placeAfterToken = (caret: number) => {
    tokenEnd.current = caret;
    setCaret(caret);
    requestAnimationFrame(() => field.current?.setSelectionRange(caret, caret));
  };
  // Ready to type on entering a thread; a view that closes hands the keyboard back (lib/focusReturn.ts).
  const inChat = useApp((s) => !s.settings && s.view.kind === "chat" && !s.switcherOpen);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refocus on thread change
  useEffect(() => {
    history.current = null;
    if (inChat) field.current?.focus();
  }, [key, queuedEdit, editing?.itemId]);
  useEffect(() => {
    if (inChat) focusReturn();
  }, [inChat]);

  // What a section's `Show N more` row does: the rest of that section, in place, from here on.
  const expand = (section: MentionSection) => {
    setExpanded((held) => new Set(held).add(section));
  };

  // And what `Show fewer` does: back to the few rows the section opened with.
  const collapse = (section: MentionSection) => {
    setExpanded((held) => {
      const next = new Set(held);
      next.delete(section);
      return next;
    });
  };

  // A new list starts at the top, and what was opened whole closes again: another word is another
  // look, and a section left expanded would bury the rows below it before they were seen.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new suggestion list starts at the top
  useEffect(() => {
    setSelected(0);
    setExpanded(NOT_EXPANDED);
  }, [drawer, drawerQuery]);

  const patchEdit = (patch: { text?: string; extras?: ComposeExtras }) => {
    const edits = useApp.getState().editing;
    const edit = edits[key];
    if (edit && edit.itemId === editing?.itemId)
      useApp.setState({ editing: { ...edits, [key]: { ...edit, ...patch } } });
  };
  const update = (text: string) => {
    // A paste is a chip above the field, not text in it: its offset moves with every edit before it,
    // so the message can put it back where it was pasted (`state/compose.ts` `trackPastes`).
    const state = useApp.getState();
    const edit = state.queuedEdits[key];
    if (edit?.queuedId !== queuedEdit || state.editing[key]?.itemId !== editing?.itemId) return;
    const before = composerText(state, key);
    const currentExtras = edit?.extras ?? state.editing[key]?.extras ?? state.extras[key] ?? emptyExtras;
    const attachments = currentExtras.attachments;
    const tracked = trackPastes(attachments, before, text);
    const mentions = currentExtras.mentions;
    // A mention whose `#Title` was deleted has nothing left to say in the message.
    const kept = pruneMentions(text, mentions);
    const stale = kept.length !== (mentions?.length ?? 0);
    if (tracked !== attachments || stale)
      change((e) => ({
        ...e,
        attachments: tracked === attachments ? e.attachments : [...tracked],
        mentions: kept,
      }));
    setComposerText(key, text);
  };
  // A transcript lands at the caret (replacing a selection) and never sends on its own.
  const dictation = useDictation(
    (text) => {
      const el = field.current;
      const state = useApp.getState();
      const current = composerText(state, key);
      const { value, caret } = insertTranscript(
        current,
        text,
        el?.selectionStart ?? current.length,
        el?.selectionEnd ?? current.length,
      );
      update(value);
      requestAnimationFrame(() => {
        const after = field.current;
        if (!after) return;
        after.focus();
        after.setSelectionRange(caret, caret);
      });
    },
    !offline,
    host ? null : home || null,
  );
  // A message walked back into the field puts the caret at its end, so ↓ comes forward again at once.
  const recall = (text: string) => {
    update(text);
    requestAnimationFrame(() => {
      const el = field.current;
      if (el) el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  const change = (fn: (e: ComposeExtras) => ComposeExtras) => {
    if (queuedEdit) setQueuedEditExtras(key, queuedEdit, fn);
    else if (editing) patchEdit({ extras: fn(useApp.getState().editing[key]?.extras ?? emptyExtras) });
    else if (!useApp.getState().editing[key]) setExtras(key, fn);
  };
  const attach = (more: Attachment[]) => {
    if (more.length) change((e) => ({ ...e, attachments: [...e.attachments, ...more] }));
  };
  // A picture WebKitGTK keeps to the native clipboard (Linux): the shell reads it as the PNG an
  // attachment carries, and a harness that does not take images refuses it as it does a dropped one.
  const pasteFromClipboard = async () => {
    let image: ImageFile | null;
    try {
      image = await clipboardImage();
    } catch (error) {
      toast(`Could not paste the image: ${error instanceof Error ? error.message : String(error)}`, "error");
      return;
    }
    if (!image) return;
    if (!images) {
      toast(`${harnessName} does not take images`, "info");
      return;
    }
    attach([{ id: localId("image"), kind: "image", ...image }]);
  };

  // Files dropped on the app window arrive as paths from the shell.
  const dropped = useRef<(paths: string[]) => void>(() => undefined);
  dropped.current = (paths) => void attachmentsFromPaths(paths, images, harnessName).then(attach);
  useEffect(() => {
    let stop: (() => void) | undefined;
    let live = true;
    void onFileDrop((event) => {
      // A drag over the sidebar is a folder becoming a project there, and one over a question's
      // form goes with its answer: neither is the composer's attachment.
      const elsewhere =
        document.querySelector("[data-project-icon-editor]") ||
        overFolderDrop(event.position) ||
        overQuestionDrop(event.position);
      setDropping(event.type === "over" && !elsewhere);
      if (event.type === "drop" && event.paths.length && !elsewhere) dropped.current(event.paths);
    }).then((unlisten) => {
      if (live) stop = unlisten;
      else unlisten();
    });
    return () => {
      live = false;
      stop?.();
    };
  }, []);

  const redirect = redirectFor(thread?.permissions[0], running);
  const requestId = redirect?.request.rpcId;
  const drafting = !queuedEdit && !editing && (!!draft.trim() || hasExtras(extras));
  const [guard, setGuard] = useState({
    key,
    requestId,
    drafting,
    phase: "ready" as "ready" | "hold" | "confirm",
  });
  if (key !== guard.key || requestId !== guard.requestId || drafting !== guard.drafting) {
    const hold =
      key === guard.key &&
      guard.drafting &&
      drafting &&
      requestId !== undefined &&
      requestId !== guard.requestId;
    setGuard({ key, requestId, drafting, phase: hold ? "hold" : "ready" });
  }
  // A suggested next prompt (lib/nextPrompt.ts): ghost text in an empty field after a completed
  // turn, when Settings › Chat turns it on. Typing hides it, Tab puts it in the field to edit,
  // Escape dismisses it for that turn. It is never sent on its own.
  const [, setDismissedNext] = useState(0);
  // Read on each render, so turning the setting on shows it as soon as the chat is back.
  const nextPrompt = nextPromptEnabled() ? nextPromptFor(thread) : null;
  const suggestion =
    nextPrompt &&
    !nextPromptDismissed(nextPrompt.key) &&
    !draft &&
    !hasExtras(extras) &&
    !queuedEdit &&
    !editing &&
    !offline
      ? nextPrompt
      : null;
  const suggestionHint = useId();
  const acceptSuggestion = () => {
    if (!suggestion) return;
    history.current = null;
    update(suggestion.text);
    setCaret(suggestion.text.length);
    field.current?.focus();
  };
  const dismissSuggestion = () => {
    if (!suggestion) return;
    dismissNextPrompt(suggestion.key);
    setDismissedNext((n) => n + 1);
  };
  const showShortcuts = () => {
    update("");
    openComposerHelp();
  };
  const openIssueReport = () => {
    if (editing) cancelEdit(key);
    else update("");
    setReportOpen(true);
  };
  const startTriage = () => {
    if (editing) cancelEdit(key);
    else if (thread) update("");
    void triageIssueWithAgent(thread?.id);
  };
  const [actionPulse, setActionPulse] = useState(0);
  const pulseAction = () => setActionPulse((n) => n + 1);
  const sendEdit = async (text: string, report?: boolean) => {
    if ((await submitEdit(key)) && report) setDismissed(text);
  };
  const send = (steer: boolean) => {
    if (blocked) return;
    if (!queuedEdit && !extras.command && draft.trim().toLowerCase() === "/help") {
      showShortcuts();
      return;
    }
    if (!queuedEdit && !extras.command && draft.trim().toLowerCase() === "/report") {
      openIssueReport();
      return;
    }
    if (!queuedEdit && !extras.command && draft.trim().toLowerCase() === "/triage") {
      startTriage();
      return;
    }
    if (offline) return;
    // ⏎ on a queued message being edited saves it in the queue: nothing is sent.
    if (queuedEdit) {
      saveQueuedEdit(key, queueEditMissing);
      field.current?.focus();
      return;
    }
    const live = useApp.getState();
    const edit = live.editing[key];
    if (edit?.itemId !== editing?.itemId || live.queuedEdits[key]) return;
    if (edit) {
      void sendEdit(edit.text, draftAction(edit.text, edit.extras)?.report);
      return;
    }
    const text = live.drafts[key] ?? "";
    const sentExtras = live.extras[key] ?? emptyExtras;
    if (!text.trim() && !hasExtras(sentExtras) && !(steer && running)) return;
    const action = draftAction(text, sentExtras);
    if (action) {
      if (sentExtras.command) change((e) => ({ ...e, command: undefined }));
      else update("");
      void submit(action.name);
      return;
    }
    // A message sent while an approval waits declines it: the message says what to do instead.
    if (redirect && (text.trim() || hasExtras(sentExtras)))
      answerPermission(redirect.request, redirect.decline);
    update("");
    change(() => emptyExtras);
    history.current = null;
    // The field comes back empty in a breath: the message has left for the transcript, not blinked.
    fadeClearedField(fieldBox.current);
    // The live background answers with a wave from the composer (lib/backdrop/events.ts).
    fieldBeat("send", fieldBox.current);
    pulseAction();
    const sending = steer ? steerOrSubmit(text, sentExtras) : submit(text, sentExtras);
    void sending.then((sent) => {
      // A thread that could not start keeps the message for another try.
      const current = useApp.getState();
      if (!sent && !current.drafts[key] && !hasExtras(current.extras[key] ?? emptyExtras)) {
        // Set the draft directly: the pastes were never moved, and putting the text back must not
        // move them now (the extras are restored with it).
        setDraft(key, text);
        change(() => sentExtras);
      }
    });
  };

  // Schedule what is in the field for a time the user picked: it leaves the field as a sent message
  // would, into the card over the composer. A thread that is busy when its time comes queues it.
  const schedule = (due: number) => {
    if (!thread) return;
    const scheduled = scheduleMessage(thread.id, draft, extras, due);
    if ("refused" in scheduled) {
      if (scheduled.refused === "threads") setSendLater(false);
      // The field keeps the message and its attachments: nothing is scheduled without them.
      toast(
        scheduled.refused === "offline"
          ? "Not connected: the message was not scheduled."
          : scheduleRefusalText(scheduled.refused),
        "error",
      );
      return;
    }
    setSendLater(false);
    update("");
    change(() => emptyExtras);
    fadeClearedField(fieldBox.current);
  };

  const reference = (path: string) => {
    if (!at) return;
    // The drawer offers what this folder's picks pointed at last, first, next time it opens.
    noteRecentFile(cwdForFiles, path);
    const next = insertRef(draft, at, path);
    update(next.text);
    placeAfterToken(next.caret);
  };

  const complete = (command: SlashCommand, run: boolean) => {
    if (!slash) return;
    // A leading command keeps its path. A command the app answers itself (a picker, a new
    // thread) runs at once, arguments or not; one that wants arguments becomes the token in
    // front of the field.
    if (slash.start === 0 && slash.start + 1 + slash.query.length === draft.length) {
      if (command.action === "composer_help") {
        showShortcuts();
      } else if (command.action === "issue_report") {
        openIssueReport();
      } else if (command.action === "triage_issue") {
        startTriage();
      } else if (
        run &&
        !queuedEdit &&
        !offline &&
        command.action !== "skill" &&
        (!command.takesArguments || command.action !== "execute")
      ) {
        const message = commandSubmission(command, editing?.extras);
        if (editing) {
          patchEdit(message);
          void sendEdit(message.text, command.report);
        } else {
          update("");
          void submit(message.text, message.extras);
        }
      } else {
        change((e) => ({ ...e, command }));
        update("");
      }
      return;
    }
    // Anywhere else the token is text: `/name ` is written where the caret was, as `@` is
    // (the harness reads a slash command only at the start of a prompt).
    const next = insertCommand(draft, slash, command.name);
    update(next.text);
    placeAfterToken(next.caret);
  };

  const addMention = (mention: Mention) => {
    const found = mention.kind === "thread" ? hash : at;
    if (!found) return;
    const next = insertMention(draft, found, mention);
    update(next.text);
    // The id travels with the message, kept beside the text: two threads may share a title, and
    // the draft's own words say only the title (state/compose.ts `Mention`).
    change((e) => ({ ...e, mentions: [...(e.mentions ?? []), mention] }));
    placeAfterToken(next.caret);
  };

  // A group's keyword is written at the token, so the drawer stays open on that group and the next
  // word is what is looked for in it.
  const narrow = (scope: MentionScope) => {
    if (!at) return;
    const next = insertKeyword(draft, at, scope);
    update(next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => field.current?.setSelectionRange(next.caret, next.caret));
  };

  // Accepting a row: `Enter` runs a command the app answers itself, as it always has; the arrows'
  // own keys only ever write a token.
  const accept = (entry: DrawerEntry, run: boolean) => {
    switch (entry.kind) {
      case "emoji": {
        if (!emoji) return;
        const after = draft.slice(emoji.end);
        const inserted = entry.glyph + (after ? "" : " ");
        const caret = emoji.start + inserted.length;
        update(draft.slice(0, emoji.start) + inserted + after);
        setCaret(caret);
        setSelectionEnd(caret);
        requestAnimationFrame(() => field.current?.setSelectionRange(caret, caret));
        return;
      }
      case "command":
        complete(entry.command, run);
        return;
      case "file":
        reference(entry.path);
        return;
      case "keyword":
        // Narrowing keeps the drawer open: the next word is what is looked for in that group.
        narrow(entry.scope);
        return;
      case "agent":
        // The token is the harness and model, one word the agent can act on; the message spells out
        // the effort beside it (state/compose.ts `mentionText`).
        addMention({
          kind: "agent",
          harness: entry.agent.harness,
          model: entry.agent.model,
          effort: entry.agent.effort,
          token: entry.agent.token,
        });
        return;
      case "machine":
        addMention({ kind: "machine", id: entry.machine.id, name: entry.machine.name });
        return;
      case "thread":
        addMention({ kind: "thread", id: entry.thread.id, title: entry.thread.title });
        return;
    }
  };

  const onChange = (text: string) => {
    // `/name ` typed out becomes the token too, as in the SwiftUI app.
    const typed = /^(\/\S+) (.*)$/s.exec(text);
    const command = typed && !extras.command ? commands.find((c) => c.name === typed[1]) : undefined;
    if (
      typed &&
      command &&
      (command.takesArguments ||
        command.action === "skill" ||
        (command.action === "execute" && !typed[2]?.trim()))
    ) {
      change((e) => ({ ...e, command }));
      update(command.takesArguments || command.action === "skill" ? (typed[2] ?? "") : "");
    } else {
      update(text);
    }
    setDismissed(null);
  };

  const onPaste = (e: React.ClipboardEvent) => {
    if (standaloneCommand) return;
    // A picture comes as a file, as an item, or not at all: macOS fills `files`, WebKitGTK on Linux
    // can list it only as an item, and sometimes keeps it to the native clipboard (lib/paste.ts,
    // lib/native.ts).
    const files = pastedImages(e.clipboardData);
    if (files.length) {
      e.preventDefault();
      void attachmentsFromFiles(files, images, harnessName).then(attach);
      return;
    }
    // A long block (a log, a file, a stack trace) would turn the draft into a wall of text and the
    // card into a tower: it becomes a chip above the field, and goes back into the message where the
    // caret was when it is sent. A selection is taken by the paste, as it would be in the field.
    const text = e.clipboardData.getData("text/plain");
    if (isLongPaste(text)) {
      e.preventDefault();
      const at = field.current?.selectionStart ?? draft.length;
      const end = field.current?.selectionEnd ?? at;
      if (end > at) update(`${draft.slice(0, at)}${draft.slice(end)}`);
      attach([{ id: localId("paste"), kind: "text", text, at }]);
      return;
    }
    // A pasted link stays where it was pasted, as text; the sent message shows it as a chip.
    if (text) return;
    // The web view saw nothing to paste, which is how a copied screenshot reaches Linux: the shell
    // reads the picture from the native clipboard instead. Nothing there either leaves the paste
    // empty, as it would have been.
    e.preventDefault();
    void pasteFromClipboard();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // An IME's Enter (keyCode 229) belongs to the field: it commits a candidate. Taking it would
    // complete a command or send a draft that was still being written.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    // A completion menu keeps Tab and Escape; an open popover keeps its Escape.
    const onSuggestion = suggestion ? suggestionKeyAction(e, picks.length > 0 || !!drawer) : null;
    if (onSuggestion === "accept") {
      e.preventDefault();
      acceptSuggestion();
      return;
    }
    if (onSuggestion === "dismiss" && !overlayOpen()) {
      e.preventDefault();
      dismissSuggestion();
      return;
    }
    if (drawer) {
      if (picks.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        setSelected((i) => (i + (e.key === "ArrowDown" ? 1 : picks.length - 1)) % picks.length);
        return;
      }
      if ((e.key === "Tab" && picks.length) || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        if (!drawerRef.current || (e.key === "Enter" && (e.repeat || primaryModifier(e) || e.altKey))) return;
        const pick = picks[selected] ?? picks[0];
        if (!pick) return;
        if (pick.kind === "more") expand(pick.section);
        else if (pick.kind === "less") collapse(pick.section);
        else accept(pick.entry, e.key === "Enter");
        return;
      }
    }
    // An open drawer takes the Escape even when nothing matches it: it is what the reader sees.
    if (drawer && e.key === "Escape") {
      e.preventDefault();
      setDismissed(draft);
      return;
    }
    const el = field.current;
    if (el && e.key === "Backspace" && el.selectionStart === 0 && el.selectionEnd === 0) {
      // ⌫ at the start takes back the last chip: a link, then the command (as text).
      if (extras.links.length) {
        e.preventDefault();
        change((x) => ({ ...x, links: x.links.slice(0, -1) }));
        return;
      }
      if (extras.command) {
        e.preventDefault();
        const name = extras.command.name;
        change((x) => ({ ...x, command: undefined }));
        update(`${name}${draft ? ` ${draft}` : ""}`);
        return;
      }
    }
    if (el && e.key === "Enter" && !primaryModifier(e) && !e.altKey && !offline) {
      const edit = enterEdit(el.value, el.selectionStart, el.selectionEnd, e.shiftKey);
      if (edit) {
        e.preventDefault();
        editField(el, [edit], edit.caret);
        return;
      }
    }
    if (el && e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey && !offline && !tabMovesFocus()) {
      const edits = indentEdits(el.value, el.selectionStart, el.selectionEnd, e.shiftKey);
      if (edits) {
        e.preventDefault();
        editField(el, edits);
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      // A held Enter sends one message, not one a frame.
      if (e.repeat) return;
      if (guard.phase === "hold") {
        setGuard({ ...guard, phase: "confirm" });
        return;
      }
      send(primaryModifier(e));
      return;
    }
    if (!el) return;
    const navigation = composerNavigation(e, !!queuedEdit, running);
    if (e.key === "Escape") {
      if (overlayOpen() || e.repeat) return;
      if (navigation === "clear" && !editing && (draft || hasExtras(extras))) {
        e.preventDefault();
        history.current = null;
        setDraft(key, "");
        setExtras(key, () => emptyExtras);
        setCaret(0);
        return;
      }
      if (navigation === "cancelQueue") {
        e.preventDefault();
        cancelQueuedEdit(key);
        return;
      }
      if (navigation === "stop") {
        e.preventDefault();
        if (escapeStop(stopArmedAt, Date.now()) === "stop") {
          disarmStop();
          pulseAction();
          void cancel(thread?.id);
        } else {
          armStop();
        }
      }
      return;
    }
    if ((navigation === "queue" || navigation === "history") && !hasExtras(extras) && thread && !queuedEdit) {
      if (el.selectionStart !== el.selectionEnd) return;
      // The first and last line, not the first and last character: a recalled message keeps ↑ and ↓
      // walking from its own ends, and a draft of several lines still moves its caret line by line.
      const atFirst = !el.value.slice(0, el.selectionStart).includes("\n");
      const atLast = !el.value.slice(el.selectionStart).includes("\n");
      const live = useApp.getState().threads[thread.id] ?? thread;
      const walking = history.current;
      if (e.key === "ArrowUp") {
        if (!atFirst) return;
        if (draft && (!walking || navigation === "queue")) return;
        if (navigation === "queue") {
          const queued = [...live.queue].reverse().find((q) => !q.link && !q.wake);
          if (queued) {
            e.preventDefault();
            startQueuedEdit(thread.id, queued.id);
          }
          return;
        }
        const sent = sentMessages(live.items ?? thread.items);
        if (!sent.length) return;
        e.preventDefault();
        const index = walking ? Math.min(walking.index + 1, sent.length - 1) : 0;
        history.current = { draft: walking?.draft ?? draft, index };
        recall(sent[sent.length - 1 - index]!);
        return;
      }
      if (!walking || !atLast) return;
      e.preventDefault();
      if (walking.index === 0) {
        history.current = null;
        recall(walking.draft);
        return;
      }
      const sent = sentMessages(live.items ?? thread.items);
      const index = walking.index - 1;
      history.current = { draft: walking.draft, index };
      recall(sent[sent.length - 1 - index] ?? walking.draft);
    }
  };

  const chooseFiles = () => {
    void pickFiles(cwd).then((paths) => {
      if (paths === null) fileInput.current?.click();
      else void attachmentsFromPaths(paths, images, harnessName).then(attach);
    });
  };

  const declines = !blocked && !queuedEdit && canSend && redirect;
  const queueEditAction = queueEditMissing ? "Add as a new queued message" : "Save the queued message";
  const placeholder = offline
    ? "Messaging paused"
    : queuedEdit
      ? queueEditAction
      : extras.command
        ? extras.command.description || "Arguments…"
        : redirect
          ? redirect.placeholder
          : running
            ? decision?.action === "steer"
              ? `⏎ to queue · ${formatBinding("mod+enter")} to steer`
              : decision?.action === "interruptRestart"
                ? `⏎ to queue · ${formatBinding("mod+enter")} to stop and send now`
                : "Queue a follow-up…"
            : "Ask anything…";

  // The drawer over the box: the commands `/` is looking for, the threads `#` is, or the agents and
  // files `@` is. A token that matches nothing still opens it and says so, where the field is about
  // to be typed in. It rises from the box's top edge, so it never covers the line being typed on.
  const drawerLabel =
    drawer === "emoji"
      ? "Emoji"
      : drawer === "commands"
        ? "Commands"
        : hash
          ? "Threads"
          : "Agents, machines and files";
  // What the drawer says when nothing answers what is typed, by what was asked for.
  const emptyText =
    drawer === "commands"
      ? "No matching command."
      : scope === "agents"
        ? "No agents match."
        : scope === "threads"
          ? "No threads match."
          : scope === "files"
            ? "No matching files or folders."
            : scope === "machines"
              ? "No machines match."
              : "No matches. Use # to search threads.";

  const stackedTokens =
    (extras.links.length > 0 || draft.includes("\n") || draft.length > 48) &&
    (!!extras.command || extras.links.length > 0);

  const suggestions = !blocked && drawer && (
    <Suspense fallback={null}>
      <ComposerDrawer
        drawerRef={drawerRef}
        aboveRequests={!!drawerAnchor}
        drawerLabel={drawerLabel}
        anyRows={anyRows}
        emptyText={emptyText}
        drawerRows={drawerRows}
        drawerQuery={drawerQuery}
        selected={selected}
        setSelected={setSelected}
        expand={expand}
        collapse={collapse}
        complete={complete}
        reference={reference}
        accept={accept}
      />
    </Suspense>
  );

  return (
    <div
      role="region"
      aria-label="Message input"
      data-focus-area="composer"
      className={cx("rc-composer-shell relative @container/composer", className)}
    >
      {thread && <QueuedAnnouncer threadId={thread.id} />}
      {/* The box: the field and how it is sent. The drawer tucks under its top, the tray under its
          foot, so the three read as one floating surface over the transcript. */}
      <div className="relative">
        {drawerAnchor ? createPortal(suggestions, drawerAnchor) : suggestions}
        <div
          className={cx(
            // The field's own card: solid, one step off the pane, with a hairline. Focus steps the
            // fill; there is no ring or colour. Its radius is its own, larger step (index.css). A draft
            // that gains or loses a line grows the card over 150ms instead of jumping; the
            // transcript, pinned to its end, follows it up.
            "rc-composer relative z-10 flex flex-col gap-1.5",
            dropping && "outline-2 outline-accent outline-dashed",
          )}
          // Where a message sent from here comes from: its row in the transcript rises out of this
          // edge (lib/sendFlight.ts).
          data-rc-composer=""
          onMouseDown={(e) => {
            if (e.button === 0 && pressFocusesField(e.target as Element, e.currentTarget)) {
              e.preventDefault();
              field.current?.focus();
            }
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDropping(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
          }}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            setDropping(false);
            void attachmentsFromFiles([...e.dataTransfer.files], images, harnessName).then(attach);
          }}
        >
          {dropping && (
            <div
              role="status"
              className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-2xl bg-bg/90"
            >
              <span className="flex items-center gap-2 font-medium text-accent text-body">
                <Paperclip size={18} className="rc-icon-pop" />
                Drop files to attach
              </span>
            </div>
          )}
          {queuedEdit && (
            // A queued message is edited here, not in an input of its own: its text, command, links
            // and attachments are the composer's while it is open, and ⏎ saves them where it waits.
            <NoticeStrip
              icon={<Pencil size={14} className="text-accent" />}
              title={queueEditMissing ? "Queued message is gone" : "Editing queued message"}
              hint={queueEditMissing ? "⏎ to queue it again" : undefined}
            >
              <Pill quiet size="sm" onClick={() => cancelQueuedEdit(key)}>
                {queueEditMissing ? "Discard" : "Cancel"}
              </Pill>
            </NoticeStrip>
          )}
          {editing && (
            <NoticeStrip
              icon={<Pencil size={14} className="text-accent" />}
              title="Editing message"
              hint={waiting ? "Resend when this turn ends" : undefined}
            >
              <Pill quiet size="sm" onClick={() => cancelEdit(key)}>
                Cancel
              </Pill>
            </NoticeStrip>
          )}
          {declines && (
            <DeclineNotice
              redirect={declines}
              confirm={guard.phase === "confirm"}
              waiting={thread?.permissions.filter((p) => !p.question).length ?? 0}
            />
          )}
          {extras.attachments.length > 0 && (
            <AttachmentStrip
              attachments={extras.attachments}
              onRemove={(id) =>
                change((e) => ({ ...e, attachments: e.attachments.filter((a) => a.id !== id) }))
              }
            />
          )}
          {/* The field and what reads in front of it. The chip and the links drop the field's own 6px
              of padding so they sit on its first line box, not above it. Every text row in the card
              starts at the same 16px (`px-4`); the tray is inset 8px (`px-2`) because its round
              controls carry a few px of their own, which puts their icons on the same edge. */}
          <div
            className={cx(
              "flex min-w-0 flex-wrap items-start gap-x-1.5 gap-y-1 px-4",
              // Pictures above already carry their own band and padding: the field then sits close
              // under them, while a field with nothing above it keeps the card's own air.
              extras.attachments.length > 0 ? "pt-1" : "pt-3",
            )}
          >
            {extras.command && (
              // One line of the field's own height (23px), so the command and its argument read
              // as one entry: the same leading keeps their baselines together.
              <Tooltip
                label={
                  extras.command.action === "skill"
                    ? `Skill · ${extras.command.description}`
                    : extras.command.description
                }
              >
                <span
                  className={cx(
                    "flex h-[23px] shrink-0 items-center gap-1 rounded-full bg-accent/12 pl-2 pr-1 font-medium font-mono text-caption text-accent leading-[23px] rc-in",
                    !stackedTokens && "mt-1.5",
                  )}
                >
                  {extras.command.action === "skill" && <Sparkles size={12} aria-hidden />}
                  <span>{extras.command.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${extras.command.name}`}
                    onClick={() => {
                      change((e) => ({ ...e, command: undefined }));
                      field.current?.focus();
                    }}
                    className="flex size-4 items-center justify-center rounded-full text-accent/70 hover:bg-accent/15 hover:text-accent"
                  >
                    <X size={10} strokeWidth={2.5} />
                  </button>
                </span>
              </Tooltip>
            )}
            {extras.links.map((url) => (
              // The field's own 6px of top padding: the chip takes the first line box's height
              // (`variant="token"`), so it sits on that line rather than above it.
              <Suspense key={url} fallback={<span className="text-fg-muted">Link…</span>}>
                <LinkChip
                  url={url}
                  variant="token"
                  className={cx("rc-in", !stackedTokens && "mt-1.5")}
                  onRemove={() => change((e) => ({ ...e, links: e.links.filter((l) => l !== url) }))}
                />
              </Suspense>
            ))}
            <div
              ref={fieldBox}
              className={cx("relative min-w-[160px] flex-1", stackedTokens ? "basis-full" : "basis-[160px]")}
            >
              <ComposerField
                field={field}
                draftKey={`${key}\n${queuedEdit ?? editing?.itemId ?? ""}`}
                value={draft}
                mentions={extras.mentions}
                readOnly={blocked || offline || standaloneCommand}
                placeholder={
                  blocked
                    ? "Waiting for your response…"
                    : standaloneCommand
                      ? undefined
                      : suggestion
                        ? `${suggestion.text}  ⇥`
                        : placeholder
                }
                describedBy={suggestion ? suggestionHint : undefined}
                onChange={(value, start, end) => {
                  const afterToken = tokenEnd.current;
                  tokenEnd.current = null;
                  if (doublesTokenSpace(draft, value, afterToken)) {
                    const at = afterToken ?? 0;
                    requestAnimationFrame(() => field.current?.setSelectionRange(at, at));
                    return false;
                  }
                  history.current = null;
                  setCaret(start);
                  setSelectionEnd(end);
                  onChange(value);
                  return true;
                }}
                onSelect={(start, end) => {
                  setCaret(start);
                  setSelectionEnd(end);
                }}
                onBlur={() => setSelectionEnd(null)}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
              />
              {suggestion && (
                <span id={suggestionHint} className="sr-only">
                  Suggestion: {suggestion.text} Press Tab to insert, Escape to dismiss.
                </span>
              )}
            </div>
          </div>
          {/* The card's own row: the clip that adds to the message at one end; the model beside send at
              the other. Where the thread works and what it may do are the plain line under the card
              (index.css `.rc-composer-footer`). No divider: the field's own air separates them. */}
          {!offline && <MicrophoneNotice dictation={dictation} />}
          <div className="rc-composer-tray flex items-center gap-1 px-2 pb-2">
            <PlusMenu
              onAttach={chooseFiles}
              onPasteImage={images ? attach : undefined}
              attachLabel={images ? "Attach Files or Images…" : "Attach Files…"}
              onSendLater={() => setSendLater(true)}
              sendLaterDisabled={
                !thread ||
                status !== "ready" ||
                !!queuedEdit ||
                !!editing ||
                (!draft.trim() && !hasExtras(extras))
              }
              sendLaterTip={
                !thread
                  ? "Open a thread first"
                  : status !== "ready"
                    ? "Not connected"
                    : queuedEdit
                      ? "Finish editing the queued message first"
                      : editing
                        ? "Finish editing the sent message first"
                        : "Write a message first"
              }
              cwd={cwd}
            />
            <Tooltip label="Composer shortcuts">
              <button
                type="button"
                aria-label="Composer shortcuts"
                className="flex size-8 shrink-0 rc-icon-button text-fg-muted hover:bg-fill hover:text-fg"
                onClick={openComposerHelp}
              >
                <CircleHelp size={16} />
              </button>
            </Tooltip>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = "";
                void attachmentsFromFiles(files, images, harnessName).then(attach);
              }}
            />
            <span className="flex-1" />
            <div className="flex min-w-0 items-center gap-1.5 [&>:not(:has([aria-label=Model]))]:shrink-0">
              <ModelPicker
                thread={thread}
                className={stopArmedAt !== null ? "@max-md/composer:hidden" : undefined}
              />
              {thread && <ThreadPermissionChip threadId={thread.id} compact={compact} />}
              {!offline && <DictationButton dictation={dictation} />}
              <div className="ml-1 flex shrink-0 items-center gap-1.5">
                {running && stopArmedAt !== null && <StopConfirmHint />}
                <ComposerPrimaryActions
                  action={
                    blocked
                      ? "send"
                      : primaryAction({
                          editingQueued: !!queuedEdit,
                          running,
                          stopping,
                          canSend: starting ? false : canSend,
                        })
                  }
                  sendLabel={declines ? declines.tip : undefined}
                  sendDisabled={
                    blocked || !canSend || offline || status !== "ready" || (!thread && !projectCwd)
                  }
                  saveLabel={queueEditAction}
                  saveDisabled={offline || !isLoaded(thread) || (queueEditMissing && !canSend)}
                  savesAsNew={queueEditMissing}
                  stopping={stopping}
                  stopBlocked={starting ? null : cancelReason}
                  feedbackNonce={actionPulse}
                  onSend={() => send(false)}
                  onStop={() => {
                    disarmStop();
                    pulseAction();
                    void cancel(thread?.id);
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      </div>
      {!thread && <ComposerStrip cwd={cwd} host={host} draft={draft} compact={compact} />}
      {reportOpen && (
        <Suspense fallback={null}>
          <IssueReportDialog
            open={reportOpen}
            onOpenChange={setReportOpen}
            harness={thread ? harness?.name : undefined}
            threadId={thread?.id}
          />
        </Suspense>
      )}
      {thread && sendLater && (
        <Suspense fallback={null}>
          <SendLaterDialog
            open={sendLater}
            onOpenChange={setSendLater}
            preview={scheduledSummary(draft, extras)}
            onSchedule={schedule}
          />
        </Suspense>
      )}
    </div>
  );
}, sameComposer);
