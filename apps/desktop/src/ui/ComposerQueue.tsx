import type { Link } from "../state/orchestration";
import { isQueuedNotice, queueView } from "../state/queue";
import { steeringOf, turnState, useApp } from "../state/store";
import { noticeLine, type ThreadState } from "../state/thread";
import { LeavingQueuedRow, QueuedMessageRow, ResumeQueueRow } from "./QueuedMessages";
import { NoticeRow, WakeRow } from "./Rows";
import type { Row } from "./Transcript";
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
  for (const item of thread.departing ?? []) out.push({ key: `leaving-${item.id}`, leaving: item });
  return out;
}

export function QueueEntry({ row, thread }: { row: Row; thread: ThreadState }) {
  if (row.queued) return <QueuedMessageRow threadId={thread.id} {...row.queued} />;
  if (row.queueWake) return <WakeRow text={row.queueWake.text} flat cwd={thread.cwd} />;
  if (row.queueNotice)
    return (
      <NoticeRow
        flat
        cwd={thread.cwd}
        item={{ kind: "notice", id: row.key, text: row.queueNotice.line, tone: "info" }}
      />
    );
  if (row.resume) return <ResumeQueueRow threadId={row.resume.threadId} count={row.resume.count} />;
  return row.leaving ? <LeavingQueuedRow item={row.leaving} /> : null;
}

export function ComposerQueue({ thread }: { thread: ThreadState }) {
  const links = useApp((s) => s.links.links);
  const rows = queueRows(thread, links);
  if (!rows.length) return null;
  return (
    <section
      aria-label="Message queue"
      className="rc-queue elevated flex max-h-[24vh] flex-col gap-2 overflow-y-auto overscroll-contain rounded-md p-3"
    >
      {rows.map((row) => (
        <div key={row.key} className="shrink-0">
          <QueueEntry row={row} thread={thread} />
        </div>
      ))}
    </section>
  );
}
