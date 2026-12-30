import { useCallback, useEffect, useRef, useState } from "react";
import type { DecisionNavigation } from "../state/decisionNavigation";
import { numberedRequests, requestsOf, useChildRequests } from "../state/pending";
import { questionKey } from "../state/questionDrafts";
import { useApp } from "../state/store";
import type { ThreadState } from "../state/thread";
import { ApprovalRow, AttentionCard, ChildRequestCard } from "./AttentionCards";
import { redirectFor } from "./DeclineNotice";
import { cx } from "./primitives";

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
    focusedDecision.current = decision;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "nearest" });
  }, [decision, focus]);

  if (!own.length && !children.length) return null;
  const keys = !settings && visibleHead === head;

  return (
    <section
      ref={setDock}
      aria-label="Pending requests"
      style={
        own.length + children.length > 1 ? { scrollbarColor: "var(--rc-scrollbar) transparent" } : undefined
      }
      className={cx(
        "relative z-30 max-h-[45dvh] w-full divide-y divide-border overflow-y-auto overscroll-contain p-0.5",
        deciding ? "rounded-block bg-surface shadow-1" : "rc-notice",
      )}
    >
      {numberedRequests(own).map(({ request, pending, number }, i) => {
        if (request.question && i > 0) return null;
        const props = { request, project: thread.cwd, pending, number };
        return (
          <div
            key={request.question ? questionKey(request) : request.rpcId}
            ref={i === 0 ? observeHead : undefined}
            tabIndex={request === focus ? -1 : undefined}
            data-review-request={request === focus ? "" : undefined}
            data-composer-question={request.question ? "" : undefined}
          >
            {i === 0 ? (
              <AttentionCard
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
          >
            <ChildRequestCard
              {...props}
              from={title}
              continuation={number > 1 && children[i - 1]?.thread === id}
              keys={keys && first && !request.asyncFollowUp}
            />
          </div>
        );
      })}
    </section>
  );
}
