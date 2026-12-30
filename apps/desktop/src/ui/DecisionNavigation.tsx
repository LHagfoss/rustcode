import {
  availableDecisions,
  type DecisionNavigation,
  returnFromDecision,
  reviewRequest,
} from "../state/decisionNavigation";
import { useInboxItems } from "../state/inboxRead";
import { requestsOf } from "../state/pending";
import { useApp } from "../state/store";
import { isLoading } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { Pill } from "./primitives";

export function DecisionBar({
  decision,
  ref,
}: {
  decision: DecisionNavigation;
  ref: React.Ref<HTMLElement>;
}) {
  const { threadId, requestId } = decision;
  const items = useInboxItems(true);
  const title = useApp(
    (s) => s.threads[threadId]?.title ?? s.sessions.find((session) => session.id === threadId)?.title,
  );
  const { host } = splitThreadKey(threadId);
  const machine = useApp((s) => (host ? (s.machineNames[host] ?? host) : "This computer"));
  const connectedHosts = useApp((s) => s.connectedHosts);
  const offline = Boolean(host && !connectedHosts.includes(host));
  const loading = useApp((s) => isLoading(s.threads[threadId]));
  const pending = useApp((s) => {
    const thread = s.threads[threadId];
    return Boolean(
      thread && requestsOf(thread).some((request) => requestId === undefined || request.rpcId === requestId),
    );
  });
  const remaining = availableDecisions(useApp.getState(), items);
  const count = new Set(remaining.map((item) => item.threadId)).size;
  const next = remaining[0];
  const status = offline
    ? "Machine offline"
    : pending
      ? (title ?? "Pending request")
      : loading
        ? "Loading request…"
        : "Request no longer pending";

  return (
    <section
      ref={ref}
      aria-label="Review requests"
      className="flex flex-wrap items-center justify-between gap-2 rounded-block bg-surface px-3 py-2"
    >
      <div role="status" className="min-w-0 text-callout">
        <div className="truncate font-medium">{status}</div>
        <div className="truncate text-caption text-fg-muted">
          {!pending && title && `${title} · `}
          {machine} · {count} waiting {count === 1 ? "thread" : "threads"}
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        <Pill onClick={() => returnFromDecision(decision)}>Return to thread</Pill>
        {next && (!pending || offline) && !loading && (
          <Pill prominent onClick={() => reviewRequest(next.threadId, next.request)}>
            Next
          </Pill>
        )}
      </div>
    </section>
  );
}
