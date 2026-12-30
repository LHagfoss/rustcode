import { useCallback, useState } from "react";
import { numberedRequests, requestsOf, useChildRequests } from "../state/pending";
import { questionKey } from "../state/questionDrafts";
import { useApp } from "../state/store";
import type { ThreadState } from "../state/thread";
import { ApprovalRow, AttentionCard, ChildRequestCard } from "./AttentionCards";

export default function RequestDock({
  thread,
  dockRef,
}: {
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
  if (!own.length && !children.length) return null;
  const keys = !settings && visibleHead === head;

  return (
    <section
      ref={dockRef}
      aria-label="Pending requests"
      style={
        own.length + children.length > 1 ? { scrollbarColor: "var(--rc-scrollbar) transparent" } : undefined
      }
      className="relative z-30 max-h-[45dvh] w-full divide-y divide-border overflow-y-auto overscroll-contain rounded-block bg-surface p-0.5 shadow-1"
    >
      {numberedRequests(own).map(({ request, pending, number }, i) => {
        if (request.question && i > 0) return null;
        const props = { request, project: thread.cwd, pending, number };
        return (
          <div
            key={request.question ? questionKey(request) : request.rpcId}
            ref={i === 0 ? observeHead : undefined}
            data-composer-question={request.question ? "" : undefined}
          >
            {i === 0 ? (
              <AttentionCard {...props} keys={keys && !request.asyncFollowUp} />
            ) : (
              <ApprovalRow {...props} />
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
