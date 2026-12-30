import type { Pace } from "./batch";
import { isLoading, type ThreadState } from "./thread";

/** How often a replay behind the loading skeleton reaches the store and React. */
export const REPLAY_PACE_MS = 100;

/**
 * How an engine notification begins on the wire. Answers and requests carry an `id` first (the
 * engine writes its keys in order), so they never match and are never held.
 */
const SESSION_UPDATE = '{"jsonrpc":"2.0","method":"session/update"';

/** Whether `line` is a session update that may wait while `selected` is still loading. */
export function replayCanWait(line: string, selected: ThreadState | undefined): boolean {
  return isLoading(selected) && line.startsWith(SESSION_UPDATE);
}

/**
 * The pace of engine lines while the thread on screen loads: its transcript is not drawn until the
 * load's answer arrives, so its replay is folded in a few times a second, and the answer at once.
 */
export function replayPace(
  state: () => { selectedId: string | null; threads: Record<string, ThreadState> },
): Pace<string> {
  return {
    ms: REPLAY_PACE_MS,
    canWait: (line) => {
      const s = state();
      return replayCanWait(line, s.selectedId ? s.threads[s.selectedId] : undefined);
    },
  };
}
