/**
 * The reducer for what the app holds: the shared thread list, and the state of
 * the thread it is attached to.
 *
 * Two rules from the contract decide most of this file:
 *
 * - Every event of an attached thread has `sequence` equal to the previous one
 *   plus one, **except** `snapshot`, `resync_required` and `thread_closed`,
 *   which carry the watermark of the state they refer to.
 * - A gap the rules do not explain means the local state cannot be trusted: the
 *   client attaches again without a cursor and starts from the new snapshot.
 *   After `resync_required` nothing between it and its `snapshot` is applied.
 */
import {
  type AttachedResult,
  type EventFrame,
  type HistoryPage,
  type ResyncReason,
  type Sequence,
  type ThreadCloseReason,
  type ThreadId,
  type ThreadInfo,
  type ThreadSnapshot,
  type ThreadsResult,
  type TranscriptMessage,
  type Turn,
  type TurnTiming,
} from './protocol';

// ---------------------------------------------------------------------------
// Thread list
// ---------------------------------------------------------------------------

export interface ThreadListState {
  gatewayId: string;
  instanceId?: string;
  subscribed: boolean;
  threads: ThreadInfo[];
  /** Host-wide operations this gateway implements; absent means none. */
  capabilities: string[];
}

export const EMPTY_THREAD_LIST: ThreadListState = {
  gatewayId: '',
  subscribed: false,
  threads: [],
  capabilities: [],
};

/** The list from a `threads` result or push replaces the held list. */
export function applyThreads(
  _state: ThreadListState | undefined,
  update: Pick<ThreadsResult, 'gatewayId' | 'instanceId' | 'threads'> & {
    subscribed?: boolean;
    capabilities?: string[];
  },
): ThreadListState {
  const state: ThreadListState = { ...EMPTY_THREAD_LIST, ...(_state ?? {}) };
  return {
    gatewayId: update.gatewayId || state.gatewayId,
    instanceId: update.instanceId ?? state.instanceId,
    subscribed: update.subscribed ?? state.subscribed,
    threads: update.threads,
    capabilities: update.capabilities ?? state.capabilities,
  };
}

// ---------------------------------------------------------------------------
// Attached thread
// ---------------------------------------------------------------------------

/** The turn that is running, built from events until the next snapshot. */
export interface LiveTurn {
  turnId: string;
  text: string;
  tools: Turn['tools'];
  timing?: TurnTiming;
  canSteer: boolean;
  startedAt?: string;
  prompt?: string;
}

/**
 * Why the local state of an attached thread can no longer be trusted. The
 * manager reacts by attaching again; it is never repaired in place.
 */
export type AttachReason = ResyncReason | 'sequence_gap';

export interface AttachedThreadState {
  threadId: ThreadId;
  registrationEpoch: number;
  gatewayId: string;
  instanceId?: string;
  /** The last applied watermark: the `sequence` a resume cursor names. */
  sequence: Sequence;
  generation: number;
  /** Identity of the snapshot the state came from, for an exact resume. */
  snapshotId?: string;
  thread: ThreadInfo;
  transcript: TranscriptMessage[];
  live: LiveTurn | null;
  lastTurn?: TurnTiming;
  pendingApproval?: ThreadSnapshot['pendingApproval'];
  pendingQuestion?: ThreadSnapshot['pendingQuestion'];
  pendingPrompts: ThreadSnapshot['pendingPrompts'];
  subagents: ThreadSnapshot['subagents'];
  backgroundTasks: ThreadSnapshot['backgroundTasks'];
  historyRevision: string;
  historyCursor?: string;
  capabilities: string[];
  settings?: ThreadSnapshot['settings'];
  /** A resync was announced; only its snapshot may be applied. */
  awaitingSnapshot: boolean;
  /** Set when the state must be rebuilt from a fresh attach. */
  needsAttach: AttachReason | null;
  /** Why the last attach answered with a snapshot instead of a replay. */
  lastResync?: ResyncReason;
  /** Set when the host ended the subscription. */
  closed: ThreadCloseReason | null;
}

