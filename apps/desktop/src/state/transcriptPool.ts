/**
 * Bounded LRU list of recently shown loaded threads whose virtualized
 * `Transcript` subtrees stay mounted while hidden so switching back between
 * long threads avoids remounting rows and re-parsing Markdown.
 */

import { isLoading, shownWhileLoading, type ThreadState } from "./thread";

/** Maximum number of mounted transcript subtrees kept warm simultaneously. */
export const MAX_WARM_TRANSCRIPTS = 4;

/** Whether a thread has transcript content ready to stay mounted. */
export function isWarmableThread(thread: ThreadState | undefined): thread is ThreadState {
  return !!thread && (!isLoading(thread) || !!shownWhileLoading(thread));
}

export interface WarmTranscriptPool {
  /** Most recently viewed first, used only for LRU eviction. */
  lru: string[];
  /** Stable render order so switching never moves DOM nodes with `insertBefore`. */
  order: string[];
}

/**
 * Returns the next warm pool state after viewing `activeId`, dropping any
 * thread no longer present or no longer loaded in `threads`, without reordering
 * existing mounted entries.
 */
export function nextWarmTranscripts(
  previous: WarmTranscriptPool,
  activeId: string | null,
  threads: Readonly<Record<string, ThreadState>>,
  limit = MAX_WARM_TRANSCRIPTS,
): WarmTranscriptPool {
  const lru: string[] = [];
  if (activeId && isWarmableThread(threads[activeId])) {
    lru.push(activeId);
  }
  for (const id of previous.lru) {
    if (lru.length >= limit) break;
    if (id === activeId) continue;
    if (isWarmableThread(threads[id])) lru.push(id);
  }
  const kept = new Set(lru);
  const order = previous.order.filter((id) => kept.has(id));
  for (const id of lru) {
    if (!order.includes(id)) order.push(id);
  }
  return { lru, order };
}

/**
 * The thread a pooled panel draws. A parked panel keeps the object it last drew, so a hidden
 * thread's streamed chunks do not re-render it (`Transcript`'s memo drops them while parked
 * anyway); it takes the latest once shown again, or once it can no longer stay mounted.
 */
export function pooledThread(
  latest: ThreadState | undefined,
  active: boolean,
  parked: ThreadState | undefined,
): ThreadState | undefined {
  if (active || !isWarmableThread(parked) || !isWarmableThread(latest)) return latest;
  return parked;
}
