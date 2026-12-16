import { isLoaded } from "./thread";
// Auto-compaction run by the app: the per-thread timers, the `/compact` turn it sends, and the
// notice that turn leaves behind. The decision is pure (`state/autoCompact.ts`); this file owns the
// clock and the side effects. Split out of state/store.ts; the settings it writes (`autoCompact`,
// `autoCompactOff`) still live in the app store.

import type { SessionUsage } from "../acp/types";
import { delegateParent, Method } from "../acp/types";
import {
  type AutoCompactDecision,
  type AutoCompactInput,
  type AutoCompactMode,
  type AutoCompactSettings,
  autoCompactDecision,
  autoCompactingText,
  autoCompactMark,
  autoCompactPolicy,
  CONTINUE_AFTER_COMPACTION_TEXT,
  clampAutoCompactThreshold,
  shouldContinueAfterCompaction,
  skipWorthLogging,
} from "./autoCompact";
import { emptyExtras, hasExtras } from "./compose";
import { linksOf } from "./host";
import { isActive } from "./orchestration";
import {
  type AppState,
  cancel,
  commandsFor,
  connectionForThread,
  harnessOf,
  runPrompt,
  STORAGE,
  sessionById,
  statusOf,
  store,
  type TurnOutcome,
  updateThread,
  useApp,
} from "./store";
import { isRunning, localId, settleCompaction, type ThreadState } from "./thread";
import { splitThreadKey } from "./threadKeys";

// Read through `useApp` at call time: store.ts imports this module, so `useApp` is not defined yet
// while this one loads.
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);
const get = () => useApp.getState();

/** How recently a delegate's parent must have worked for it to still count as talking to it. */
const DELEGATE_PARENT_ACTIVE_MS = 10 * 60_000;
/** One timer per thread: the compaction a turn's end scheduled. */
const autoCompactTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Threads that already auto-compacted in this idle period, until the next turn starts. */
const autoCompactedIdle = new Set<string>();
/** The thread an auto-compaction runs in, so its card can say it ran on its own. */
const autoCompactInFlight = new Set<string>();
const autoCompactCardSeen = new Set<string>();
/** A compaction with no card waits this long for the usage that proves it moved. */
const AUTO_COMPACT_USAGE_WAIT_MS = 10_000;
/** Compactions whose notice waits for the post-compaction usage update. */
const autoCompactPendingNotice = new Set<string>();
const autoCompactNoticeTimers = new Set<ReturnType<typeof setTimeout>>();
/** The context before each automatic compaction, for the inspector's before → after. */
const autoCompactBefore = new Map<string, SessionUsage>();

function clearAutoCompactTimer(id: string): boolean {
  const timer = autoCompactTimers.get(id);
  if (timer === undefined) return false;
  clearTimeout(timer);
  autoCompactTimers.delete(id);
  return true;
}

export function setAutoCompactMode(mode: AutoCompactMode) {
  set((s) => ({ autoCompact: { ...s.autoCompact, mode } }));
  store(STORAGE.autoCompact, JSON.stringify(get().autoCompact));
  rescheduleAutoCompact();
}

export function setAutoCompactThreshold(tokens: number) {
  const threshold = clampAutoCompactThreshold(tokens);
  set((s) => ({ autoCompact: { ...s.autoCompact, threshold } }));
  store(STORAGE.autoCompact, JSON.stringify(get().autoCompact));
  rescheduleAutoCompact();
}

/** The thread's menu switch: true turns auto-compaction on for that thread again. */
export function setAutoCompactForThread(id: string, on: boolean) {
  set((s) => {
    const next = { ...s.autoCompactOff };
    if (on) delete next[id];
    else next[id] = true;
    return { autoCompactOff: next };
  });
  store(STORAGE.autoCompactOff, JSON.stringify(get().autoCompactOff));
  if (on) {
    autoCompactedIdle.delete(id);
    scheduleAutoCompact(id);
  } else {
    clearAutoCompactTimer(id);
  }
}

export function autoCompactOffFor(s: Pick<AppState, "autoCompactOff">, id: string): boolean {
  return s.autoCompactOff[id] === true;
}

function autoCompactSettingsFor(s: AppState, id: string): AutoCompactSettings {
  return autoCompactOffFor(s, id) ? { ...s.autoCompact, mode: "off" } : s.autoCompact;
}

