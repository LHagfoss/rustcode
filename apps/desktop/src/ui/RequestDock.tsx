import { useCallback, useState } from "react";
import { proposedPlan } from "../lib/approval";
import { numberedRequests, requestsOf, useChildRequests } from "../state/pending";
import { useApp } from "../state/store";
import type { ThreadState } from "../state/thread";
import { ApprovalNotice, ApprovalRow, AttentionCard, ChildRequestCard } from "./AttentionCards";

export default function RequestDock({
  thread,
}: {
  thread: Pick<ThreadState, "id" | "cwd" | "permissions" | "followUpQuestion">;
}) {
  const own = requestsOf(thread);
  const children = useChildRequests(thread.id);
  const settings = useApp((s) => s.settings !== null);
  const [visible, setVisible] = useState(true);
  const observeHead = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    const root = node.parentElement!;
    root.scrollTop = 0;
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(!!entry && entry.intersectionRatio >= 0.1),
      { root, threshold: 0.1 },
    );
    observer.observe(node.querySelector("[data-approval-actions]") ?? node);
    return () => observer.disconnect();
  }, []);
  if (!own.length && !children.length) return null;
  const keys = !settings && visible;

  return (
    <section
      aria-label="Pending requests"
      className="relative z-30 max-h-[45dvh] w-full overflow-y-auto overscroll-contain rounded-block bg-surface shadow-1"
    >
      {numberedRequests(own).map(({ request, pending, number }, i) => {
        if (request.question && i > 0) return null;
        const props = { request, project: thread.cwd, pending, number };
        const plan = proposedPlan(request) !== undefined;
        return (
          <div
            key={request.rpcId}
            ref={i === 0 ? observeHead : undefined}
            data-composer-question={request.question ? "" : undefined}
          >
            {(i > 0 || plan) && (
              <div className="px-3 py-1">
                <ApprovalRow {...props} />
              </div>
            )}
            {i === 0 &&
              (request.question || request.secret ? (
                <AttentionCard {...props} keys={keys && !request.asyncFollowUp} />
              ) : (
                <ApprovalNotice {...props} keys={keys} embedded={!plan} />
              ))}
          </div>
        );
      })}
      {children.map(({ thread: id, title, request, pending, number, project }, i) => {
        const first = !own.length && i === 0;
        const props = { request, pending, number, project };
        return (
          <div key={`${id}:${request.rpcId}`} className="py-1" ref={first ? observeHead : undefined}>
            {proposedPlan(request) !== undefined && (
              <div className="px-3">
                <ApprovalRow {...props} />
              </div>
            )}
            <ChildRequestCard {...props} from={title} keys={keys && first && !request.asyncFollowUp} />
          </div>
        );
      })}
    </section>
  );
}
