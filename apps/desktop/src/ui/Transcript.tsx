import { ActivityList } from "./LiveStep";
import { StatusGroupRow } from "./StatusGroupRow";
// The virtualized transcript. Rows are measured as they render; the view
// stays pinned to the bottom while the reply streams unless the reader has
// scrolled up, and a "Latest" button brings them back.

import { useVirtualizer } from "@tanstack/react-virtual";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { modelName, type PermissionRequest } from "../acp/types";
import { type Checkpoint, checkpointsByTurn } from "../acp/v2";
import { followsEnd, type ScrollPlace } from "../lib/followEnd";
import { observeSize } from "../lib/resize";
import { flyInFromComposer, takesFlight } from "../lib/sendFlight";
import { hasTimeline } from "../lib/trace";
import { useSettledState } from "../lib/useSettledState";
import { htmlRenderOf } from "../smartui/htmlRender";
import { checkpointsByMessage } from "../state/attempts";
import { type Branch, branchesOf } from "../state/branches";
import {
  compactLiveSteps,
  foldEnds,
  footerChangeTurns,
  keepUnchangedRows,
  type LiveActivity,
  newestTurnEnd,
  type StatusGroup,
  sameShallow,
  type ToolGroup,
  type TurnChangeLine,
  type TurnFold,
  turnChangeLine,
  turnFoldKey,
  turnItemsByEnd,
  writingRow,
} from "../state/fold";
import { selectOption } from "../state/harness";
import type { Link } from "../state/orchestration";
import { type ChildRequest, useChildRequests } from "../state/pending";
import { isQueuedNotice, queueView, type SteeringCapabilities, type TurnState } from "../state/queue";
import { engineBusy } from "../state/runState";
import {
  RESUME_TEXT,
  rewindCheckpoint,
  shortcutFor,
  spokenTitleOf,
  statusOf,
  steeringOf,
  threadIsRemote,
  turnState,
  useApp,
  useThreadOffline,
} from "../state/store";
import {
  isQuiet,
  isRunning,
  noticeLine,
  type QueuedPrompt,
  startedLinks,
  subagentOf,
  type ThreadState,
  type TranscriptItem,
  type TurnCompletion,
} from "../state/thread";
import {
  cachedFoldedRows,
  cachedIdleTurnItems,
  cachedTurnTitle,
  transcriptBaseModel,
  turnsOpenByDefault,
} from "../state/transcriptModel";
import type { UpdateRun } from "../state/updateRuns";
import { useWaiting, type Waiting } from "../state/waiting";
import { StartedThreadsRow, SubagentGroupRow, SubagentRow } from "./AgentViews";
import { ApprovalRow, ChildRequestCard } from "./AttentionCards";
import { BranchRow } from "./Branches";
import { ChatRecapCard } from "./ChatRecap";
import { StatusReplyRow } from "./DelegateStatus";
import { EarlierAttempts } from "./EarlierAttempts";
import { HtmlRenderRow } from "./HtmlRenderRow";
import { ChevronDown, ChevronUp, RotateCw, Search, X } from "./icons";
import { ArrowDown } from "./iconsExtra";
import { cx, noTextHelpers } from "./primitives";
import { LeavingQueuedRow, QueuedMessageRow, ResumeQueueRow } from "./QueuedMessages";
import { QuoteSelection } from "./QuoteSelection";
import {
  ActivityDetail,
  AssistantRow,
  CompletionCard,
  HandoffRow,
  NoticeRow,
  QuestionRow,
  SwitchRow,
  ThoughtRow,
  ToolGroupRow,
  ToolRow,
  TurnEndRow,
  TurnFoldRow,
  UserRow,
  WaitingRow,
  WakeRow,
  WorkingRow,
} from "./Rows";
import { turnFooterHidden } from "./replyActions";
import { useStuckFold } from "./StuckFold";
import { plainPreview, type RailNode, TimelineRail, type Turn, turnTitle } from "./TimelineRail";
import { TurnChanges } from "./TurnChanges";
import { TurnTrace } from "./TurnTrace";
import { paintMatches, searchable, selecting } from "./transcriptFind";
import {
  estimatedRowHeight,
  flowRow,
  isUserBubble,
  measuredRowHeight,
  rowGap,
  turnFoldHasRule,
} from "./transcriptHeight";
import { useNow, useTurnSettle } from "./transcriptTiming";
import { UpdatesRow } from "./UpdatesRow";

export { estimatedRowHeight, rowGap, turnFoldHasRule } from "./transcriptHeight";

export type Row = {
  key: string;
  item?: TranscriptItem;
  /** How many of the same automatic message this row stands for (`collapseRepeats`). */
  repeats?: number;
  /** The running turn's header; on the moment it ends, `done` holds its check. */
  working?: {
    steps: LiveActivity[];
    stepKey: string;
    expanded: boolean;
    done?: boolean;
    elapsedMs?: number;
    awaitingApproval?: boolean;
  };
  /** Two or more subagents in a row, shown as one. */
  agents?: { items: Extract<TranscriptItem, { kind: "tool" }>[]; open: boolean };
  /** The threads a run of `start_session` calls started, shown as one row or card. */
  threads?: { links: Link[]; open: boolean };
  /** A fork or side chat opened from this thread: its lifecycle line (state/branches.ts). */
  branch?: Branch;
  /** The thread's background work, when no turn of its own runs (state/waiting.ts). */
  waiting?: Waiting;
  /** A request from a thread below this one, at the foot (state/pending.ts). */
  childRequest?: ChildRequest;
  /** Whether this child card is the first on screen, and so takes the keyboard. */
  childKeys?: boolean;
  fold?: TurnFold;
  group?: ToolGroup;
  updates?: UpdateRun;
  inFold?: string;
  /** An approval the thread is waiting on, shown at the call it is about. */
  approval?: PermissionRequest;
  /** Which of the thread's waiting approvals it is, from 1: `2 of 3`. */
  approvalNumber?: number;
  /** A message waiting for the thread, at the end of it. */
  queued?: {
    item: QueuedPrompt;
    index: number;
    count: number;
    held: boolean;
    /** The harness's steering record and the turn's state: the rest of the send rule. */
    steering: SteeringCapabilities;
    turn: TurnState;
    from?: string;
  };
  /** The queue's wake turn, as the one quiet line it waits under (its first line, and the whole text). */
  queueWake?: { line: string; text: string };
  /** A queued app notice (pull request news, a workflow's end): the divider it will be once delivered. */
  queueNotice?: { line: string };
  /** A queued row a steer just took: it is gliding out of the stack on its way to the transcript. */
  leaving?: QueuedPrompt;
  /** Resume, under a queue a stopped or failed turn held. */
  resume?: { threadId: string; count: number };
  /** The chat's recap (ui/ChatRecap.tsx), after the last turn: where the reader comes back in. */
  recap?: true;
  /** Adjacent status dividers folded into one bar (state/fold.ts `groupStatuses`). */
  statusGroup?: StatusGroup;
};