function autoCompactPolicyFor(s: AppState, id: string) {
  const harness = harnessOf(s, id);
  const known = s.harnesses?.harnesses.find((h) => h.id === harness);
  return autoCompactPolicy(harness ?? "", known?.kind);
}

/** The threshold the context bar marks for this thread, if rule 1 can run on it. */
export function autoCompactThresholdFor(s: AppState, id: string): number | undefined {
  return autoCompactMark(autoCompactSettingsFor(s, id), autoCompactPolicyFor(s, id));
}

/** Whether the harness runs its own compaction. An ACP agent says so by advertising `/compact`. */
export function canCompact(s: AppState, id: string): boolean {
  const harness = harnessOf(s, id);
  const known = s.harnesses?.harnesses.find((h) => h.id === harness);
  if (!known) return false;
  if (known.builtin || known.kind === "codex") return true;
  // Claude Code takes `/compact` whether or not its agent lists it as a command.
  if (known.id === "claude-code") return true;
  return commandsFor(s, id).some((command) => command.name === "/compact");
}

/** When the thread's last turn ended: where its prompt cache clock starts. */
function lastTurnEndedAt(thread: ThreadState | undefined): number | undefined {
  for (let i = (thread?.items.length ?? 0) - 1; i >= 0; i -= 1) {
    const item = thread!.items[i]!;
    if (item.kind === "turnEnd" && item.at !== undefined) return item.at;
  }
  return undefined;
}

/**
 * Whether the user stopped the thread's last turn, or it failed. The app's own quiet turns leave no
 * footer, so the last `turnEnd` is the last turn the thread ran for its work.
 */
function lastTurnInterrupted(thread: ThreadState | undefined): boolean {
  for (let i = (thread?.items.length ?? 0) - 1; i >= 0; i -= 1) {
    const item = thread!.items[i]!;
    if (item.kind === "turnEnd") return item.outcome !== "completed";
  }
  return false;
}

/**
 * Whether the thread still owes work it started: a delegate that is still working. A thread that
 * finished what it was doing has none, and a compaction is not a reason to hand it another turn. A
 * background command is not: the harness wakes the thread when one ends, and a preview server left
 * running never does.
 */
function workInFlightOn(s: AppState, id: string): boolean {
  return linksOf(s.links, id).driving.some((link) => isActive(link.state));
}

function autoCompactInput(s: AppState, id: string, now: number) {
  const thread = s.threads[id];
  const links = linksOf(s.links, id);
  const parentId = delegateParent(sessionById(s, id)?.parent)?.id;
  const parent = parentId ? s.sessions.find((x) => x.id === parentId) : undefined;
  const delegated = !!parentId || links.drivenBy !== undefined;
  // A delegate is kept only while its orchestrator is still talking to it: a
  // live link, or a parent turn/wake in the last ten minutes. A settled or
  // merely existing parent is not enough.
  const parentActive = parent?.updatedAt !== undefined && now - parent.updatedAt <= DELEGATE_PARENT_ACTIVE_MS;
  const orchestratorTalking = links.drivenBy !== undefined || parentActive;
  return {
    settings: autoCompactSettingsFor(s, id),
    policy: autoCompactPolicyFor(s, id),
    canCompact: canCompact(s, id),
    usedTokens: thread?.usage?.used,
    now,
    idleSince: lastTurnEndedAt(thread),
    status: statusOf(s, id),
    running: isRunning(thread),
    queued: thread?.queue.length ?? 0,
    approvals: (thread?.permissions.length ?? 0) + (thread?.followUpQuestion ? 1 : 0),
    limitWaiting: s.limitWaits[id] !== undefined || s.internetWaits[id] !== undefined,
    snoozed: id in s.snoozed,
    typing: !!s.queuedEdits[id] || !!s.drafts[id]?.trim() || hasExtras(s.extras[id]),
    compactedThisIdle: autoCompactedIdle.has(id),
    delegated,
    orchestratorTalking,
  };
}

/** Whether a compaction among these rows ended in an error, which its turn does not say. */
function compactionFailed(items: ThreadState["items"]): boolean {
  return items.some(
    (item) => item.kind === "notice" && item.id.startsWith("compaction-") && item.tone === "error",
  );
}