/** Builds the state of a freshly attached thread from an `attached` result. */
export function attachedFromSnapshot(result: AttachedResult): AttachedThreadState {
  const snapshot = result.snapshot;
  return {
    threadId: snapshot.thread.threadId,
    registrationEpoch: snapshot.thread.registrationEpoch,
    gatewayId: result.gatewayId,
    instanceId: result.instanceId,
    sequence: snapshot.sequence,
    generation: snapshot.generation,
    snapshotId: snapshot.snapshotId,
    thread: snapshot.thread,
    transcript: snapshot.transcript,
    live: snapshot.turn ? liveFromTurn(snapshot.turn) : null,
    lastTurn: snapshot.lastTurn,
    pendingApproval: snapshot.pendingApproval,
    pendingQuestion: snapshot.pendingQuestion,
    pendingPrompts: snapshot.pendingPrompts,
    subagents: snapshot.subagents,
    backgroundTasks: snapshot.backgroundTasks,
    historyRevision: snapshot.historyRevision,
    historyCursor: snapshot.historyCursor,
    capabilities: snapshot.capabilities,
    settings: snapshot.settings,
    awaitingSnapshot: false,
    needsAttach: null,
    lastResync: result.resync,
    closed: null,
  };
}

function liveFromTurn(turn: Turn): LiveTurn {
  return {
    turnId: turn.turnId,
    text: turn.liveResponse.text,
    tools: turn.tools,
    timing: turn.timing,
    canSteer: turn.canSteer,
    startedAt: turn.timing?.startedAt,
  };
}

/** A snapshot event replaces everything the client held for the thread. */
export function withSnapshot(
  state: AttachedThreadState,
  snapshot: ThreadSnapshot,
): AttachedThreadState {
  return {
    ...state,
    threadId: snapshot.thread.threadId,
    registrationEpoch: snapshot.thread.registrationEpoch,
    sequence: snapshot.sequence,
    generation: snapshot.generation,
    snapshotId: snapshot.snapshotId,
    thread: snapshot.thread,
    transcript: snapshot.transcript,
    live: snapshot.turn ? liveFromTurn(snapshot.turn) : null,
    lastTurn: snapshot.lastTurn,
    pendingApproval: snapshot.pendingApproval,
    pendingQuestion: snapshot.pendingQuestion,
    pendingPrompts: snapshot.pendingPrompts,
    subagents: snapshot.subagents,
    backgroundTasks: snapshot.backgroundTasks,
    historyRevision: snapshot.historyRevision,
    historyCursor: snapshot.historyCursor,
    capabilities: snapshot.capabilities,
    settings: snapshot.settings,
    awaitingSnapshot: false,
    needsAttach: null,
    closed: null,
  };
}

/** Older transcript page, oldest first, in front of what is held. */
export function withHistory(
  state: AttachedThreadState,
  page: HistoryPage,
): AttachedThreadState {
  const held = new Set(state.transcript.map((message) => message.messageId));
  const older = page.messages.filter((message) => !held.has(message.messageId));
  return {
    ...state,
    transcript: [...older, ...state.transcript],
    historyRevision: page.historyRevision || state.historyRevision,
    historyCursor: page.nextCursor,
  };
}

/**
 * The newest transcript page, replacing the tail the client held.
 *
 * `get_history` without a cursor answers with the transcript tail: the
 * messages a turn just added, which events cannot carry (`text_delta` has no
 * message id). The older-page cursor is deliberately left alone, because this
 * page's `next_cursor` names where the page begins, not where the pages the
 * user already walked resume.
 */
export function withTail(
  state: AttachedThreadState,
  page: HistoryPage,
): AttachedThreadState {
  // Messages are only identified inside one history revision, so a page from
  // another one cannot be merged; the snapshot that comes with a rewrite
  // replaces the transcript instead.
  if (page.historyRevision !== '' && page.historyRevision !== state.historyRevision) {
    return state;
  }
  const pageIds = new Set(page.messages.map((message) => message.messageId));
  // The page is a contiguous suffix ending at the newest message, so it
  // replaces everything from the first message it also holds; anything before
  // that is an older page and stays.
  let first = state.transcript.findIndex((message) => pageIds.has(message.messageId));
  if (first < 0) first = state.transcript.length;
  const older = state.transcript.slice(0, first);
  return {
    ...state,
    transcript: [...older, ...page.messages],
    historyRevision: page.historyRevision || state.historyRevision,
  };
}

function upsertTool(turn: LiveTurn, tool: Turn['tools'][number]): LiveTurn {
  const tools = turn.tools.filter((entry) => entry.id !== tool.id);
  return { ...turn, tools: [...tools, tool] };
}