/** The turns the reader opened, by thread: kept while the app runs, so going back keeps them. */
const openFolds = new Map<string, Set<string>>();
const NO_STEPS: Extract<TranscriptItem, { kind: "tool" }>[] = [];
const NO_FOLDS: ReadonlySet<string> = new Set();
const NO_CHECKPOINTS: Record<string, Checkpoint> = {};
const ALL_OPEN: ReadonlySet<string> = { has: () => true } as unknown as ReadonlySet<string>;

// Measured row heights by item id, kept across mounts and threads: reopening a
// thread or scrolling back estimates each row exactly, so the virtualizer does
// not chase estimate errors (each one a re-layout) while pinning to the bottom.
const rowSizes = new Map<string, number>();
const ROW_SIZES_MAX = 20_000;
let lastLaneSize = { width: 0, height: 0 };
function rememberSize(key: string, size: number) {
  if (!rowSizes.has(key) && rowSizes.size >= ROW_SIZES_MAX)
    rowSizes.delete(rowSizes.keys().next().value as string);
  rowSizes.set(key, size);
}

/**
 * The height a row starts at, before it is measured. `hidden` rows (a turn footer that renders
 * nothing) take no room: nothing mounts to measure them, so an estimate above zero would push every
 * row below it down and leave a blank strip at the end of the scroll.
 */

/**
 * What waits at the end of a thread, as rows: the one quiet line a wake turn waits under, each queued
 * message as a bubble (a notice the app queued, such as a pull request's news, as the divider it is
 * once delivered), Resume under a held queue, and the rows a steer just took, still gliding out.
 */
export function queueRows(thread: ThreadState, links: readonly Link[]): Row[] {
  const out: Row[] = [];
  const queue = queueView(thread);
  const waking = thread.queue.find((q) => q.wake);
  if (queue.wake && waking)
    out.push({ key: "queue-wake", queueWake: { line: queue.wake, text: waking.text } });
  const steering = steeringOf(thread);
  const turn = turnState(thread);
  // Notices and messages keep the order they will run in; a notice is a divider line, not a bubble.
  let messageIndex = 0;
  for (const q of thread.queue) {
    if (q.wake) continue;
    if (isQueuedNotice(q)) {
      out.push({ key: `queued-${q.id}`, queueNotice: { line: noticeLine(q.text) } });
      continue;
    }
    out.push({
      key: `queued-${q.id}`,
      queued: {
        item: q,
        index: messageIndex++,
        count: queue.messages.length,
        held: queue.held,
        steering,
        turn,
        from: q.link ? links.find((l) => l.id === q.link)?.orchestratorTitle : undefined,
      },
    });
  }
  if (queue.resumable)
    out.push({ key: "queue-resume", resume: { threadId: thread.id, count: queue.messages.length } });
  // Rows a steer just took keep the stack's place while they glide up toward the transcript.
  for (const item of thread.departing ?? []) out.push({ key: `leaving-${item.id}`, leaving: item });
  return out;
}

/**
 * Rows ride left with the composer when the details card needs the lane's end.
 * The `translate` property, not `transform`: a row's own rise-in animation
 * animates `transform`, and the two must not overwrite each other.
 */
const LANE_MOTION = "transition-[translate] duration-200 ease-snappy";

/** The air above the transcript's first row, under the glass header. */
import { FIRST_ROW_PAD } from "./panelSlot";

export { FIRST_ROW_PAD };

/**
 * How far past the live end the view rests when an earlier attempt sits below it: enough for that
 * attempt's divider and the first lines of the turn it kept to read above the composer.
 */
const ATTEMPT_PEEK = 100;

/** A turn's change line, wherever it draws: the completion card, else the checkpoint chip. */
function ChangeLine({ threadId, line }: { threadId: string; line: TurnChangeLine }) {
  return line.kind === "completion" ? (
    <CompletionCard completion={line.completion} />
  ) : (
    <TurnChanges threadId={threadId} checkpoint={line.checkpoint} />
  );
}

/**
 * A finished turn's footer. Memoised, and handed only what stays the same while another turn
 * streams (its item, its slice of the thread, its change line), so a chunk does not redraw it.
 */
const TurnFooter = memo(function TurnFooter({
  item,
  folded,
  timeInFold,
  threadId,
  reply,
  userTurnIndex,
  completion,
  checkpoint,
  latest,
}: {
  item: Extract<TranscriptItem, { kind: "turnEnd" }>;
  folded: boolean;
  timeInFold: boolean;
  threadId: string;
  reply?: string;
  userTurnIndex?: number;
  completion?: TurnCompletion;
  checkpoint?: Checkpoint;
  latest?: boolean;
}) {
  return (
    <TurnEndRow
      item={item}
      latest={latest}
      folded={folded}
      timeInFold={timeInFold}
      threadId={threadId}
      reply={reply}
      userTurnIndex={userTurnIndex}
      completion={completion}
      changes={checkpoint ? <TurnChanges threadId={threadId} checkpoint={checkpoint} /> : undefined}
    />
  );
});

