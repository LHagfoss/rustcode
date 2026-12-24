import { useApp } from "./store";
import { selectThread } from "./threadOpen";

export const MAX_THREAD_HISTORY = 50;

export interface ThreadHistoryState {
  entries: string[];
  index: number;
}

export const EMPTY_HISTORY: ThreadHistoryState = { entries: [], index: -1 };

/** Records a visit to `id`, truncating any forward branch and capping the stack length. */
export function pushThreadHistory(state: ThreadHistoryState, id: string): ThreadHistoryState {
  if (!id) return state;
  if (state.index >= 0 && state.entries[state.index] === id) return state;
  const kept = state.entries.slice(0, state.index + 1);
  kept.push(id);
  const overflow = Math.max(0, kept.length - MAX_THREAD_HISTORY);
  const entries = overflow > 0 ? kept.slice(overflow) : kept;
  return { entries, index: entries.length - 1 };
}

/** Moves `delta` (-1 back, +1 forward) to the nearest thread that still exists in `valid`. */
export function stepThreadHistory(
  state: ThreadHistoryState,
  delta: -1 | 1,
  valid: (id: string) => boolean,
  includeCurrent = false,
): { next: ThreadHistoryState; target: string | null } {
  let cursor = state.index + (includeCurrent ? 0 : delta);
  while (cursor >= 0 && cursor < state.entries.length) {
    const candidate = state.entries[cursor]!;
    if (valid(candidate)) {
      return { next: { entries: state.entries, index: cursor }, target: candidate };
    }
    cursor += delta;
  }
  return { next: state, target: null };
}

let history: ThreadHistoryState = EMPTY_HISTORY;
let navigating = false;

function threadExists(id: string): boolean {
  const s = useApp.getState();
  return Boolean(s.threads[id] || s.sessions.some((session) => session.id === id));
}

/** Subscribes to thread selection changes so visits accumulate for back/forward navigation. */
export function installThreadHistory(): () => void {
  const initial = useApp.getState().selectedId;
  if (initial) history = pushThreadHistory(history, initial);
  return useApp.subscribe((state, prev) => {
    if (state.selectedId === prev.selectedId) return;
    if (navigating) return;
    if (state.selectedId) history = pushThreadHistory(history, state.selectedId);
  });
}

function reachableThread(delta: -1 | 1) {
  return stepThreadHistory(history, delta, threadExists, delta === -1 && !useApp.getState().selectedId);
}

/** Whether there is a reachable thread in the given history direction. */
export function canNavigateThreadHistory(delta: -1 | 1): boolean {
  return reachableThread(delta).target !== null;
}

/** Jumps to the previous (-1) or next (+1) visited thread; false when none is available. */
export function navigateThreadHistory(delta: -1 | 1): boolean {
  const { next, target } = reachableThread(delta);
  if (!target) return false;
  history = next;
  navigating = true;
  try {
    selectThread(target);
  } finally {
    navigating = false;
  }
  return true;
}
