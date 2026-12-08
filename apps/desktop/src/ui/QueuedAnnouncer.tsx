import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { queuedAnnouncement, queueView } from "../state/queue";
import { useApp } from "../state/store";
import { type QueuedPrompt, wakeLine } from "../state/thread";

const EMPTY_QUEUE: QueuedPrompt[] = [];

/** Live-region announcer for queued message changes without pulling Markdown into the composer chunk. */
export function QueuedAnnouncer({ threadId }: { threadId: string }) {
  const queue = useApp(useShallow((s) => s.threads[threadId]?.queue ?? EMPTY_QUEUE));
  const held = useApp((s) => !!s.threads[threadId]?.queueHeld);
  const editId = useApp((s) => s.queuedEdits[threadId]?.queuedId);
  const editing = !!editId && queue.some((item) => item.id === editId);
  const [line, setLine] = useState("");
  const last = useRef<string | null>(null);
  useEffect(() => {
    const view = queueView({ queue, queueHeld: held });
    const sig = `${queue.map((q) => (q.wake ? `${q.id}:${wakeLine(q.text)}` : q.id)).join(",")}|${held}|${editing}`;
    if (last.current === sig) return;
    const first = last.current === null;
    last.current = sig;
    if (!first) setLine(queuedAnnouncement(view, editing));
  }, [queue, held, editing]);
  return (
    <p className="sr-only" aria-live="polite" aria-atomic="true">
      {line}
    </p>
  );
}
