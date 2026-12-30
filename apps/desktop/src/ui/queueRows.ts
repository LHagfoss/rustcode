import type { Link } from "../state/orchestration";
import { isQueuedNotice, queueView } from "../state/queue";
import { steeringOf, turnState } from "../state/store";
import { noticeLine, type ThreadState } from "../state/thread";
import type { Row } from "./Transcript";

export function queueRows(thread: ThreadState, links: readonly Link[], live?: Row): Row[] {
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
  if (live) out.push(live);
  return out;
}