function TranscriptInner({
  thread,
  bottomInset,
  topInset = 0,
  peek = false,
  fades = false,
  findTrigger = 0,
  active = true,
}: {
  thread: ThreadState;
  /** Room the floating composer stack takes at the foot. */
  bottomInset: number;
  /** Room the glass header takes at the top: the rows scroll under it. */
  topInset?: number;
  /** Shown beside another thread (ui/ThreadPeek.tsx): it reads, and leaves ⌘F and editing to the open thread. */
  peek?: boolean;
  /** Render the top and bottom edge fades inside the scroller so the scrollbar paints above them. */
  fades?: boolean;
  /** Monotonic counter incremented by ChatView on ⌘F so the shortcut works even before Transcript mounts. */
  findTrigger?: number;
  /** False when parked in the warm transcript pool while another thread is shown. */
  active?: boolean;
}) {
  const activeRef = useRef(active);
  activeRef.current = active;
  const wasActive = useRef(active);
  const savedScrollTop = useRef<number | null>(null);
  const seenFindTrigger = useRef(findTrigger);
  const [find, setFind] = useState<{ query: string; index: number } | null>(() =>
    active && findTrigger > 0 ? { query: "", index: 0 } : null,
  );
  const findField = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const lastPlace = useRef<ScrollPlace>({ top: 0, end: 0 });
  const [showLatest, setShowLatest] = useSettledState(false);
  // A paired engine can keep running a prompt this window did not send.
  const remoteBusy = useApp((s) => threadIsRemote(thread.id) && engineBusy(statusOf(s, thread.id)));
  const runningHere = isRunning(thread);
  const hasEnginePhase = !!thread.enginePhase;
  const offline = useThreadOffline(thread.id);
  const running = runningHere || remoteBusy || hasEnginePhase;
  const now = useNow(running && active);
  const { visible, subagentSteps, newDays, turnReply, completions, latestEndId } = useMemo(
    () => transcriptBaseModel(thread.items),
    [thread.items],
  );
  const settlingId = useTurnSettle(thread.id, running, latestEndId);

  // Finished turns fold into one summary row each (state/fold.ts); find opens them all so it can reach every step.
  const [open, setOpen] = useState<ReadonlySet<string>>(() => openFolds.get(thread.id) ?? NO_FOLDS);
  const toggleFold = useCallback(
    (key: string) =>
      setOpen((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        openFolds.set(thread.id, next);
        return next;
      }),
    [thread.id],
  );
  const searching = !!find?.query;
  const detail = useApp((s) => s.activityDetail);
  const shown = useMemo(
    () => (searching ? ALL_OPEN : detail === "detailed" ? turnsOpenByDefault(open) : open),
    [searching, detail, open],
  );
  // The turn that just ended, while its finished header can still hold its check: the latest end
  // is a completed turn and its fold is closed (an open fold already shows the steps).
  const settleEnd = useMemo(() => {
    if (!settlingId || running) return undefined;
    const end = thread.items.find((item) => item.id === settlingId);
    if (end?.kind !== "turnEnd" || end.outcome !== "completed") return undefined;
    return shown.has(turnFoldKey(end.id)) ? undefined : end;
  }, [settlingId, running, thread.items, shown]);
  // The threads this one started, by the call that started them (its book of links).
  const links = useApp((s) => s.links.links);
  // No turn runs, but the threads it started or messaged still work: not finished, not working.
  const wait = useWaiting(thread.id);
  // What the threads below this one wait on: answered here, in the same cards their own chat shows.
  const childRequests = useChildRequests(thread.id);
  // The branches as a string, so a status change elsewhere in the list does not rebuild the rows.
  const branchKey = useApp((s) => JSON.stringify(branchesOf(s.sessions, thread.id)));
  const spokenTitle = useApp((s) => spokenTitleOf(s, thread.id));
  const branches = useMemo<Branch[]>(() => JSON.parse(branchKey), [branchKey]);
  const started = useMemo(
    () =>
      startedLinks(
        visible,
        links.filter((l) => l.orchestrator === thread.id),
      ),
    [visible, links, thread.id],
  );
  // The rows the last render drew: an unchanged row keeps its object, so its memoised component
  // skips a streamed chunk (state/fold.ts keepUnchangedRows).
  const drawnRows = useRef<Row[]>([]);
  const recapOpen = useApp((s) => !peek && s.chatRecaps && !!s.recaps[thread.id]);
  const rows = useMemo<Row[]>(() => {
    const baseGrouped = cachedFoldedRows<Row>(
      thread.items,
      visible,
      running,
      shown,
      detail,
      searching,
      open,
      RESUME_TEXT,
    );
    const grouped: Row[] = settleEnd
      ? baseGrouped.filter(
          (row) => !(settleEnd && "fold" in row && row.fold?.key === turnFoldKey(settleEnd.id)),
        )
      : baseGrouped;
    // Subagents started together read as one row (`3 agents · 2 working`), and so do the
    // threads a run of `start_session` calls started (`2 threads · done`).
    const kindOf = (r?: Row): "agents" | "threads" | undefined => {
      const item = r?.item;
      if (item?.kind !== "tool") return undefined;
      if (subagentOf(item) || subagentSteps.has(item.id)) return "agents";
      return started.has(item.id) ? "threads" : undefined;
    };
    const out: Row[] = [];
    for (let i = 0; i < grouped.length; ) {
      const kind = kindOf(grouped[i]);
      let j = i;
      if (kind) {
        while (j < grouped.length && kindOf(grouped[j]) === kind && grouped[j]!.inFold === grouped[i]!.inFold)
          j++;
      }
      if (kind && j - i >= 2) {
        const key = `${kind}-${grouped[i]!.key}`;
        const items = grouped.slice(i, j).map((r) => r.item as Extract<TranscriptItem, { kind: "tool" }>);
        out.push({
          key,
          inFold: grouped[i]!.inFold,
          ...(kind === "agents"
            ? { agents: { items, open: shown.has(key) } }
            : {
                threads: {
                  links: items.flatMap((item) => started.get(item.id) ?? []),
                  open: shown.has(key),
                },
              }),
        });
        i = j;
        continue;
      }
      const single = kind === "threads" ? started.get(grouped[i]!.item!.id) : undefined;
      if (single) {
        // One started thread is a row of its own, and stays hidden until its thread settles.
        out.push({
          key: grouped[i]!.key,
          inFold: grouped[i]!.inFold,
          threads: { links: [single], open: false },
        });
      } else {
        out.push(grouped[i]!);
      }
      i++;
    }
    // The forks and side chats opened from here, after the turns that were done when they were
    // opened. The history stores no row for them: they come from the threads' recorded parents.
    if (branches.length) {
      const lastEnd = out.findLastIndex((r) => r.item?.kind === "turnEnd");
      const rowsFor = branches.map((branch): Row => ({ key: `branch-${branch.id}`, branch }));
      out.splice(lastEnd < 0 ? out.length : lastEnd + 1, 0, ...rowsFor);
    }
    // A pending approval sits at the call it is about, so what it wants is read where the work
    // stopped; one whose call is not on screen (yet, or folded away) goes to the foot, where it
    // can still be answered.
    const loose: Row[] = [];
    let waiting = 0;
    for (const request of thread.permissions) {
      // A question keeps its form over the composer (its answer is a choice); it leaves a row
      // only once it is answered.
      if (request.question) continue;
      waiting++;
      const at = out.findIndex((r) => r.item?.kind === "tool" && r.item.id === request.toolCallId);
      const row: Row = { key: `approval-${request.rpcId}`, approval: request, approvalNumber: waiting };
      if (at >= 0) out.splice(at + 1, 0, row);
      else loose.push(row);
    }
    out.push(...loose);
    // A quiet turn is the app's own (an automatic compaction): it draws no working line, so the
    // transcript the reader is on does not move for it, and the notice it leaves is the record.
    if ((running && !isQuiet(thread)) || settleEnd) {
      // `Working…` heads the turn, under the message that started it; when the turn just
      // ended, the same row holds a check for a moment instead of vanishing.
      let at = out.length;
      for (let i = out.length - 1; i >= 0; i--) {
        const item = out[i]!.item;
        if (
          (item?.kind === "user" && !item.steered) ||
          (item?.kind === "notice" && item.turnStart === "woken")
        ) {
          at = i + 1;
          break;
        }
      }
      const stepKey = `activity-${out[at - 1]?.key ?? thread.turn?.startedAt}`;
      const expanded = !shown.has(stepKey);
      const steps = running && !searching && detail !== "detailed" ? compactLiveSteps(out, at) : [];
      out.splice(at, 0, {
        key: "working",
        working: {
          steps,
          stepKey,
          expanded,
          done: !running,
          elapsedMs: settleEnd?.elapsedMs,
          awaitingApproval: thread.permissions.length > 0,
        },
      });
    } else if (wait) {
      const delegatesShown = wait.links.some(
        (link) => link.state === "working" || link.state === "needs_user" || link.state === "queued",
      );
      if (!delegatesShown) out.push({ key: "waiting", waiting: wait });
      else if (wait.commands > 0)
        out.push({ key: "waiting", waiting: { links: [], commands: wait.commands } });
    }
    // What a thread below this one asks sits at the foot with the waiting line, oldest first; the
    // first one that can take the keyboard does, so a key never answers another thread's card too.
    const ownKeys = !thread.permissions.length;
    childRequests.forEach((childRequest, i) => {
      out.push({
        key: `child-${childRequest.thread}-${childRequest.request.rpcId}`,
        childRequest,
        childKeys: ownKeys && i === 0,
      });
    });
    // What waits for the thread comes after all of it: its queued messages, the one quiet line a
    // wake turn waits under, and Resume when a stopped or failed turn held them. They scroll with
    // the transcript, and the pinned view follows them like any other row.
    if (recapOpen) out.push({ key: "recap", recap: true });
    out.push(...queueRows(thread, links));
    drawnRows.current = keepUnchangedRows(drawnRows.current, out);
    return drawnRows.current;
  }, [
    visible,
    subagentSteps,
    started,
    links,
    thread,
    running,
    open,
    searching,
    wait,
    childRequests,
    settleEnd,
    branches,
    detail,
    shown,
    recapOpen,
  ]);
  // Footers of folded turns: their time is in the summary row, not repeated. The turn that just
  // finished still counts as folded while its live header holds the place of that summary row.
  const foldedEnds = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) if (row.fold) set.add(row.fold.key.slice("fold-".length));
    if (settleEnd) set.add(settleEnd.id);
    return set;
  }, [rows, settleEnd]);

  // Folded turns that wrote no answer: their summary row says the time, so the footer leaves it out.
  // Only when the header itself carries a time (`TurnFoldRow`): a `turnEnd` without one would
  // otherwise lose it altogether.
  const timeInFold = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows)
      if (row.fold && !row.fold.answered && row.fold.time !== undefined)
        set.add(row.fold.key.slice("fold-".length));
    return set;
  }, [rows]);

  const approvals = thread.permissions.filter((p) => !p.question).length;
  const rewind = useApp((s) => !!s.agent?.rewind) && (thread.harness?.capabilities.rewind ?? true);
  const checkpoints = useApp((s) => s.checkpoints[thread.id]);
  // Each finished turn's checkpoint, for its Changes chip.
  const turnCheckpoints = useMemo(() => {
    if (!checkpoints?.length) return NO_CHECKPOINTS;
    const turns: { id: string; prompt: string; at?: number }[] = [];
    let prompt = "";
    for (const item of thread.items) {
      if (item.kind === "user") prompt = item.text;
      else if (item.kind === "turnEnd") turns.push({ id: item.id, prompt, at: item.at });
    }
    return checkpointsByTurn(turns, checkpoints);
  }, [thread.items, checkpoints]);

  // The turns an earlier rewind abandoned, faded under their divider after the live transcript
  // (ui/EarlierAttempts.tsx): a record of the attempt this thread left, not part of it.
  const attempts = useApp((s) => s.attempts[thread.id]);

  // The newest finished turn keeps its actions and its change line in view; the older ones wait
  // for a hover, and their changes fold away with their steps (state/fold.ts, turnChangeLine).
  const lastEnd = useMemo(() => newestTurnEnd(rows), [rows]);

  // Each finished turn's one change line: the completion card where the harness reported one,
  // else the checkpoint chip. Never both, so a turn shows one set of numbers.
  const changeLines = useMemo(() => {
    const map: Record<string, TurnChangeLine> = {};
    for (const item of thread.items) {
      if (item.kind !== "turnEnd") continue;
      const line = turnChangeLine({
        completion: completions[item.id],
        checkpoint: turnCheckpoints[item.id],
      });
      if (line) map[item.id] = line;
    }
    return map;
  }, [thread.items, completions, turnCheckpoints]);

  // Which turns keep their change line in their own footer: the newest, and one with nothing
  // folded to hold it (state/fold.ts, footerChangeTurns).
  const footerLines = useMemo(() => {
    const ends = thread.items.flatMap((item) => (item.kind === "turnEnd" ? [item.id] : []));
    // A reply-only turn's divider folds nothing away, so its footer keeps the change line.
    const folded = new Set(foldedEnds);
    for (const row of rows)
      if (row.fold && !row.fold.steps) folded.delete(row.fold.key.slice("fold-".length));
    return new Set(footerChangeTurns(ends, { last: lastEnd, folded }));
  }, [thread.items, lastEnd, foldedEnds, rows]);

  // The thread's model names its Trace's model calls (state/thread.ts TurnUsage).
  const model = useMemo(
    () => modelName(selectOption(thread.configOptions, "model")?.current),
    [thread.configOptions],
  );

  // Each finished turn's own rows, for its Trace: everything since the
  // turn before it, so a wake turn (which has no message of its own) comes out
  // whole. The trace keeps only what falls between its start and its end.
  // A finished turn keeps its array, so its memoised footer skips a streamed chunk.
  const drawnTurnItems = useRef<Record<string, TranscriptItem[]>>({});
  const turnItems = useMemo(() => {
    drawnTurnItems.current = running
      ? turnItemsByEnd(thread.items, drawnTurnItems.current, true)
      : cachedIdleTurnItems(thread.items);
    return drawnTurnItems.current;
  }, [thread.items, running]);

  // An older turn with steps draws its change line and its Trace as the last row inside its own
  // fold, so they appear only when that turn is opened.
  const foldChanges = useMemo(() => {
    const map = new Map<number, ReactNode>();
    const ends = foldEnds(rows);
    for (const item of thread.items) {
      if (item.kind !== "turnEnd") continue;
      const at = ends[turnFoldKey(item.id)];
      const line = footerLines.has(item.id) ? undefined : changeLines[item.id];
      const traced = hasTimeline(item);
      if (at === undefined || (!line && !traced)) continue;
      map.set(
        at,
        <>
          {line && <ChangeLine threadId={thread.id} line={line} />}
          {traced && (
            <div className="mt-1.5 flex h-6 items-center">
              <TurnTrace end={item} items={turnItems[item.id]} model={model} />
            </div>
          )}
        </>,
      );
    }
    return map;
  }, [rows, thread.items, changeLines, footerLines, thread.id, turnItems, model]);

  // Those turns' lines as their footer's props: the completion card, else the checkpoint chip.
  const footerLineOf = (id: string): { completion?: TurnCompletion; checkpoint?: Checkpoint } => {
    const line = footerLines.has(id) ? changeLines[id] : undefined;
    if (!line) return {};
    return line.kind === "completion" ? { completion: line.completion } : { checkpoint: line.checkpoint };
  };

  // Turn footers that render nothing at all. Nothing measures a row that never mounts, so the
  // virtualizer has to estimate no height for it, or every row below drifts by a footer.
  const footerless = useMemo(() => {
    const set = new Set<string>();
    for (const row of rows) {
      const item = row.item;
      if (item?.kind !== "turnEnd") continue;
      // A turn with a footered change line keeps its footer; an older folded one has none.
      const line = footerLines.has(item.id) ? changeLines[item.id] : undefined;
      const hidden = turnFooterHidden({
        folded: foldedEnds.has(item.id),
        reply: turnReply.byEnd[item.id]?.text,
        completion: line?.kind === "completion",
        changes: line?.kind === "checkpoint",
        outcome: item.outcome,
      });
      if (hidden) set.add(item.id);
    }
    return set;
  }, [rows, foldedEnds, turnReply, footerLines, changeLines]);

  const estimateRow = useCallback(
    (i: number) => {
      const row = rows[i];
      const hidden = row?.item?.kind === "turnEnd" && footerless.has(row.item.id);
      if (hidden) return 0;
      const known = rowSizes.get(row?.key ?? "");
      if (known !== undefined) return known;
      return rowGap(rows, i) + estimatedRowHeight(row, false);
    },
    [rows, footerless],
  );

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: estimateRow,
    getItemKey: (i) => rows[i]?.key ?? i,
    initialOffset: () => scrollRef.current?.scrollTop ?? 0,
    measureElement: (element, entry, instance) => {
      const index = instance.indexFromElement(element);
      const key = rows[index]?.key;
      if (!entry) return (key && rowSizes.get(key)) || instance.options.estimateSize(index);
      const size = measuredRowHeight(entry);
      if (key && key !== "working") rememberSize(key, size);
      return size;
    },
    overscan: 8,
    useAnimationFrameWithResizeObserver: true,
    paddingStart: FIRST_ROW_PAD + topInset,
    paddingEnd: bottomInset,
  });

  const attachScroll = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const measureRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (el) virtualizer.measureElement(el);
    },
    [virtualizer],
  );
  useEffect(() => {
    if (active) virtualizer.measureElement(null);
  });

  const [ready, setReady] = useState(false);
  useLayoutEffect(() => setReady(true), []);

  // An approval appearing or resolving changes how tall the rows around it
  // are, and the virtualizer's cached measurements are stale until each mounted row reports
  // again: ask it to measure the ones on screen.
  const approvalSig = thread.permissions.map((p) => p.rpcId).join(" ");
  const childSig = childRequests.map((entry) => `${entry.thread}:${entry.request.rpcId}`).join(" ");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature is what changed
  useEffect(() => {
    virtualizer.measure();
  }, [approvalSig, childSig]);

  // Where the thread's own rows end: the last live row just above the composer, past the earlier
  // attempts a rewind keeps below it, so a new turn is never scrolled into a record the reader is
  // not writing to.
  const liveEnd = useCallback((el: HTMLDivElement) => {
    const inner = innerRef.current;
    return Math.max(0, (inner?.offsetHeight ?? el.scrollHeight) - el.clientHeight);
  }, []);
  // Where the view rests at the thread's end, and what counts as being there. With an earlier
  // attempt below the live end it rests a little past it, far enough that the divider and the
  // first lines of the turn it kept read above the composer rather than behind it.
  const attemptCount = attempts?.length ?? 0;
  const threadEnd = useCallback(
    (el: HTMLDivElement) => liveEnd(el) + (attemptCount ? ATTEMPT_PEEK : 0),
    [attemptCount, liveEnd],
  );
  const toBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const end = threadEnd(el);
    el.scrollTop = end;
    lastPlace.current = { top: el.scrollTop, end };
  }, [threadEnd]);

  // Opening a thread starts at its end.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the thread changes
  useLayoutEffect(() => {
    pinned.current = true;
    setShowLatest(false);
    virtualizer.scrollToIndex(Math.max(0, rows.length - 1), { align: "end" });
    requestAnimationFrame(toBottom);
  }, [thread.id]);

  const itemsWhileHidden = useRef<readonly TranscriptItem[] | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (wasActive.current && !active) {
      savedScrollTop.current = lastPlace.current.top;
      itemsWhileHidden.current = thread.items;
    } else if (!wasActive.current && active) {
      const changed = itemsWhileHidden.current !== null && itemsWhileHidden.current !== thread.items;
      itemsWhileHidden.current = null;
      if (pinned.current && changed) {
        toBottom();
      } else if (!pinned.current && savedScrollTop.current !== null && el) {
        el.scrollTop = savedScrollTop.current;
      }
    }
    wasActive.current = active;
  }, [active, thread.items, toBottom]);

  // Whatever grows (a streamed chunk, a measured row, the composer) keeps a pinned view at the bottom,
  // unless the reader is marking text: a selection must not scroll out from under them mid-stream.
  useEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const observer = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (!el || !activeRef.current || selecting()) return;
      if (pinned.current) toBottom();
      else {
        const end = threadEnd(el);
        pinned.current = Math.abs(el.scrollTop - end) < 1;
        setShowLatest(!pinned.current);
      }
    });
    observer.observe(inner);
    return () => observer.disconnect();
  }, [toBottom, threadEnd, setShowLatest]);

  const mountedPin = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new rows and a taller composer re-pin
  useLayoutEffect(() => {
    if (!mountedPin.current) {
      mountedPin.current = true;
      return;
    }
    if (activeRef.current && pinned.current && !selecting()) toBottom();
  }, [rows, toBottom, bottomInset]);

  const turnsKey = useRef<{ sig: string; turns: Turn[] }>({ sig: "", turns: [] });
  const turns = useMemo(() => {
    let sig = "";
    for (let i = 0; i < rows.length; i++) if (rows[i]!.item?.kind === "user") sig += `${i},`;
    if (sig !== turnsKey.current.sig) {
      turnsKey.current = {
        sig,
        turns: rows.flatMap((row, i) =>
          row.item?.kind === "user"
            ? [{ row: i, id: row.item.id, title: cachedTurnTitle(row.item, turnTitle) }]
            : [],
        ),
      };
    }
    return turnsKey.current.turns;
  }, [rows]);
  // Each message you sent that started a turn with a checkpoint: named in that turn's hover card.
  // The same array while the nodes are the same, so a streamed chunk does not redraw the rail.
  const drawnNodes = useRef<RailNode[]>([]);
  const checkpointNodes = useMemo(() => {
    const byMessage = checkpointsByMessage(thread.items, turnCheckpoints);
    const nodes: RailNode[] = [];
    turns.forEach((turn, index) => {
      const checkpoint = byMessage[turn.id];
      if (checkpoint) nodes.push({ at: index, checkpoint });
    });
    if (!sameShallow(drawnNodes.current, nodes, 2)) drawnNodes.current = nodes;
    return drawnNodes.current;
  }, [thread.items, turnCheckpoints, turns]);
  // The rail's card offers the rewind the turn's Changes chip does, when the harness can go back.
  const railRewind = useCallback(
    (checkpoint: Checkpoint) => void rewindCheckpoint(thread.id, checkpoint),
    [thread.id],
  );
  // An engine that keeps what a rewind abandons goes back without a confirm, so the card says so.
  const keepsAttempts = useApp((s) => !!s.agent?.checkpointAttempts);

  // Sending a message follows it down, even from a view scrolled up to read.
  const sentTurns = useRef({ thread: thread.id, count: turns.length });
  useLayoutEffect(() => {
    const before = sentTurns.current;
    sentTurns.current = { thread: thread.id, count: turns.length };
    if (before.thread !== thread.id || turns.length <= before.count) return;
    pinned.current = true;
    setShowLatest(false);
    virtualizer.scrollToIndex(Math.max(0, rows.length - 1), { align: "end" });
    requestAnimationFrame(toBottom);
  }, [turns.length, thread.id, rows.length, toBottom, virtualizer, setShowLatest]);
  const [readTurn, setReadTurn] = useSettledState(0);
  const [lastOnScreen, setLastOnScreen] = useSettledState(0);
  // How a turn was answered, read when the minimap asks: the rail does not redraw as a reply streams.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  const replyOf = useCallback((row: number) => {
    let reply: string | undefined;
    for (let i = row + 1; i < rowsRef.current.length; i++) {
      const item = rowsRef.current[i]!.item;
      if (item?.kind === "user") break;
      if (item?.kind === "assistant") reply = item.text;
    }
    return reply && plainPreview(reply);
  }, []);
  const [size, setSize] = useState(() => lastLaneSize);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      if (!activeRef.current) return;
      const pad = getComputedStyle(el);
      const room = Number.parseFloat(pad.paddingRight) - Number.parseFloat(pad.paddingLeft);
      const next = { width: el.clientWidth - Math.max(0, room || 0), height: el.clientHeight };
      lastLaneSize = next;
      setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    if (lastLaneSize.height === 0) measure();
    return observeSize(el, measure);
  }, []);

  const onScroll = () => {
    if (!activeRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    // Reading an earlier attempt is below the thread's end: the pill shows there too.
    const place = { top: el.scrollTop, end: threadEnd(el) };
    pinned.current = followsEnd(pinned.current, lastPlace.current, place);
    lastPlace.current = place;
    setShowLatest(!pinned.current);
    // The turn being read: the last one whose first line is above 30% of the visible part.
    const reading = el.scrollTop + topInset + (el.clientHeight - bottomInset - topInset) * 0.3;
    const starts = virtualizer.measurementsCache;
    const bottom = el.scrollTop + el.clientHeight - bottomInset;
    let at = 0;
    let onScreen = 0;
    for (let t = 0; t < turns.length; t++) {
      const start = starts[turns[t]!.row]?.start;
      if (start === undefined) continue;
      if (start + 16 <= reading) at = t;
      if (start >= bottom) break;
      onScreen = t;
    }
    setReadTurn(at);
    setLastOnScreen(onScreen);
    updateStuck();
  };

  const jumpTicket = useRef(0);
  const jumpFrame = useRef<number | null>(null);
  const cancelJump = useCallback(() => {
    jumpTicket.current += 1;
    if (jumpFrame.current !== null) {
      cancelAnimationFrame(jumpFrame.current);
      jumpFrame.current = null;
    }
  }, []);

  useEffect(() => cancelJump, [cancelJump]);

  const jumpToTurn = useCallback(
    (row: number) => {
      const ticket = ++jumpTicket.current;
      if (jumpFrame.current !== null) {
        cancelAnimationFrame(jumpFrame.current);
        jumpFrame.current = null;
      }
      pinned.current = false;
      setShowLatest(true);
      virtualizer.scrollToIndex(row, { align: "start" });
      let remaining = 2;
      const settle = () => {
        jumpFrame.current = null;
        if (jumpTicket.current !== ticket) return;
        virtualizer.scrollToIndex(row, { align: "start" });
        remaining -= 1;
        if (remaining > 0) jumpFrame.current = requestAnimationFrame(settle);
      };
      jumpFrame.current = requestAnimationFrame(settle);
    },
    [virtualizer, setShowLatest],
  );

  const { updateStuck, stuckHeader } = useStuckFold({
    rows,
    scrollRef,
    innerRef,
    virtualizer,
    topInset,
    toggleFold,
    pinned,
  });

  const railCurrent = showLatest ? Math.min(readTurn, turns.length - 1) : turns.length - 1;

  const onWheel = (e: React.WheelEvent) => {
    cancelJump();
    // Scrolling up during a stream unpins at once, before the next chunk pulls the view down.
    if (e.deltaY < 0) pinned.current = false;
  };

  const matches = useMemo(() => {
    const q = find?.query.trim().toLowerCase();
    if (!q) return [];
    return rows.flatMap((row, i) => (row.item && searchable(row.item).toLowerCase().includes(q) ? [i] : []));
  }, [rows, find?.query]);
  const currentRow = find && matches.length ? matches[Math.min(find.index, matches.length - 1)] : undefined;

  useEffect(() => {
    if (peek || !active || findTrigger === 0 || findTrigger === seenFindTrigger.current) return;
    seenFindTrigger.current = findTrigger;
    setFind((f) => f ?? { query: "", index: 0 });
    requestAnimationFrame(() => findField.current?.select());
  }, [peek, active, findTrigger]);

  // Find in this thread, on the key Settings › Keyboard binds to it; Esc closes it.
  useEffect(() => {
    if (peek || !active) return;
    const onKey = (e: KeyboardEvent) => {
      if (shortcutFor(e) === "find-in-thread") {
        e.preventDefault();
        setFind((f) => f ?? { query: "", index: 0 });
        requestAnimationFrame(() => findField.current?.select());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [peek, active]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll when the current match changes
  useEffect(() => {
    if (!active || currentRow === undefined) return;
    pinned.current = false;
    virtualizer.scrollToIndex(currentRow, { align: "center" });
  }, [active, currentRow]);

  const hadFind = useRef(false);
  useEffect(() => {
    if (!active) {
      if (hadFind.current) {
        hadFind.current = false;
        paintMatches(null, "", null);
      }
      return;
    }
    if (!find && !hadFind.current) return;
    hadFind.current = !!find;
    const current =
      find && currentRow !== undefined
        ? (innerRef.current?.querySelector<HTMLElement>(`[data-index="${currentRow}"]`) ?? null)
        : null;
    paintMatches(find ? innerRef.current : null, find?.query.trim() ?? "", current);
  });
  useEffect(() => () => paintMatches(null, "", null), []);

  const step = (delta: number) =>
    setFind((f) =>
      f && matches.length ? { ...f, index: (f.index + delta + matches.length) % matches.length } : f,
    );

  const writingAt = writingRow(rows, thread.items, running);
  const items = ready ? virtualizer.getVirtualItems() : [];
  const sightings = useRef<{ thread: string; baseline: Row[] | null; at: Map<string, number> | null }>({
    thread: "",
    baseline: null,
    at: null,
  });
  if (
    sightings.current.thread !== thread.id ||
    (sightings.current.baseline !== null && sightings.current.baseline.length <= 1 && rows.length > 1)
  ) {
    sightings.current = { thread: thread.id, baseline: rows, at: null };
  }
  const nowMs = performance.now();
  const fresh = (key: string) => {
    if (sightings.current.baseline === rows) return false;
    let at = sightings.current.at;
    if (!at) {
      at = new Map((sightings.current.baseline ?? []).map((r) => [r.key, 0]));
      sightings.current.at = at;
    }
    if (!at.has(key)) at.set(key, nowMs);
    return nowMs - at.get(key)! < 300;
  };
  // The message the composer just sent: it rises out of the field rather than only rising in
  // (lib/sendFlight.ts). The item says so itself (thread.ts `beginTurn`), so a thread's history, a
  // wake, a resume, a message from another thread or a view keep the plain row rise, and the flight
  // log keeps one flight per message when the row is redrawn or the thread is opened again.
  const sentRow = useMemo(() => rows.findLast((r) => r.item?.kind === "user" && r.item.sent), [rows]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the row's key is its item's id, and `rows.length` retries a flight whose row the virtualizer had not drawn yet
  useLayoutEffect(() => {
    const key = sentRow?.key;
    const el = key
      ? (innerRef.current?.querySelector<HTMLElement>(`[data-rc-row="${CSS.escape(key)}"]`) ?? null)
      : null;
    if (!el || !takesFlight(sentRow?.item?.id)) return;
    flyInFromComposer(el);
  }, [sentRow?.key, rows.length]);

  return (
    <div
      className={cx(
        "min-h-0 flex-1",
        active
          ? "relative"
          : "invisible pointer-events-none absolute inset-0 -z-10 [content-visibility:hidden]",
      )}
      aria-hidden={!active || undefined}
      inert={!active || undefined}
    >
      {find && (
        <div
          style={{ top: topInset + 8, right: "1.75rem" }}
          className="elevated absolute z-20 flex h-[32px] items-center gap-1 rounded-full pr-1 pl-3 rc-in"
        >
          <Search size={12} className="text-fg-muted" />
          <input
            ref={findField}
            autoFocus
            value={find.query}
            onChange={(e) => setFind({ query: e.target.value, index: 0 })}
            onKeyDown={(e) => {
              if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
              if (e.key === "Escape") setFind(null);
            }}
            placeholder="Find in thread"
            aria-label="Find in thread"
            {...noTextHelpers}
            className="w-[180px] bg-transparent text-callout outline-none placeholder:text-fg-faint"
          />
          <span className="min-w-[52px] text-right text-caption text-fg-muted tabular" aria-live="polite">
            {find.query.trim()
              ? matches.length
                ? `${Math.min(find.index, matches.length - 1) + 1} of ${matches.length}`
                : "None"
              : ""}
          </span>
          <button
            type="button"
            aria-label="Previous match"
            onClick={() => step(-1)}
            className="flex size-6 rc-icon-button"
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            aria-label="Next match"
            onClick={() => step(1)}
            className="flex size-6 rc-icon-button"
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            aria-label="Close find"
            onClick={() => setFind(null)}
            className="flex size-6 rc-icon-button"
          >
            <X size={12} />
          </button>
        </div>
      )}
      <div
        ref={attachScroll}
        style={{ overscrollBehavior: "contain none" }}
        onScroll={onScroll}
        onWheel={onWheel}
        onClickCapture={(event) => {
          if (event.target instanceof Element && event.target.closest('button[aria-expanded="false"]')) {
            pinned.current = false;
          }
        }}
        onPointerDown={cancelJump}
        onTouchStart={cancelJump}
        className="isolate h-full overflow-y-auto [overflow-anchor:none] [scrollbar-gutter:stable_both-edges]"
        {...(active ? { role: "log", "aria-label": spokenTitle } : {})}
        data-thread-id={thread.id}
        data-focus-area={active ? "main" : undefined}
        tabIndex={-1}
        aria-live="off"
        aria-busy={running}
      >
        {fades && (
          <div aria-hidden className="rc-chat-top-fade pointer-events-none sticky top-0 z-10 w-full" />
        )}
        <div className="rc-lane-pad flow-root min-h-full">
          <div ref={innerRef} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {/* The rendered rows sit in normal flow under one offset: a row that grows pushes the
              ones after it in the same frame. Each row placed at its own measured offset left
              them overlapping it until the measurement landed a frame later (rows jumped). */}
            <div
              className="absolute top-0 left-0 w-full"
              style={{ transform: `translateY(${items[0]?.start ?? 0}px)` }}
            >
              {items.map((v) => {
                const row = rows[v.index]!;
                const item = row.item;
                // The air above the row, from the same answer its estimate reads (`rowGap`), so a row
                // mounts at the size the transcript already reserved for it.
                const turnGap = rowGap(rows, v.index);
                if (row.fold) {
                  return (
                    <div key={v.key} data-index={v.index} ref={measureRef} className="w-full">
                      <div
                        className={cx("mx-auto w-full max-w-[var(--rc-chat-content-max-width)]", LANE_MOTION)}
                        style={{ paddingTop: turnGap }}
                      >
                        <TurnFoldRow
                          fold={row.fold}
                          onToggle={toggleFold}
                          rule={turnFoldHasRule(rows, v.index)}
                        />
                      </div>
                    </div>
                  );
                }
                // A turn whose footer has nothing to add leaves no row, and no gap for one.
                if (item?.kind === "turnEnd" && footerless.has(item.id)) return null;
                const inToolGroup = !!row.inFold?.startsWith("tools-");
                const lastInToolGroup = inToolGroup && rows[v.index + 1]?.inFold !== row.inFold;
                return (
                  <div key={v.key} data-index={v.index} ref={measureRef} className="w-full">
                    <div
                      data-rc-row={row.key === sentRow?.key ? row.key : undefined}
                      className={cx(
                        "mx-auto w-full max-w-[var(--rc-chat-content-max-width)]",
                        LANE_MOTION,
                        inToolGroup && "relative pl-6",
                        row.inFold ? "rc-expand" : fresh(row.key) && row.key !== sentRow?.key && "rc-row-in",
                      )}
                      style={{ paddingTop: turnGap }}
                    >
                      {inToolGroup && (
                        <span
                          aria-hidden
                          className={cx(
                            "pointer-events-none absolute top-0 left-[9px] w-px bg-border-strong",
                            lastInToolGroup ? "bottom-2" : "bottom-0",
                          )}
                        />
                      )}
                      {row.statusGroup ? (
                        <StatusGroupRow
                          group={row.statusGroup}
                          onToggle={() => toggleFold(row.key)}
                          cwd={thread.cwd}
                        />
                      ) : row.approval ? (
                        <ApprovalRow
                          request={row.approval}
                          pending={approvals}
                          number={row.approvalNumber}
                          detailed={peek || offline}
                          project={thread.cwd}
                        />
                      ) : row.childRequest ? (
                        <ChildRequestCard
                          request={row.childRequest.request}
                          from={row.childRequest.title}
                          pending={row.childRequest.pending}
                          number={row.childRequest.number}
                          keys={row.childKeys}
                          project={thread.cwd}
                        />
                      ) : row.leaving ? (
                        <LeavingQueuedRow item={row.leaving} />
                      ) : row.agents ? (
                        <SubagentGroupRow
                          items={row.agents.items}
                          stepsOf={(id) => subagentSteps.get(id) ?? NO_STEPS}
                          threadId={thread.id}
                          open={row.agents.open}
                          onToggle={() => toggleFold(row.key)}
                        />
                      ) : row.threads ? (
                        <StartedThreadsRow
                          links={row.threads.links}
                          open={row.threads.open}
                          onToggle={() => toggleFold(row.key)}
                        />
                      ) : row.group ? (
                        <ToolGroupRow group={row.group} onToggle={toggleFold} />
                      ) : row.updates ? (
                        <UpdatesRow run={row.updates} onToggle={toggleFold} />
                      ) : row.branch ? (
                        <BranchRow branch={row.branch} />
                      ) : row.waiting ? (
                        <WaitingRow wait={row.waiting} />
                      ) : row.queued ? (
                        <QueuedMessageRow threadId={thread.id} {...row.queued} />
                      ) : row.queueWake ? (
                        // The same quiet line its turn leaves once it runs: the delegates, their
                        // harnesses and time, the whole message in the title. Never a bubble that
                        // reads as the user's own.
                        <WakeRow text={row.queueWake.text} flat cwd={thread.cwd} />
                      ) : row.queueNotice ? (
                        <NoticeRow
                          flat
                          cwd={thread.cwd}
                          item={{ kind: "notice", id: row.key, text: row.queueNotice.line, tone: "info" }}
                        />
                      ) : row.recap ? (
                        <ChatRecapCard threadId={thread.id} />
                      ) : row.resume ? (
                        <ResumeQueueRow threadId={row.resume.threadId} count={row.resume.count} />
                      ) : row.working ? (
                        <>
                          <WorkingRow
                            startedAt={thread.turn?.startedAt ?? thread.enginePhase?.startedAt}
                            now={now}
                            steps={row.working.steps.length}
                            expanded={row.working.expanded}
                            onToggle={() => toggleFold(row.working!.stepKey)}
                            done={row.working.done}
                            elapsedMs={row.working.elapsedMs}
                            awaitingApproval={row.working.awaitingApproval}
                          />
                          {row.working.expanded && (
                            <ActivityList
                              Detail={ActivityDetail}
                              steps={row.working.steps}
                              open={open}
                              onToggle={toggleFold}
                            />
                          )}
                        </>
                      ) : item?.kind === "user" && item.text === RESUME_TEXT ? (
                        <div className="flex min-w-0 items-center gap-3 py-1 text-caption text-fg-faint">
                          <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
                          <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                            <RotateCw size={12} className="shrink-0" />
                            <span className="truncate">Continued after a restart</span>
                            {(row.repeats ?? 1) > 1 && (
                              <span className="shrink-0 tabular">×{row.repeats}</span>
                            )}
                          </span>
                          <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
                        </div>
                      ) : item?.kind === "user" ? (
                        <UserRow
                          item={item}
                          threadId={peek ? undefined : thread.id}
                          busy={running}
                          rewind={rewind}
                          // Consecutive messages from the same side soften the corners they share.
                          after={isUserBubble(rows[v.index - 1])}
                          before={isUserBubble(rows[v.index + 1])}
                          newDay={newDays.has(item.id)}
                        />
                      ) : item?.kind === "assistant" ? (
                        <AssistantRow
                          item={item}
                          threadId={thread.id}
                          streaming={v.index === writingAt}
                          interim={flowRow(rows[v.index + 1])}
                        />
                      ) : item?.kind === "thought" ? (
                        <ThoughtRow item={item} live={!item.done && v.index === writingAt} />
                      ) : item?.kind === "tool" && (subagentOf(item) || subagentSteps.has(item.id)) ? (
                        <SubagentRow
                          item={item}
                          steps={subagentSteps.get(item.id) ?? NO_STEPS}
                          threadId={thread.id}
                        />
                      ) : item && htmlRenderOf(item) !== undefined ? (
                        <HtmlRenderRow source={htmlRenderOf(item) ?? ""} threadId={thread.id} />
                      ) : item?.kind === "tool" ? (
                        <ToolRow item={item} cwd={thread.cwd} threadId={thread.id} />
                      ) : item?.kind === "notice" ? (
                        <NoticeRow item={item} cwd={thread.cwd} />
                      ) : item?.kind === "status" ? (
                        <StatusReplyRow rows={item.rows} />
                      ) : item?.kind === "handoff" ? (
                        <HandoffRow item={item} />
                      ) : item?.kind === "switch" ? (
                        <SwitchRow item={item} />
                      ) : item?.kind === "question" ? (
                        <QuestionRow item={item} />
                      ) : item?.kind === "turnEnd" ? (
                        <TurnFooter
                          item={item}
                          folded={foldedEnds.has(item.id)}
                          timeInFold={timeInFold.has(item.id)}
                          threadId={thread.id}
                          reply={turnReply.byEnd[item.id]?.text}
                          userTurnIndex={turnReply.byEnd[item.id]?.userTurnIndex}
                          {...footerLineOf(item.id)}
                          latest={item.id === latestEndId && !!turnReply.byEnd[item.id]?.text}
                        />
                      ) : null}
                    </div>
                    {/* An older turn's change line rides at the end of its own fold, so it shows
                      only once that turn's `Worked for …` is opened. */}
                    {foldChanges.has(v.index) && (
                      <div
                        className={cx(
                          "mx-auto w-full max-w-[var(--rc-chat-content-max-width)]",
                          LANE_MOTION,
                          "rc-expand",
                        )}
                      >
                        {foldChanges.get(v.index)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          {attempts?.length ? (
            <EarlierAttempts
              threadId={thread.id}
              cwd={thread.cwd}
              attempts={attempts}
              bottomInset={bottomInset}
            />
          ) : null}
        </div>
        {fades && (
          <div aria-hidden className="rc-composer-fade pointer-events-none sticky bottom-0 z-10 w-full" />
        )}
      </div>
      {active && stuckHeader}
      {active && !peek && <QuoteSelection container={scrollRef} />}
      <TimelineRail
        turns={turns}
        current={railCurrent}
        last={showLatest ? Math.max(railCurrent, Math.min(lastOnScreen, turns.length - 1)) : turns.length - 1}
        width={size.width}
        visible={size.height - bottomInset + 20 - topInset}
        offset={topInset}
        onJump={jumpToTurn}
        replyOf={replyOf}
        nodes={checkpointNodes}
        onRewind={rewind ? railRewind : undefined}
        keepsAttempts={keepsAttempts}
        busy={running}
      />
      <button
        type="button"
        onClick={() => {
          pinned.current = true;
          setShowLatest(false);
          const el = scrollRef.current;
          el?.scrollTo({ top: threadEnd(el), behavior: "smooth" });
        }}
        aria-hidden={!showLatest}
        tabIndex={showLatest ? 0 : -1}
        className={cx(
          // The strip of threads above the composer and this pill are one surface (index.css
          // `.rc-glass-overlay`), so what floats over the transcript reads as one glass. It sits a
          // gap above everything the stack holds (`bottomInset`), centred in the lane
          // (`rc-lane-center`), and above the composer's drawer when that opens up over
          // the transcript (`--rc-composer-float`, set by ui/Composer.tsx).
          "rc-glass-overlay rc-lane-center absolute z-30 flex h-[30px] -translate-x-1/2 items-center gap-1.5 rounded-full px-3 font-medium text-callout text-fg transition-[opacity,translate,bottom] duration-200 ease-snappy",
          showLatest ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-1 opacity-0",
        )}
        style={{
          bottom: `max(${bottomInset - 8}px, calc(var(--rc-composer-float, 0px) + 8px))`,
          maxWidth: "min(360px, calc(100% - 32px))",
        }}
      >
        <ArrowDown size={13} />
        Latest
      </button>
    </div>
  );
}

export const Transcript = memo(
  TranscriptInner,
  (prev, next) => !prev.active && !next.active && prev.thread.id === next.thread.id,
);
