import { groupRelatedThread } from "./threadFolders";
// Sending from the composer: submitting, forking, quoting and side chats, steering a running turn,
// and the queue of messages that wait for it. Split out of state/store.ts; the state these write
// still lives in the app store.

import { type JsonObject, obj, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { threadLink } from "../lib/deepLinks";
import { noteAction } from "../lib/freezeActions";
import { inheritedModeOf, permissionModeOf, setPermissionMode } from "./approvals";
import { noteTyping } from "./autoCompactRun";
import {
  type ComposeExtras,
  carriesExtras,
  composedText,
  emptyExtras,
  hasExtras,
  promptBlocks,
  sentAttachments,
} from "./compose";
import { selectOption } from "./harness";
import { setNewThreadChoice } from "./harnessActions";
import { answerStatusLocally, linkSteered, queuedLinkDropped } from "./host";
import { newThreadAccountOn } from "./logins";
import { parseDelivered } from "./orchestration";
import { effectiveMode } from "./permissions";
import { startQueuedPrompt } from "./promptRun";
import { type PreparedPullBranch, parsePullBranch } from "./pullThread";
import {
  nextQueued,
  QUEUE_REASON,
  type QueueReason,
  type SendDecision,
  type SteeringCapabilities,
  sendDecision,
  type TurnState,
} from "./queue";
import type { QueuedEdit } from "./queuedEditDrafts";
import { allowAgentRename, parseRename, renamePrompt, takeAgentRename } from "./renameCommand";
import {
  type AppState,
  advertisedCommands,
  cancel,
  commandsFor,
  connectionForThread,
  createSession,
  createThread,
  engine,
  errorText,
  flushDrafts,
  harnessesOn,
  isReportCommand,
  newThreadChoice,
  peekThread,
  projectThreadChoice,
  refreshSessions,
  runPrompt,
  saveDrafts,
  selectThread,
  setDraft,
  setSwitcher,
  startNewThread,
  threadOffline,
  toast,
  updateThread,
  useApp,
  wakeOnWrite,
} from "./store";
import {
  appendSteer,
  confirmSteer,
  departQueued,
  dropDeparted,
  isLoaded,
  isRunning,
  localId,
  messagesAfter,
  newQueuedPromptId,
  type QueuedPrompt,
  type ThreadState,
  withdrawSteer,
} from "./thread";
import { askConfirm, cancelEdit, canRewind, renameThread, rewindTo } from "./threadActions";
import { isRemoteThread, LOCAL_HOST, splitThreadKey, threadKey } from "./threadKeys";
import { sessionById, unsettleThreads } from "./threadStatus";

// Read through `useApp` at call time: store.ts imports this module, so `useApp` is not defined yet
// while this one loads.
const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

/** The harness a thread runs on, or a new thread would start on. */
export function threadHarness(thread?: ThreadState) {
  const s = get();
  // A thread's harness is the one its own machine lists; a new thread's is the one the computer
  // **Run on** names (docs/desktop.md › Several machines).
  const snapshot = harnessesOn(s, thread ? splitThreadKey(thread.id).host : s.newThreadHost);
  const id = thread
    ? (thread.harness?.id ?? "rustcode")
    : (s.newThread?.harness ?? snapshot?.default.harness);
  return snapshot?.harnesses.find((h) => h.id === id);
}

/** Whether the thread's harness takes image blocks. */
export function acceptsImages(thread?: ThreadState): boolean {
  const caps = thread?.harness?.capabilities ?? threadHarness(thread)?.capabilities;
  if (caps && !(threadHarness(thread)?.builtin ?? false)) return caps.images;
  return get().agent?.promptImages ?? true;
}

/** ⏎: send, or queue behind a running turn. False when no thread could start (the draft stays). */
/**
 * Commands the app answers itself, by the action the engine advertises with
 * each one (`_meta.rustcode.action`): nothing goes to the engine as a prompt.
 * Returns whether the command was one of them.
 */
export function runCommandAction(text: string, from: string | null): boolean {
  const s = get();
  const command = commandsFor(s, from).find((c) => c.name === text);
  if (!command || command.action === "execute") return false;
  const thread = from ? s.threads[from] : undefined;
  switch (command.action) {
    case "new_session": {
      // A fresh thread on the same project, harness, model and effort, selected and empty; in a
      // new thread it keeps the folder and the choice already made there.
      const choice = newThreadChoice(s);
      const model = thread ? selectOption(thread.configOptions, "model")?.current : choice?.model;
      const effort = thread ? selectOption(thread.configOptions, "effort")?.current : choice?.effort;
      const harness =
        thread?.harness?.id ?? (from ? s.sessions.find((x) => x.id === from)?.harness : choice?.harness);
      // `/new` in a thread starts on that thread's computer, in its folder, even before it is
      // open; in a new thread, on the current Run on.
      const listed = from ? s.sessions.find((x) => x.id === from) : undefined;
      startNewThread(
        thread?.cwd ?? listed?.cwd ?? (from ? undefined : s.projectCwd),
        from ? splitThreadKey(from).host : s.newThreadHost,
      );
      if (harness) setNewThreadChoice({ harness, model: model ?? null, effort: effort ?? null });
      return true;
    }
    case "model_picker":
      set({ modelPickerAsk: { toggle: false } });
      return true;
    case "session_picker":
      setSwitcher(true);
      return true;
    case "copy_response": {
      const reply = [...(thread?.items ?? [])].reverse().find((i) => i.kind === "assistant");
      if (reply?.kind === "assistant" && reply.text.trim()) {
        void navigator.clipboard.writeText(reply.text).then(
          () => void toast("Copied the last reply", "success"),
          (error) => void toast(`Could not copy: ${errorText(error)}`, "error"),
        );
      } else toast("There is no reply to copy yet");
      return true;
    }
    default:
      return false;
  }
}

export function draftAction(text: string, extras: ComposeExtras) {
  const name = extras.command?.name ?? text.trim();
  if (!name.startsWith("/") || extras.command?.action === "skill") return;
  return commandsFor(get(), get().selectedId).find(
    (c) => c.name === name && c.action !== "skill" && (c.report || c.action !== "execute"),
  );
}

const sendingEdits = new Set<string>();

export async function submitEdit(id: string, confirmed = false) {
  const edit = get().editing[id];
  if (!edit || get().selectedId !== id || sendingEdits.has(id)) return false;
  const { command, attachments, links } = edit.extras;
  const action = command?.name ?? edit.text.trim();
  if (draftAction(edit.text, edit.extras)?.report) {
    const thread = get().threads[id];
    if (!thread) return false;
    if (isRunning(thread)) {
      toast("Wait for the turn to finish before opening a report.");
      return false;
    }
    return submit(action);
  }
  if ((attachments.length || links.length) && action.startsWith("/") && runCommandAction(action, id)) {
    const editing = get().editing;
    const kept = command ? { extras: { ...edit.extras, command: undefined } } : { text: "" };
    if (editing[id] === edit) set({ editing: { ...editing, [id]: { ...edit, ...kept } } });
    return true;
  }
  sendingEdits.add(id);
  try {
    const sent = await submit(edit.text, edit.extras, edit, confirmed);
    if (sent && get().editing[id] === edit) cancelEdit(id);
    return sent;
  } finally {
    sendingEdits.delete(id);
  }
}

export async function submit(
  text: string,
  extras: ComposeExtras = emptyExtras,
  edit?: AppState["editing"][string],
  confirmed = false,
): Promise<boolean> {
  // A worktree still setting up owns the new-thread screen: sending again must not make a second.
  noteAction("send");
  const trimmed = text.trim();
  if (!trimmed && !hasExtras(extras)) return false;
  // A command the app answers itself, typed alone or left as a bare token.
  if (hasExtras(extras)) {
    const action = draftAction(trimmed, extras);
    if (action) return submit(action.name);
  } else if (runCommandAction(trimmed, get().selectedId)) return true;
  const rename = hasExtras(extras) ? null : parseRename(trimmed);
  if (rename) {
    const open = get().selectedId;
    if (!open) {
      toast("Start the thread first, then /rename it.", "info");
      return false;
    }
    if (rename.title) return renameThread(open, rename.title, { user: true });
    text = "/rename";
  }
  let id = get().selectedId;
  // The thread is made for this message, so the new-thread screen already draws its row: it must not
  // fly in again when the thread takes the screen over (lib/sendFlight.ts).
  const madeHere = !id;
  let setupStartedAt: number | undefined;
  try {
    if (!id) {
      const creating = createThread(text, extras);
      const setup = get().pendingSetup;
      const setupId = setup?.id;
      setupStartedAt = setup?.startedAt;
      const started = await creating;
      // A setup that failed keeps the message and its attachments on the thread's own bubble, with
      // Retry: the field stays clear rather than holding a second copy. One that could not start at
      // all (another is still going) leaves the draft in the composer, as it was.
      if (!started) {
        const s = get();
        return !!(s.pendingSetup?.id === setupId ? s.pendingSetup : s.backgroundSetups[setupId ?? ""])
          ?.failure;
      }
      id = started;
    }
  } catch (error) {
    toast(`Could not start the thread: ${errorText(error)}`, "error");
    return false;
  }
  const thread = get().threads[id];
  if (!thread) return false;
  if (trimmed === "/cancel" && !hasExtras(extras)) {
    await cancel(id);
    return true;
  }
  // `/status` with delegates lists them locally; a harness `/status` report still opens its panel.
  if (!hasExtras(extras) && edit?.original === undefined) {
    const report = isReportCommand(id, trimmed, extras);
    if (answerStatusLocally(id, trimmed, !report) && !report) return true;
  }
  if (edit?.original !== undefined) {
    if (!canRewind(thread)) return false;
    const later = messagesAfter(thread, edit.itemId);
    if (later > 0 && !confirmed) {
      askConfirm({
        title: "Send the edited message?",
        message: `The thread goes back to the message you edited; ${later === 1 ? "the message after it and its reply" : `the ${later} messages after it and their replies`} will be removed.`,
        action: "Send",
        destructive: true,
        run: () => {
          if (get().editing[id!] === edit) void submitEdit(id!, true);
        },
      });
      return false;
    }
    if (!(await rewindTo(id, edit.itemId, edit.original))) return false;
    const current = get().editing[id];
    if (current?.itemId === edit.itemId && current !== edit)
      set({ editing: { ...get().editing, [id]: { ...current, original: undefined } } });
    unsettleThreads([id], { quiet: true });
    void runPrompt(id, text, extras);
    return true;
  }
  return sendToThread(id, text, extras, madeHere, setupStartedAt);
}

export function sendToThread(
  id: string,
  text: string,
  extras: ComposeExtras,
  madeHere = false,
  setupStartedAt?: number,
) {
  const thread = get().threads[id];
  if (!thread) return false;
  const trimmed = text.trim();
  if (trimmed !== "/fork" || hasExtras(extras)) {
    unsettleThreads([id], { quiet: true });
    // Its message may wait behind the running turn: the thread comes back all the same.
    wakeOnWrite(id);
  }
  if (isRunning(thread)) {
    noteAction("queue");
    updateThread(id, (t) => ({
      ...t,
      queue: [
        ...t.queue,
        // The text as it was written: a paste's offset is an offset in it, and the row composes the
        // two when it draws and when the turn runs (`composedText`).
        {
          id: newQueuedPromptId(),
          text,
          extras: carriesExtras(extras) ? extras : undefined,
          queuedAt: Date.now(),
        },
      ],
    }));
    return true;
  }
  if (trimmed === "/fork" && !hasExtras(extras)) {
    void forkThread(id);
    return true;
  }
  // Messages a stopped turn held keep their place: a new one goes behind them and Resumes the queue,
  // so nothing the user wrote is skipped or reordered.
  if (thread.queue.length) {
    updateThread(id, (t) => ({
      ...t,
      queue: [
        ...t.queue,
        {
          id: newQueuedPromptId(),
          text,
          extras: carriesExtras(extras) ? extras : undefined,
          queuedAt: Date.now(),
        },
      ],
    }));
    void resumeQueue(id);
    return true;
  }
  void runPrompt(id, text, extras, { alreadyShown: madeHere, startedAt: setupStartedAt });
  return true;
}

/**
 * Forks `id` into a new thread via `_rustcode/session/fork` (native fork when supported,
 * portable context handoff otherwise), optionally truncated at `upToUserTurn`. Falls back
 * to `/fork` on older engines that predate `_rustcode/session/fork`.
 */
export async function forkThread(id: string, upToUserTurn?: number): Promise<void> {
  const conn = connectionForThread(id);
  if (!conn || threadOffline(id)) {
    toast("Cannot fork while the thread's machine is offline.", "error");
    return;
  }
  const { host, id: rawId } = splitThreadKey(id);
  if (get().agent?.fork) {
    try {
      const answer = obj(
        await conn.request(
          Method.sessionFork,
          {
            sessionId: rawId,
            ...(upToUserTurn !== undefined ? { upToUserTurn } : {}),
          },
          60_000,
        ),
      );
      const newRawId = str(answer?.sessionId);
      if (!newRawId) {
        toast("Could not fork the thread.", "error");
        return;
      }
      const forkedKey = threadKey(host, newRawId);
      await refreshSessions();
      const source = sessionById(get(), id);
      if (source) groupRelatedThread(source, forkedKey);
      const title = str(answer?.title) || sessionById(get(), forkedKey)?.title || "a new thread";
      toast(`Forked into "${title}"`, "success", {
        action: { label: "Open", openOnClick: true, run: () => selectThread(forkedKey) },
      });
    } catch (error) {
      toast(`Could not fork the thread: ${errorText(error)}`, "error");
    }
    return;
  }
  const before = new Set(get().sessions.map((x) => x.id));
  await runPrompt(id, "/fork");
  await refreshSessions();
  const fork = get().sessions.find((x) => !before.has(x.id));
  if (!fork) return;
  const source = sessionById(get(), id);
  if (source && fork.parent?.id === id) groupRelatedThread(source, fork.id);
  toast(`Forked into "${fork.title || "a new thread"}"`, "success", {
    action: { label: "Open", openOnClick: true, run: () => selectThread(fork.id) },
  });
}

/** The text of a message as a quote: every line behind `> `, ready to be followed by a question. */
export function quoteMessage(text: string, preserveWhitespace = false): string {
  const lines = (preserveWhitespace ? text : text.trim()).split("\n");
  return `${lines.map((line) => (line ? `> ${line}` : ">")).join("\n")}\n\n`;
}

/**
 * "Ask in a side chat": a new thread beside `parentId` on the same harness, model, effort and
 * folder (never a new worktree), whose composer starts with `message` quoted. It opens in the
 * panel's Thread tab so the parent stays on screen; closing the panel keeps the thread, and the
 * sidebar and the parent's transcript list it. The engine records the parent (relationship
 * `side_chat`) in the new thread's own metadata.
 */
export async function openSideChat(
  parentId: string,
  message: string,
  { fromSelection = false }: { fromSelection?: boolean } = {},
): Promise<string | undefined> {
  const parent = get().threads[parentId];
  if (!parent || !message.trim()) return undefined;
  // An engine that predates the relationship ignores it and would list the side chat as a delegate.
  if (!get().agent?.lineage) {
    toast("Side chats need a newer RustCode engine. Update RustCode and restart.", "error");
    return undefined;
  }
  const choice = (configId: string) => parent.configOptions.find((o) => o.id === configId)?.current;
  const title = sessionById(get(), parentId)?.title || parent.title;
  try {
    const id = await createSession({
      // The folder the parent runs in, its worktree included: a side chat reads the same files.
      host: splitThreadKey(parentId).host,
      cwd: parent.cwd,
      harness: parent.harness?.id,
      account: parent.harness?.account,
      model: choice("model") ?? null,
      effort: choice("effort") ?? null,
      parent: parentId,
      relationship: "side_chat",
      title: title ? `Side chat: ${title}` : "Side chat",
    });
    // Never broader than the thread it was asked from, as for a delegate (state/permissions.ts).
    setPermissionMode(id, effectiveMode(permissionModeOf(get(), parentId), inheritedModeOf(get(), parentId)));
    setDraft(
      id,
      quoteMessage(message, fromSelection) +
        (fromSelection ? `[Source thread](${threadLink(parentId)})\n\n` : ""),
    );
    peekThread(id);
    return id;
  } catch (error) {
    toast(`Could not open a side chat: ${error instanceof Error ? error.message : String(error)}`, "error");
    return undefined;
  }
}

/**
 * "Work on this in a thread" (issue 3727): a worktree thread on pull request `number`'s head branch
 * (`_rustcode/pulls/branch` fetches it, a fork's too), with `message` in its composer to read and
 * edit before sending, and the pull request linked so new checks and comments wake it. Runs on the
 * harness a new thread in `cwd` would. `message` is written from the branch the engine prepared, so
 * it names the branch's real name and what a push does (issue 3743); a worktree that already has the
 * branch is where the thread starts, rather than a second one. Answers the thread's id, or undefined
 * after a toast.
 */
export async function startPullThread(
  cwd: string,
  pull: { number: number; title: string; url?: string },
  message: (branch: PreparedPullBranch) => string,
): Promise<string | undefined> {
  const s = get();
  try {
    const answer = obj(
      await engine().request("_rustcode/pulls/branch", { cwd, number: pull.number }, 180_000),
    );
    const branch = parsePullBranch(answer?.branch);
    if (!branch)
      throw new Error(str(obj(answer?.error)?.message) ?? "The pull request's branch could not be fetched.");
    const choice =
      projectThreadChoice(s, cwd) ??
      newThreadChoice({
        newThread: s.newThread,
        harnesses: s.harnesses,
        remoteHarnesses: s.remoteHarnesses,
        newThreadHost: LOCAL_HOST,
        projectCwd: cwd,
      });
    const harness = harnessesOn(s, LOCAL_HOST)?.harnesses.find((h) => h.id === choice?.harness);
    const id = await createSession({
      cwd: branch.worktree ?? cwd,
      harness: choice?.harness,
      account: newThreadAccountOn(harness, s.newThreadAccount, s.signedOutLogins),
      model: choice?.model,
      effort: choice?.effort,
      ...(branch.worktree ? {} : { worktree: { repo: cwd, branch: branch.branch, title: pull.title } }),
      select: true,
      title: `#${pull.number} ${pull.title}`.slice(0, 80),
    });
    const note = branch.note;
    setDraft(id, message(branch));
    const repo = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\//.exec(pull.url ?? "")?.[1];
    const worktreeCwd = get().threads[id]?.cwd ?? cwd;
    void engine()
      .request(
        "_rustcode/pulls/watch/start",
        {
          sessionId: splitThreadKey(id).id,
          cwd: worktreeCwd,
          number: pull.number,
          ...(repo ? { repo } : {}),
          link: true,
        },
        60_000,
      )
      .catch(() => {});
    if (note) toast(note, "info", { persist: true });
    return id;
  } catch (error) {
    toast(`Could not open #${pull.number} in a thread: ${errorText(error)}`, "error");
    return undefined;
  }
}

/** Add a side-chat answer to its parent's editable draft. */
export function sendSideChatToParent(id: string, answer: string): boolean {
  const parent = sessionById(get(), id)?.parent;
  if (parent?.relationship !== "side_chat" || !parent.id || !answer.trim()) return false;
  const draft = get().drafts[parent.id] ?? "";
  setDraft(parent.id, draft ? `${draft}\n\n${answer}` : answer);
  toast("Added to the main thread draft", "success");
  return true;
}

/**
 * ⌘⏎: hand the running turn a message to read after its current step, else send. What it does is
 * `sendDecision`'s answer for this message, the same one the composer's hint and the queued row's
 * Send now read, so nothing here disagrees with what the app says it will do.
 */
export async function steerOrSubmit(text: string, extras: ComposeExtras = emptyExtras): Promise<boolean> {
  const id = get().selectedId;
  const thread = id ? get().threads[id] : undefined;
  const trimmed = text.trim();
  if (!id || !isRunning(thread) || !get().agent?.steer) return submit(text, extras);
  // Nothing typed and nothing attached: take what waits first, by the row's own rule.
  if (!trimmed && !hasExtras(extras)) {
    const next = thread.queue[0];
    if (next) return sendQueuedNow(id, next.id);
    return submit(text, extras);
  }
  unsettleThreads([id], { quiet: true });
  // A steer or a queued row leaves no turn of its own behind to read the snooze: it is the user
  // writing in the thread, so the thread comes back here (`submit` does the same).
  wakeOnWrite(id);
  const verdict = sendDecisionFor(thread, extras);
  if (verdict.action === "interruptRestart") return restartWith(id, text, extras);
  if (verdict.action === "queue") return queueMessage(id, text, extras, verdict.reason);
  const outcome = await steerInto(id, text, extras);
  if (outcome === "steered") return true;
  if (outcome === "refused" && !isRunning(get().threads[id])) {
    return submit(text, extras);
  }
  return queueMessage(id, text, extras, outcome === "unreachable" ? "offline" : "refused");
}

/** A message that does not steer waits for the next turn, saying why it waits. */
async function queueMessage(
  id: string,
  text: string,
  extras: ComposeExtras,
  reason: QueueReason,
): Promise<boolean> {
  if (carriesExtras(extras)) {
    // Submitted rather than parked, so the chips and the ids a mention stands for go with it.
    const sent = await submit(text, extras);
    if (sent) toast(QUEUE_REASON[reason]);
    return sent;
  }
  noteAction("queue");
  updateThread(id, (t) => ({
    ...t,
    queue: [...t.queue, { id: newQueuedPromptId(), text, queuedAt: Date.now() }],
  }));
  toast(QUEUE_REASON[reason]);
  return true;
}

/**
 * Stop the running turn and send this message in its place: what `sendDecision` answers for a
 * harness that takes neither a steer nor the queue. The message goes to the head of the queue for
 * the stop to land, and a turn this stopped runs it on (`thread.ts` `finishTurn` keeps the queue
 * for Resume otherwise).
 */
async function restartWith(id: string, text: string, extras: ComposeExtras): Promise<boolean> {
  updateThread(id, (t) => ({
    ...t,
    queue: [
      {
        id: newQueuedPromptId(),
        text,
        extras: carriesExtras(extras) ? extras : undefined,
        restart: true,
        queuedAt: Date.now(),
      },
      ...t.queue,
    ],
  }));
  await cancel(id);
  return true;
}

/** The steering record of the harness a thread runs on: the snapshot's is the fresher of the two. */
export function steeringOf(thread?: ThreadState): SteeringCapabilities {
  const own = thread?.harness?.capabilities.steering;
  const fresh = threadHarness(thread)?.capabilities.steering;
  if (!own)
    return (
      fresh ?? {
        live: false,
        attachments: false,
        while_awaiting_user: true,
        interrupt_restart: true,
        queue: true,
      }
    );
  if (!fresh) return own;
  // A harness that learned to steer after this thread started is `live` in the snapshot only.
  return {
    ...own,
    live: own.live || fresh.live,
    attachments: own.attachments || fresh.attachments,
  };
}

/** What the thread's turn is doing, for the one send rule. */
export function turnState(thread?: ThreadState): TurnState {
  return {
    running: isRunning(thread),
    awaitingUser: (thread?.permissions.length ?? 0) > 0,
  };
}

/** What sending `extras` to this thread now would do: steer, queue (with the reason), or restart. */
export function sendDecisionFor(
  thread: ThreadState | undefined,
  extras: ComposeExtras | undefined,
): SendDecision {
  return sendDecision(extras, steeringOf(thread), turnState(thread));
}

/**
 * Hands the running turn a message to read after its current step (`_rustcode/steer`). False when the
 * engine will not take one now. Exported for the wake a busy parent gets for a child's question
 * (state/host.ts `sendWake`), which is sent by the same rule as a typed message.
 */
export async function steer(
  id: string,
  text: string,
  extras?: ComposeExtras,
  sender?: string,
  link?: string,
): Promise<boolean> {
  return (await steerInto(id, text, extras, sender, link)) === "steered";
}

/**
 * What became of a steer: the turn took it, refused it, or the thread's machine could not be
 * reached (not connected, or the line dropped or went quiet while the steer was on its way).
 */
type SteerOutcome = "steered" | "refused" | "unreachable";

const LOCAL_STEER_TIMEOUT_MS = 12_000;
const REMOTE_STEER_TIMEOUT_MS = 20_000;

async function steerInto(
  id: string,
  text: string,
  extras?: ComposeExtras,
  sender?: string,
  link?: string,
): Promise<SteerOutcome> {
  noteAction("steer");
  const thread = get().threads[id];
  const conn = connectionForThread(id);
  if (!conn || threadOffline(id)) return "unreachable";
  // What the turn reads: the typed text with its command, links and long pastes in place.
  const full = composedText(text, extras ?? emptyExtras);
  const conditions = {
    images: acceptsImages(thread),
    builtin: threadHarness(thread)?.builtin ?? true,
  };
  const prompt =
    extras && (extras.attachments.length || extras.command?.action === "skill")
      ? promptBlocks(text, extras, {
          images: conditions.images,
          builtin: conditions.builtin,
          cwd: thread?.cwd ?? "",
          advertised: advertisedCommands(get(), id),
        })
      : undefined;
  const rename = !sender && !carriesExtras(extras) && renamePrompt(full) !== full;
  if (rename) allowAgentRename(id);
  const rowId = localId("user");
  updateThread(id, (t) => appendSteer(t, full, Date.now(), extras && sentAttachments(extras), rowId, true));
  let outcome: SteerOutcome;
  try {
    const sessionId = splitThreadKey(id).id;
    const result = (await conn.request(
      Method.steer,
      {
        sessionId,
        text: rename ? renamePrompt(full) : full,
        ...(prompt ? { prompt } : {}),
        ...(sender && parseDelivered(text)
          ? {
              _meta: {
                rustcode: {
                  origin: {
                    kind: "agent",
                    threads: [
                      {
                        sessionId: sender,
                        title: parseDelivered(text)?.title ?? "",
                        ...(link ? { linkId: link } : {}),
                      },
                    ],
                  },
                },
              },
            }
          : {}),
      },
      isRemoteThread(id) ? REMOTE_STEER_TIMEOUT_MS : LOCAL_STEER_TIMEOUT_MS,
    )) as JsonObject | null;
    outcome = result?.accepted === true ? "steered" : "refused";
  } catch {
    outcome = "unreachable";
  }
  if (rename && outcome !== "steered") takeAgentRename(id);
  updateThread(id, (t) => (outcome === "steered" ? confirmSteer(t, rowId) : withdrawSteer(t, rowId)));
  return outcome;
}

/**
 * Send now: steer a queued message into the running turn, by the same rule ⌘⏎ follows. One the rule
 * refuses stays queued and says why; one the engine refuses stays queued too.
 */
export async function sendQueuedNow(id: string, queuedId: string): Promise<boolean> {
  const thread = get().threads[id];
  const item = thread?.queue.find((q) => q.id === queuedId);
  if (!item || !thread || item.steering) return false;
  if (item.dispatchPending) {
    toast("Resume checks if this message was delivered.");
    return false;
  }
  const verdict = sendDecisionFor(thread, item.extras);
  if (verdict.action === "queue") {
    toast(QUEUE_REASON[verdict.reason]);
    return false;
  }
  unsettleThreads([id], { quiet: true });
  if (verdict.action === "interruptRestart") {
    removeQueued(id, queuedId);
    return restartWith(id, item.text, item.extras ?? emptyExtras);
  }
  updateThread(id, (t) => ({
    ...t,
    queue: t.queue.map((q) => (q.id === queuedId ? { ...q, steering: true } : q)),
  }));
  let outcome: SteerOutcome;
  try {
    outcome = await steerInto(id, item.text, item.extras, item.from, item.link);
  } catch {
    outcome = "unreachable";
  }
  if (outcome === "steered") {
    removeQueued(id, queuedId);
    glideAway(id, item);
    linkSteered(id, item.link, item.text);
    const after = get().threads[id];
    if (after && nextQueued(after.queue, after)) void startQueuedPrompt(id);
    return true;
  }
  updateThread(id, (t) => ({
    ...t,
    queue: t.queue.map((q) => (q.id === queuedId ? { ...q, steering: undefined } : q)),
  }));
  if (outcome === "refused" && !isRunning(get().threads[id])) {
    return resumeQueue(id);
  }
  toast(QUEUE_REASON[outcome === "unreachable" ? "offline" : "refused"]);
  return false;
}

/** How long a queued row takes to leave the stack, gliding up toward the transcript (index.css). */
const STEER_GLIDE_MS = 240;

/**
 * A queued row a steer took keeps the stack's place while it glides out, so the row itself leaves
 * instead of vanishing from under the reader; it is dropped once the glide is over.
 */
function glideAway(id: string, item: QueuedPrompt) {
  updateThread(id, (t) => departQueued(t, item));
  setTimeout(() => updateThread(id, (t) => dropDeparted(t, item.id)), STEER_GLIDE_MS);
}

/**
 * Resume: the first message a stopped or failed turn held starts a turn of its own. The rest follow
 * it, each when the turn before completes; a new message sent meanwhile waits behind them.
 */
export function resumeQueue(id: string): Promise<boolean> {
  return startQueuedPrompt(id, true);
}

/**
 * Open a queued message in the composer (its pencil, or ↑ at the start of an empty one). The item
 * stays where it waits, marked as being edited, and whatever the composer held comes back when the
 * edit ends. A message another thread sent cannot be edited: sending it again would lose its link.
 */
export function startQueuedEdit(id: string, queuedId: string): boolean {
  const state = get();
  const item = state.threads[id]?.queue.find((q) => q.id === queuedId);
  if (!item || item.link || item.wake || item.dispatchPending || item.steering) return false;
  const open = state.queuedEdits[id];
  if (state.editing[id] || (open && open.queuedId !== queuedId)) {
    toast("Save or cancel the current edit first");
    return false;
  }
  if (!open) writeQueuedEdit(id, { queuedId, text: item.text, extras: item.extras ?? emptyExtras });
  return true;
}

function writeQueuedEdit(id: string, edit: QueuedEdit) {
  const { [id]: _previous, ...other } = get().queuedEdits;
  set({ queuedEdits: { ...other, [id]: edit } });
  noteTyping(id);
  saveDrafts();
}

export function setQueuedEditText(id: string, queuedId: string, text: string) {
  const edit = get().queuedEdits[id];
  if (edit?.queuedId === queuedId && edit.text !== text) writeQueuedEdit(id, { ...edit, text });
}

export function setQueuedEditExtras(
  id: string,
  queuedId: string,
  change: (extras: ComposeExtras) => ComposeExtras,
) {
  const edit = get().queuedEdits[id];
  if (edit?.queuedId === queuedId) writeQueuedEdit(id, { ...edit, extras: change(edit.extras) });
}

export function saveQueuedEdit(id: string, asNew = false): boolean {
  const state = get();
  const edit = state.queuedEdits[id];
  const thread = state.threads[id];
  if (!edit || !isLoaded(thread)) return false;
  const original = thread.queue.find((item) => item.id === edit.queuedId);
  if (original?.dispatchPending || original?.steering) {
    toast(
      original.steering
        ? "This message is already being steered."
        : "Check delivery before changing this queued message.",
    );
    return false;
  }
  if (original) {
    updateQueued(id, edit.queuedId, edit.text, edit.extras);
  } else {
    if (!asNew || (!edit.text.trim() && !hasExtras(edit.extras))) return false;
    updateThread(id, (t) => ({
      ...t,
      queueHeld: t.queueHeld || !isRunning(t),
      queue: [...t.queue, { id: newQueuedPromptId(), text: edit.text, extras: edit.extras }],
    }));
  }
  return cancelQueuedEdit(id);
}

/** Esc or Cancel: the queued message stays as it was, and the composer gets its own message back. */
export function cancelQueuedEdit(id: string): boolean {
  const { [id]: edit, ...queuedEdits } = get().queuedEdits;
  if (!edit) return false;
  set({ queuedEdits });
  saveDrafts();
  flushDrafts();
  return true;
}

export function removeQueued(id: string, queuedId: string) {
  const link = get().threads[id]?.queue.find((q) => q.id === queuedId)?.link;
  updateThread(id, (t) => ({ ...t, queue: t.queue.filter((q) => q.id !== queuedId) }));
  if (link) queuedLinkDropped(link, id);
}

/** A queued message edited where it waits; its attachments are replaced with the composer's. */
export function updateQueued(id: string, queuedId: string, text: string, extras?: ComposeExtras) {
  const trimmed = text.trim();
  updateThread(id, (t) => {
    const item = t.queue.find((q) => q.id === queuedId);
    if (!item || item.dispatchPending || item.steering) return t;
    const next = extras ?? item.extras;
    // Its attachments stay; one with attachments survives an emptied text. The text is kept as it
    // was written, since a paste is spliced at its offset when the message is composed.
    if (!trimmed && !hasExtras(next)) return { ...t, queue: t.queue.filter((q) => q.id !== queuedId) };
    return {
      ...t,
      queue: t.queue.map((q) => (q.id === queuedId ? { ...q, text, extras: next } : q)),
    };
  });
}

/** Move a queued message one place earlier (-1) or later (1). */
export function moveQueued(id: string, queuedId: string, by: -1 | 1) {
  updateThread(id, (t) => {
    const at = t.queue.findIndex((q) => q.id === queuedId);
    const to = at + by;
    if (
      at < 0 ||
      to < 0 ||
      to >= t.queue.length ||
      t.queue[at]?.dispatchPending ||
      t.queue[to]?.dispatchPending ||
      t.queue[at]?.steering ||
      t.queue[to]?.steering
    )
      return t;
    const queue = t.queue.slice();
    [queue[at], queue[to]] = [queue[to]!, queue[at]!];
    return { ...t, queue };
  });
}