/** The last skip told for each thread, so one idle period logs a reason once. */
const loggedSkips = new Map<string, string>();

/** Tell the thread's engine, which keeps the log, why a thread over the threshold was left alone. */
function logSkip(id: string, input: AutoCompactInput, decision: AutoCompactDecision): void {
  const reason = skipWorthLogging(input, decision);
  if (!reason) return;
  const key = `${input.idleSince}:${reason}`;
  if (loggedSkips.get(id) === key) return;
  loggedSkips.set(id, key);
  void connectionForThread(id)
    ?.request(Method.compactionSkipped, {
      sessionId: splitThreadKey(id).id,
      reason,
      used: input.usedTokens ?? 0,
    })
    .catch(() => undefined);
}

/** Whether a usage gauge shows the compaction the app asked for. */
function contextMoved(before: SessionUsage | undefined, after: SessionUsage | undefined): boolean {
  return (
    !!after &&
    (!before ||
      after.used < before.used ||
      (after.context?.compactions ?? 0) > (before.context?.compactions ?? 0))
  );
}

/**
 * The quiet row for a compaction whose harness sends no card (Claude Code).
 * It waits for the usage update that proves the context moved, so it does not
 * race the turn's reply.
 */
function settleAutoCompactNotice(id: string): void {
  if (!autoCompactPendingNotice.has(id)) return;
  autoCompactPendingNotice.delete(id);
  const before = autoCompactBefore.get(id);
  if (autoCompactCardSeen.has(id)) return;
  // The usage never proved it moved: "Compacting context…" must not stay up for ever.
  if (!contextMoved(before, get().threads[id]?.usage)) {
    updateThread(id, (thread) => settleCompaction(thread, null));
    return;
  }
  updateThread(id, (thread) => settleCompaction(thread, compactedNotice()));
}

/** The quiet row an automatic compaction leaves when its harness sent no card. */
function compactedNotice() {
  return {
    kind: "notice",
    id: localId("compaction"),
    text: "Compacted automatically.",
    tone: "info",
    setting: "auto-compact",
  } as const;
}

// A self-request must return to the harness before the current turn can end.
const requestedCompactions = new Map<string, boolean>();
const requestedCompactionsRunning = new Set<string>();

export function requestCompaction(id: string, resume: boolean): boolean {
  if (requestedCompactions.has(id) || requestedCompactionsRunning.has(id) || autoCompactInFlight.has(id))
    return false;
  requestedCompactions.set(id, resume);
  if (!isRunning(get().threads[id])) {
    void runRequestedCompaction(id).catch(() => undefined);
  }
  return true;
}

export async function runRequestedCompaction(id: string): Promise<void> {
  const resume = requestedCompactions.get(id);
  if (resume === undefined || isRunning(get().threads[id]) || get().threads[id]?.followUpQuestion) return;
  requestedCompactions.delete(id);
  requestedCompactionsRunning.add(id);
  clearAutoCompactTimer(id);
  autoCompactedIdle.add(id);
  const itemsBefore = get().threads[id]?.items.length ?? 0;
  const outcome = await runPrompt(id, "/compact", emptyExtras, {
    automatic: true,
    autoCompact: true,
    requestedCompaction: true,
  }).finally(() => requestedCompactionsRunning.delete(id));
  const after = get();
  const thread = after.threads[id];
  const items = thread?.items.slice(itemsBefore) ?? [];
  const failed = compactionFailed(items);
  if (
    resume &&
    outcome === "completed" &&
    !failed &&
    !items.some((item) => item.kind === "turnEnd") &&
    !isRunning(thread) &&
    !thread?.queue.length &&
    !thread?.queueHeld &&
    !after.limitWaits[id] &&
    !after.internetWaits[id] &&
    !after.queuedEdits[id] &&
    !after.drafts[id]?.trim() &&
    !hasExtras(after.extras[id]) &&
    !(id in after.snoozed) &&
    statusOf(after, id) !== "done"
  ) {
    // Starting synchronously reserves the turn before the caller drains the queue.
    void runPrompt(id, CONTINUE_AFTER_COMPACTION_TEXT, emptyExtras, {
      automatic: true,
      continued: true,
    }).catch(() => undefined);
  }
}

