/**
 * What the UI subscribes to, and how the connection manager reports into it.
 *
 * A vanilla zustand store, so the manager and the tests do not need React:
 * the screens use `useConnection` (`use-connection.ts`), which is a thin
 * selector over the app's one manager.
 *
 * Phases, in the upstream client's vocabulary (`packages/client-runtime/src/connection`):
 *
 *   idle           nothing to connect to yet
 *   connecting     dialling the gateway
 *   authenticating the handshake frame is out, its answer is pending
 *   ready          authenticated, list subscribed, attach in progress or done
 *   reconnecting   it was ready (or nearly) and is waiting to try again
 *   failed         it will not try again without the user: a bad token, a
 *                  rejected pairing, or an unsupported protocol version
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { AttachedThreadState, ThreadListState } from '@/remote/reducer';
import { EMPTY_THREAD_LIST } from '@/remote/reducer';
import type { HostRoute, SavedThread, ThreadId } from '@/remote/protocol';

export type ConnectionPhase =
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  | 'reconnecting'
  | 'failed';

export interface ConnectionFailure {
  kind: string;
  message: string;
  /** The protocol error code, when there is one. */
  code?: string;
}

/** The threads saved on the host, from the paged `list_saved_threads`. */
export interface SavedThreadsState {
  threads: SavedThread[];
  /** Set while a page refresh is in flight. */
  loading: boolean;
  /** Whether at least one full refresh has completed. */
  loaded: boolean;
  /** Why the last refresh failed, when it did. */
  error?: string;
}

/** What the phone now knows about one thread beyond the list: pin and settle. */
export interface ThreadMark {
  pinned?: boolean;
  settled?: boolean;
}

/** The marks by thread id; a thread with no entry has neither. */
export type ThreadMarks = Record<ThreadId, ThreadMark>;

/** The mark of one thread, or an empty one. */
export function markOf(marks: ThreadMarks | undefined, threadId: ThreadId): ThreadMark {
  return marks?.[threadId] ?? {};
}

/**
 * The marks with one thread's patched. A field the patch names with
 * `undefined` is dropped, which is how an optimistic mark is taken back when
 * the host refused the change; a field the patch does not name is left alone.
 */
export function withMark(marks: ThreadMarks, threadId: ThreadId, patch: ThreadMark): ThreadMarks {
  const held: ThreadMark = { ...markOf(marks, threadId) };
  for (const field of ['pinned', 'settled'] as const) {
    // A field the patch does not name is left alone; an explicit `undefined`
    // drops it, which is how an optimistic mark is taken back.
    if (!(field in patch)) continue;
    const value = patch[field];
    if (value === undefined) delete held[field];
    else held[field] = value;
  }
  const next: ThreadMarks = { ...marks };
  if (held.pinned === undefined && held.settled === undefined) delete next[threadId];
  else next[threadId] = held;
  return next;
}

export interface ConnectionState {
  phase: ConnectionPhase;
  /** Why the last attempt failed, while one did. */
  failure?: ConnectionFailure;
  /** Epoch milliseconds of the next attempt, while reconnecting. */
  retryAt?: number;
  /** How many attempts the current streak has made. */
  attempt: number;
  /** The gateway's stable id; what stored credentials are keyed by. */
  gatewayId?: string;
  /** Changes on every gateway start. */
  instanceId?: string;
  /** The machine's own name, for display. */
  hostName?: string;
  /** The `host:port` the app was told to dial. */
  address?: string;
  /** Every route of this host, best first, as the connection knows them. */
  routes?: HostRoute[];
  /**
   * The relays this host is registered with (`rustcode-relay://host:port`),
   * dialled after `routes`. `address` is one of them on a relay connection.
   */
  relays?: string[];
  /** The host signs this device in by its key; its token is gone. */
  keyAuth?: boolean;
  /**
   * Host-wide operations this gateway implements (`saved_threads`,
   * `session_changes`), from its `threads` answer. A feature is offered only
   * when its flag is listed; an older host lists none. Empty until the list
   * has arrived, so a screen must not read this as "unsupported" too early.
   */
  capabilities: string[];
  threads: ThreadListState;
  /** Every thread saved on the host, grouped by project by the list screen. */
  savedThreads: SavedThreadsState;
  /** The thread on screen, once attached. */
  attached?: AttachedThreadState;
  /** The thread the user asked for, which may not be attached yet. */
  selectedThreadId?: ThreadId;
  /**
   * A thread the host answered `not_found` for: it shares no thread under this
   * id any more. Recorded here so a screen opened by a deep link does not have
   * to guess it from a missing selection while the attach is still in flight.
   */
  droppedThreadId?: ThreadId;
  /**
   * Why the last attach of the selected thread failed. Cleared when one
   * succeeds, and when the user selects another thread.
   */
  attachError?: ConnectionFailure;
  /**
   * Mutations whose lost outcome the host resolved after a reconnect. The app
   * shows these instead of ever sending the mutation again.
   */
  outcomes: MutationOutcome[];
  /**
   * Pin and settle, as the phone last set or saw them. The host's thread list
   * does not carry either, so these are the phone's own record of a change it
   * made, kept for the life of the connection and cleared on another host.
   */
  threadMarks: ThreadMarks;
}

/** What the host said became of a request whose response was lost. */
export interface MutationOutcome {
  requestId: string;
  /** `applied`, `rejected`, or `unknown` when no live terminal remembers it. */
  receipt: string;
  /** The original result's type, or the error code. */
  detail: string;
  at: number;
}

export const INITIAL_CONNECTION_STATE: ConnectionState = {
  phase: 'idle',
  attempt: 0,
  capabilities: [],
  threads: EMPTY_THREAD_LIST,
  savedThreads: { threads: [], loading: false, loaded: false },
  outcomes: [],
  threadMarks: {},
};

export type ConnectionStore = StoreApi<ConnectionState>;

export function createConnectionStore(
  initial: Partial<ConnectionState> = {},
): ConnectionStore {
  return createStore<ConnectionState>()(() => ({
    ...INITIAL_CONNECTION_STATE,
    ...initial,
  }));
}
