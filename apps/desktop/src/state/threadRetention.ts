import { isLoading, type ThreadState } from "./thread";
import { isRunning } from "./turn";

/**
 * How many idle threads keep their transcript in memory once read. Every thread opened used to stay
 * loaded until the app quit, and after a few hours of switching the web view held about 1 GB of
 * transcripts. A thread past this many is read again from the engine when it is opened.
 */
export const KEPT_IDLE_THREADS = 8;

/** Thread keys, most recently opened or shown first. */
let recent: string[] = [];

/** Marks a thread as just opened or shown, so it is the last to be let go. */
export function touchThread(id: string): void {
  recent = [id, ...recent.filter((x) => x !== id)].slice(0, KEPT_IDLE_THREADS * 4);
}

export function recentThreads(): readonly string[] {
  return recent;
}

export function resetThreadRetentionForTests(): void {
  recent = [];
}

/** A thread that still has something live in it: a turn, a question, a queue, or a load underway. */
export function threadIsBusy(thread: ThreadState): boolean {
  return (
    isRunning(thread) ||
    isLoading(thread) ||
    !!thread.enginePhase ||
    !!thread.waiting ||
    thread.permissions.length > 0 ||
    thread.queue.length > 0 ||
    !!thread.queueDispatch ||
    !!thread.departing?.length
  );
}

/**
 * The loaded threads to let go: idle ones that are not shown (`visible`) and not among the `keep`
 * most recently opened. A thread never touched counts as the oldest.
 */
export function threadsToRelease(
  threads: Record<string, ThreadState>,
  visible: ReadonlySet<string>,
  order: readonly string[] = recent,
  keep: number = KEPT_IDLE_THREADS,
): string[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  const idle = Object.values(threads)
    .filter((thread) => !visible.has(thread.id) && !threadIsBusy(thread))
    .map((thread) => thread.id)
    .sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
  return idle.slice(keep);
}

/** `threads` without the ones {@link threadsToRelease} names; the same object when none go. */
export function releaseIdleThreads(
  threads: Record<string, ThreadState>,
  visible: ReadonlySet<string>,
): Record<string, ThreadState> {
  const gone = threadsToRelease(threads, visible);
  if (!gone.length) return threads;
  const next = { ...threads };
  for (const id of gone) delete next[id];
  return next;
}
