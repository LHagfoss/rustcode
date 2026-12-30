import { useCallback, useEffect, useRef, useState } from "react";
import type { DecisionNavigation } from "../state/decisionNavigation";
import { numberedRequests, requestsOf, useChildRequests } from "../state/pending";
import { questionKey } from "../state/questionDrafts";
import { useApp } from "../state/store";
import type { ThreadState } from "../state/thread";
import { ApprovalRow, AttentionCard, ChildRequestCard } from "./AttentionCards";
import { redirectFor } from "./DeclineNotice";
import { ChevronDown } from "./icons";

export default function RequestDock({
  thread,
  deciding,
  onFeedback,
  dockRef,
  decision,
}: {
  deciding?: boolean;
  onFeedback?: () => void;
  decision?: DecisionNavigation;
  dockRef?: React.Ref<HTMLElement>;
  thread: Pick<ThreadState, "id" | "cwd" | "permissions" | "followUpQuestion">;
}) {
  const own = requestsOf(thread);
  const children = useChildRequests(thread.id);
  const settings = useApp((s) => s.settings !== null);
  const head = own[0] ?? children[0]?.request;
  const [visibleHead, setVisibleHead] = useState<typeof head>();
  const observeHead = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      const root = node.parentElement!;
      root.scrollTop = 0;
      let active = true;
      const observer = new IntersectionObserver(
        (entries) => {
          const entry = entries.at(-1);
          if (active) setVisibleHead(entry && entry.intersectionRatio >= 0.1 ? head : undefined);
        },
        { root, threshold: 0.1 },
      );
      observer.observe(node.querySelector("[data-approval-actions]") ?? node);
      return () => {
        active = false;
        observer.disconnect();
        setVisibleHead(undefined);
      };
    },
    [head],
  );
  const dock = useRef<HTMLElement>(null);
  const setDock = useCallback(
    (node: HTMLElement | null) => {
      dock.current = node;
      if (typeof dockRef === "function") return dockRef(node);
      if (dockRef) dockRef.current = node;
    },
    [dockRef],
  );
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const queue = (id: string, pending: number) =>
    pending > 1 ? (
      <button
        type="button"
        className="flex min-h-6 shrink-0 items-center gap-1 rounded-chip text-sub text-fg-muted tabular hover:text-fg pointer-coarse:min-h-9"
        aria-label={`Pending requests, 1 of ${pending}`}
        aria-expanded={!!expanded[id]}
        onClick={() => setExpanded((current) => ({ ...current, [id]: !current[id] }))}
      >
        1 of {pending} <ChevronDown size={14} className={expanded[id] ? "rotate-180" : undefined} />
      </button>
    ) : undefined;
  const focusedDecision = useRef<DecisionNavigation>(undefined);
  const focus =
    decision?.threadId === thread.id
      ? decision.requestId === undefined
        ? own[0]
        : own.find((request) => request.rpcId === decision.requestId)
      : undefined;
  useEffect(() => {
    if (!decision || !focus || focusedDecision.current === decision) return;
    const node = dock.current?.querySelector<HTMLElement>("[data-review-request]");
    if (!node) return;
    if (node.hidden && !expanded[thread.id]) {
      setExpanded((current) => ({ ...current, [thread.id]: true }));
      return;
    }
    focusedDecision.current = decision;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "nearest" });
  }, [decision, focus, expanded, thread.id]);

  if (!own.length && !children.length) return null;
  const keys = !settings && visibleHead === head;

  return (
    <section
      ref={setDock}
      aria-label="Pending requests"
      style={
        own.length + children.length > 1 ? { scrollbarColor: "var(--rc-scrollbar) transparent" } : undefined
      }
      className="relative z-30 max-h-[45dvh] w-full overflow-y-auto overscroll-contain rounded-block bg-surface p-0.5 shadow-1"
    >
      {numberedRequests(own).map(({ request, pending, number }, i) => {
        if (request.question && i > 0) return null;
        const props = { request, project: thread.cwd, pending, number };
        return (
          <div
            key={request.question ? questionKey(request) : request.rpcId}
            ref={i === 0 ? observeHead : undefined}
            hidden={number > 1 && !own[0]?.question && !expanded[thread.id]}
            tabIndex={request === focus ? -1 : undefined}
            data-review-request={request === focus ? "" : undefined}
            data-composer-question={request.question ? "" : undefined}
          >
            {i === 0 ? (
              <AttentionCard
                queue={queue(thread.id, pending)}
                onFeedback={!request.asyncFollowUp && redirectFor(request) ? onFeedback : undefined}
                writingFeedback={!deciding}
                {...props}
                keys={keys && !request.asyncFollowUp}
              />
            ) : (
              <ApprovalRow {...props} detailed={request === focus} />
            )}
          </div>
        );
      })}
      {children.map(({ thread: id, title, request, pending, number, project }, i) => {
        const first = !own.length && i === 0;
        const props = { request, pending, number, project };
        return (
          <div
            key={request.question ? questionKey(request) : `${id}:${request.rpcId}`}
            ref={first ? observeHead : undefined}
            hidden={number > 1 && !expanded[id]}
          >
            <ChildRequestCard
              {...props}
              from={title}
              queue={number === 1 ? queue(id, pending) : undefined}
              continuation={number > 1 && children[i - 1]?.thread === id}
              keys={keys && first && !request.asyncFollowUp}
            />
          </div>
        );
      })}
    </section>
  );
}