function withLive(
  state: AttachedThreadState,
  update: (turn: LiveTurn) => LiveTurn,
): AttachedThreadState {
  const live = state.live;
  if (!live) return state;
  return { ...state, live: update(live) };
}

/**
 * Applies one event frame of the attached thread.
 *
 * `state` is returned unchanged when the frame is a duplicate, arrives while a
 * resync is pending, or reveals a gap; in the last case `needsAttach` is set so
 * the manager attaches again.
 */
export function applyEventFrame(
  state: AttachedThreadState,
  frame: EventFrame,
): AttachedThreadState {
  if (frame.threadId !== state.threadId) return state;
  if (state.closed) return state;

  const event = frame.event;
  if (
    state.awaitingSnapshot &&
    event.type !== 'snapshot' &&
    event.type !== 'thread_closed' &&
    event.type !== 'resync_required'
  ) {
    // Nothing between a resync notice and its snapshot can be trusted. A close
    // and a further notice still describe the thread itself, so they are not
    // held back: the subscription may end, or lose more, while the client waits.
    return state;
  }

  // `snapshot`, `resync_required` and `thread_closed` carry a watermark and do
  // not consume a sequence number; every other event is exactly one more.
  const isWatermark =
    event.type === 'snapshot' || event.type === 'resync_required' || event.type === 'thread_closed';

  if (!isWatermark) {
    if (frame.sequence <= state.sequence) return state; // already applied
    if (frame.sequence !== state.sequence + 1) {
      return { ...state, needsAttach: 'sequence_gap' };
    }
  }

  const next = { ...state, sequence: event.type === 'snapshot' ? state.sequence : frame.sequence };
  switch (event.type) {
    case 'snapshot':
      return withSnapshot(next, event.snapshot);
    case 'resync_required':
      return { ...next, awaitingSnapshot: true, needsAttach: event.reason };
    case 'thread_closed':
      return { ...next, closed: event.reason };
    case 'turn_started': {
      const turnId = event.turnId ?? event.timing?.turnId ?? '';
      return {
        ...next,
        live: {
          turnId,
          text: '',
          tools: [],
          timing: event.timing,
          canSteer: false,
          startedAt: event.timing?.startedAt,
          prompt: event.prompt.text,
        },
      };
    }
    case 'text_delta': {
      if (!next.live) {
        // A delta without a snapshot's turn: start one from its timing.
        const turnId = event.timing?.turnId ?? '';
        return {
          ...next,
          live: {
            turnId,
            text: event.text,
            tools: [],
            timing: event.timing,
            canSteer: false,
            startedAt: event.timing?.startedAt,
          },
        };
      }
      const live: LiveTurn = {
        ...next.live,
        text: next.live.text + event.text,
        timing: event.timing ?? next.live.timing,
      };
      return { ...next, live };
    }
    case 'tool_started':
      return withLive(next, (turn) => upsertTool(turn, event.tool));
    case 'tool_finished':
      return withLive(next, (turn) =>
        upsertTool(turn, {
          id: event.id,
          name: turn.tools.find((tool) => tool.id === event.id)?.name ?? '',
          detail: event.content.text,
          state: event.pending ? 'running' : event.success ? 'succeeded' : 'failed',
        }),
      );
    case 'subagent_updated': {
      const others = next.subagents.filter((entry) => entry.id !== event.subagent.id);
      return { ...next, subagents: [...others, event.subagent] };
    }
    case 'approval_requested':
      return { ...next, pendingApproval: event.approval };
    case 'approval_resolved':
      return { ...next, pendingApproval: undefined };
    case 'question_requested':
      return { ...next, pendingQuestion: event.question };
    case 'question_resolved':
      return { ...next, pendingQuestion: undefined };
    case 'turn_finished':
      return {
        ...next,
        live: null,
        lastTurn: event.timing ?? next.lastTurn,
        pendingQuestion: undefined,
        pendingApproval: undefined,
      };
    case 'turn_cancelled':
      return {
        ...next,
        live: null,
        lastTurn: event.timing ?? next.lastTurn,
        pendingQuestion: undefined,
        pendingApproval: undefined,
      };
    case 'unknown':
      // A newer host's event: it still advances the sequence, and it carries
      // nothing this client can act on.
      return next;
    default:
      return next;
  }
}
