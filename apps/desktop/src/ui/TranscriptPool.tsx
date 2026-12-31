/**
 * Keeps a bounded LRU pool of recently visited loaded transcripts mounted so
 * switching back between long threads does not unmount/remount rows or re-parse
 * Markdown. Inactive panels are hidden, inert, and skipped by React.memo until
 * reactivated.
 */

import { lazy, memo, Suspense, useRef } from "react";
import { useApp } from "../state/store";
import { shownWhileLoading, type ThreadState } from "../state/thread";
import {
  isWarmableThread,
  nextWarmTranscripts,
  pooledThread,
  type WarmTranscriptPool,
} from "../state/transcriptPool";

const Transcript = lazy(() => import("./Transcript").then((m) => ({ default: m.Transcript })));

const PooledTranscript = memo(function PooledTranscript({
  id,
  active,
  bottomInset,
  topInset,
  fades,
  findTrigger,
}: {
  id: string;
  active: boolean;
  bottomInset: number;
  topInset: number;
  fades: boolean;
  findTrigger: number;
}) {
  const parked = useRef<ThreadState | undefined>(undefined);
  const thread = useApp((s) => pooledThread(s.threads[id], active, parked.current));
  parked.current = thread;
  if (!isWarmableThread(thread)) return null;
  return (
    <Transcript
      thread={shownWhileLoading(thread) ?? thread}
      active={active}
      bottomInset={bottomInset}
      topInset={topInset}
      fades={fades}
      findTrigger={findTrigger}
    />
  );
});

export function TranscriptPool({
  activeThread,
  bottomInset,
  topInset,
  fades,
  findTrigger,
  fallback,
}: {
  activeThread: ThreadState | null;
  bottomInset: number;
  topInset: number;
  fades: boolean;
  findTrigger: number;
  fallback: React.ReactNode;
}) {
  const pool = useRef<WarmTranscriptPool>({ lru: [], order: [] });
  const activeId = activeThread && isWarmableThread(activeThread) ? activeThread.id : null;
  pool.current = nextWarmTranscripts(pool.current, activeId, useApp.getState().threads);

  if (pool.current.order.length === 0) return null;

  return (
    <Suspense fallback={fallback}>
      {pool.current.order.map((id) => (
        <PooledTranscript
          key={id}
          id={id}
          active={id === activeId}
          bottomInset={bottomInset}
          topInset={topInset}
          fades={fades}
          findTrigger={id === activeId ? findTrigger : 0}
        />
      ))}
    </Suspense>
  );
}