/**
 * The requested `/compact` turn itself ended. `runPrompt` goes on to start the thread's queue before it
 * returns, and a turn from that queue may ask for its own compaction.
 */
export function requestedCompactionEnded(id: string): void {
  requestedCompactionsRunning.delete(id);
}

export function cancelRequestedCompaction(id: string): void {
  requestedCompactions.delete(id);
}

/**
 * Start an automatic compaction when the decision allows one. `betweenTurns`: the turn that just
 * ended has a queued message or wake behind it, which runs when the compaction's own turn ends.
 */
function runAutoCompact(id: string, betweenTurns = false): Promise<void> | undefined {
  const s = get();
  const input = autoCompactInput(s, id, Date.now());
  const decision = autoCompactDecision(betweenTurns ? { ...input, queued: 0 } : input);
  logSkip(id, input, decision);
  if (decision.action !== "compact") return undefined;
  autoCompactedIdle.add(id);
  const before = s.threads[id]?.usage;
  if (before) autoCompactBefore.set(id, before);
  autoCompactInFlight.add(id);
  autoCompactCardSeen.delete(id);
  autoCompactPendingNotice.delete(id);
  // What the compaction is about to hold up, read before the app's own turn starts: that turn clears
  // the thread's waiting state (thread.ts `beginQuietTurn`), and a compaction must not lose work.
  const wasWorking = workInFlightOn(s, id);
  const userStopped = lastTurnInterrupted(s.threads[id]);
  // Where the transcript is now: whatever a turn writes after it ran while the compaction did.
  const itemsBefore = s.threads[id]?.items.length ?? 0;
  return (
    runPrompt(id, "/compact", emptyExtras, {
      automatic: true,
      autoCompact: true,
      autoCompactText: autoCompactingText(s.autoCompact.threshold),
    })
      // The compaction's own row is settled whether or not the prompt became a turn.
      .then(
        (outcome) => {
          settleAutoCompactTurn(id, before);
          return outcome;
        },
        () => {
          settleAutoCompactTurn(id, before);
          return "skipped" as TurnOutcome;
        },
      )
      .then((outcome) => {
        const after = get();
        const thread = after.threads[id];
        // A turn that ran since the compaction started: the queue's, which `runPrompt` starts when the
        // compaction's own turn ends. It is the thread's next step already.
        const items = thread?.items.slice(itemsBefore) ?? [];
        const carriedOn = items.some((item) => item.kind === "turnEnd");
        if (
          !shouldContinueAfterCompaction({
            outcome: compactionFailed(items) ? "failed" : outcome,
            // Read before the compaction, and again now: the work it held up must still be owed. A
            // delegate that settled while it ran is carried by its wake, not by a second turn.
            workInFlight: wasWorking && workInFlightOn(after, id),
            running: isRunning(thread),
            queued: thread?.queue.length ?? 0,
            // What the user is composing counts as having the thread back, text or attachments.
            typing: !!after.queuedEdits[id] || !!after.drafts[id]?.trim() || hasExtras(after.extras[id]),
            interrupted: userStopped,
            carriedOn,
            putAway: id in after.snoozed || statusOf(after, id) === "done",
          })
        ) {
          return;
        }
        // The compaction itself is the only turn that ran: the thread carries on with the work it
        // still owed, as its own divider row rather than a message the user typed.
        void runPrompt(id, CONTINUE_AFTER_COMPACTION_TEXT, emptyExtras, {
          automatic: true,
          continued: true,
        }).catch(() => undefined);
      })
      .catch(() => undefined)
  );
}

/**
 * A turn ended above the threshold with the queue's next message about to start: compact first, so a
 * chain of turns carries on with a small context. Returns false when no compaction ran, and the caller
 * starts the next message itself; when one ran, its own turn started the queue.
 */
export async function compactBeforeQueued(id: string): Promise<boolean> {
  const run = runAutoCompact(id, true);
  if (!run) return false;
  await run;
  return true;
}

/**
 * The app's `/compact` turn ended, before `runPrompt` starts the queue behind it: the compaction is
 * settled here, so the next turn does not run as if it were still compacting.
 */
export function autoCompactTurnEnded(id: string): void {
  settleAutoCompactTurn(id, autoCompactBefore.get(id));
}

/**
 * The app's compaction turn ended: its "Compacting context…" row becomes the card (a harness that
 * sends one), the "Compacted automatically" row, or the reason nothing came of it.
 */
function settleAutoCompactTurn(id: string, before: SessionUsage | undefined): void {
  if (!autoCompactInFlight.delete(id)) return;
  if (autoCompactCardSeen.has(id)) {
    autoCompactPendingNotice.delete(id);
    autoCompactCardSeen.delete(id);
    return;
  }
  if (contextMoved(before, get().threads[id]?.usage)) {
    updateThread(id, (thread) => settleCompaction(thread, compactedNotice()));
    return;
  }
  // The harness may send its usage just after the prompt returns: wait for
  // that event, bounded, instead of reading a stale gauge.
  autoCompactPendingNotice.add(id);
  const timer = setTimeout(() => {
    autoCompactNoticeTimers.delete(timer);
    settleAutoCompactNotice(id);
  }, AUTO_COMPACT_USAGE_WAIT_MS);
  autoCompactNoticeTimers.add(timer);
}

/**
 * Look at one thread and set its next auto-compaction timer. Called when a
 * turn ends, a thread opens, a draft changes or the setting does; the decision
 * itself is pure (`state/autoCompact.ts`).
 */
export function scheduleAutoCompact(id: string): void {
  clearAutoCompactTimer(id);
  const s = get();
  if (!isLoaded(s.threads[id])) return;
  const input = autoCompactInput(s, id, Date.now());
  const decision = autoCompactDecision(input);
  logSkip(id, input, decision);
  if (decision.action !== "compact") return;
  autoCompactTimers.set(
    id,
    setTimeout(() => {
      autoCompactTimers.delete(id);
      void runAutoCompact(id);
    }, 0),
  );
}

/** The user typing in a thread ends its idle period: give it back to them. */
export function noteTyping(id: string): void {
  if (!get().threads[id]) return;
  clearAutoCompactTimer(id);
  autoCompactedIdle.add(id);
  // Typing in a thread whose automatic compaction already runs stops it, so
  // the user gets the thread back rather than waiting for a summary.
  if (autoCompactInFlight.has(id)) void cancel(id);
}

/** Start a fresh idle period: the next turn may auto-compact once more. */
export function beginAutoCompactIdle(id: string): void {
  autoCompactedIdle.delete(id);
  autoCompactBefore.delete(id);
}

function rescheduleAutoCompact(): void {
  for (const id of Object.keys(get().threads)) scheduleAutoCompact(id);
}

/** The context an automatic compaction started from, for the inspector's comparison. */
export function autoCompactBeforeUsage(id: string): SessionUsage | undefined {
  return autoCompactBefore.get(id);
}

/** Drop every timer and per-thread record, for tests and when a thread is trashed. */
export function forgetAutoCompact(id?: string): void {
  if (id === undefined) {
    for (const timer of autoCompactTimers.values()) clearTimeout(timer);
    for (const timer of autoCompactNoticeTimers) clearTimeout(timer);
    requestedCompactions.clear();
    requestedCompactionsRunning.clear();
    autoCompactTimers.clear();
    autoCompactNoticeTimers.clear();
    autoCompactedIdle.clear();
    autoCompactInFlight.clear();
    autoCompactCardSeen.clear();
    autoCompactPendingNotice.clear();
    autoCompactBefore.clear();
    loggedSkips.clear();
    return;
  }
  clearAutoCompactTimer(id);
  autoCompactedIdle.delete(id);
  cancelRequestedCompaction(id);
  autoCompactInFlight.delete(id);
  autoCompactCardSeen.delete(id);
  autoCompactPendingNotice.delete(id);
  autoCompactBefore.delete(id);
  loggedSkips.delete(id);
}

/**
 * A compaction card arrived for the thread. When the app's own compaction runs there, the card is
 * that compaction's (so no "Compacted automatically" notice follows) and this returns true.
 */
export function noteCompactionCard(id: string): boolean {
  if (!autoCompactInFlight.has(id)) return false;
  autoCompactCardSeen.add(id);
  autoCompactPendingNotice.delete(id);
  return true;
}
