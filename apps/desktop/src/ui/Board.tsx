// The Board: the threads as cards in four columns, Running, Needs you,
// Review and Settled, as an alternative to the list. Drag a card to Review or
// Settled (or use its buttons) to mark it; the engine moves merged worktree
// threads to Settled by itself. Idle threads stay in the list.

import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { projectName, type SessionSummary } from "../acp/types";
import { STATUS_LABEL, type ThreadStatus } from "../acp/v2";
import { assessApproval } from "../lib/approval";
import { requestDetail } from "../state/inbox";
import type { CostTotals } from "../state/pricing";
import { useShownThreads } from "../state/sidebarHidden";
import { selectThread, setThreadStatus, settleThread, statusOf, useApp } from "../state/store";
import { relativeAge } from "../state/thread";
import { RiskBadge } from "./AttentionCards";
import { DelegateTree, useDelegateCosts } from "./DelegateTree";
import { CircleCheck, Eye, GitBranch } from "./icons";
import { Undo2 } from "./iconsExtra";
import { ViewHeader } from "./MainHeader";
import { AnimatePresence, LayoutGroup, MotionRoot, m, SPRING_MORPH } from "./motion";
import { cx, Pill, Tooltip } from "./primitives";
import { RollingNumber } from "./RollingNumber";
import { StatusIcon } from "./Status";

export { ViewHeader };

const COLUMNS: { status: ThreadStatus; hint: string }[] = [
  { status: "running", hint: "A turn is running" },
  { status: "needs_input", hint: "Waiting on an approval or a question" },
  { status: "review", hint: "Ready for you to look at" },
  { status: "done", hint: "Finished, or its branch merged" },
];

function Card({
  session,
  status,
  costs,
}: {
  session: SessionSummary;
  status: ThreadStatus;
  /** The best-known cost of each thread, read once for the whole board. */
  costs: ReadonlyMap<string, CostTotals>;
}) {
  const harness = useApp((s) =>
    session.harness && session.harness !== "rustcode"
      ? (s.harnesses?.harnesses.find((h) => h.id === session.harness)?.name ?? session.harness)
      : undefined,
  );
  const request = useApp((s) => s.threads[session.id]?.permissions[0]);
  const risk = request && !request.question ? assessApproval(request, session.cwd ?? "") : null;
  const wt = session.worktree;
  return (
    <m.div
      layout
      layoutId={`board-card-${session.id}`}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={SPRING_MORPH}
      draggable
      onDragStart={(e) => {
        const dt = (e as unknown as React.DragEvent<HTMLDivElement>).dataTransfer;
        if (!dt) return;
        dt.setData("text/rustcode-thread", session.id);
        dt.effectAllowed = "move";
      }}
      className="group relative rounded-lg bg-surface-2 p-3 shadow-1 transition-[background-color,box-shadow] duration-150 ease-out hover:bg-surface-3"
    >
      <button type="button" onClick={() => selectThread(session.id)} className="block w-full text-left">
        <span className="line-clamp-2 text-body">{session.title || "New thread"}</span>
        {request && (
          <span className="mt-1.5 flex items-center gap-1.5 text-caption">
            {risk && risk.level !== "safe" && <RiskBadge risk={risk} />}
            <span className="min-w-0 flex-1 truncate text-warning">
              {request.question ? `Asks: ${request.question.text}` : requestDetail(request)}
            </span>
          </span>
        )}
        <span className="mt-1.5 flex flex-wrap items-center gap-1 text-caption text-fg-muted">
          {wt ? (
            <span className="flex max-w-full items-center gap-0.5 rounded-sm bg-fill-subtle px-1 font-mono text-caption">
              <GitBranch size={10} className="shrink-0" />
              <span className="truncate">{wt.branch}</span>
            </span>
          ) : (
            session.cwd && <span className="max-w-full truncate">{projectName(session.cwd)}</span>
          )}
          {harness && <span>· {harness}</span>}
          <span>· {relativeAge(session.updatedAt)}</span>
        </span>
      </button>
      <DelegateTree threadId={session.id} compact costs={costs} />
      {(status === "review" || status === "done") && (
        <div className="pointer-events-none absolute right-2 bottom-2 flex items-center gap-1 rounded-full bg-surface-3/95 p-0.5 opacity-0 transition-opacity duration-150 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100">
          {status === "review" ? (
            <Tooltip label="Settle">
              <Pill size="sm" aria-label="Settle" onClick={() => settleThread(session.id)}>
                <CircleCheck size={12} /> Settle
              </Pill>
            </Tooltip>
          ) : (
            <Tooltip label="Back to review">
              <Pill
                size="sm"
                aria-label="Back to review"
                onClick={() => void setThreadStatus(session.id, "review")}
              >
                <Eye size={12} /> Review
              </Pill>
            </Tooltip>
          )}
          <Tooltip label="Unsettle">
            <button
              type="button"
              aria-label="Unsettle"
              onClick={() => void setThreadStatus(session.id, "idle")}
              className="flex size-6 items-center justify-center rounded-full bg-fill hover:bg-fill-strong"
            >
              <Undo2 size={12} />
            </button>
          </Tooltip>
        </div>
      )}
    </m.div>
  );
}

export function Board() {
  const sessions = useShownThreads(useApp((s) => s.sessions));
  const costs = useDelegateCosts();
  const archived = useApp((s) => s.archived);
  const statuses = useApp(
    useShallow(
      (s) =>
        Object.fromEntries(s.sessions.map((x) => [x.id, statusOf(s, x.id)])) as Record<string, ThreadStatus>,
    ),
  );
  const [over, setOver] = useState<ThreadStatus | null>(null);
  const columns = useMemo(
    () =>
      COLUMNS.map((c) => ({
        ...c,
        items: sessions.filter((x) => !(x.id in archived) && statuses[x.id] === c.status),
      })),
    [sessions, archived, statuses],
  );
  const idle = sessions.filter((x) => !(x.id in archived) && statuses[x.id] === "idle").length;
  return (
    <main className="flex min-w-0 flex-1 flex-col" aria-label="Board" data-focus-area="main">
      <ViewHeader title="Board">
        <span className="text-caption text-fg-muted">{idle} idle in the list</span>
      </ViewHeader>
      <MotionRoot layout>
        <LayoutGroup id="board-cards">
          <div className="grid min-h-0 flex-1 grid-cols-4 gap-3 overflow-x-auto px-4 pb-4">
            {columns.map((c) => {
              const droppable = c.status === "review" || c.status === "done";
              return (
                <section
                  key={c.status}
                  aria-label={STATUS_LABEL[c.status]}
                  onDragOver={(e) => {
                    if (!droppable || !e.dataTransfer.types.includes("text/rustcode-thread")) return;
                    e.preventDefault();
                    setOver(c.status);
                  }}
                  onDragLeave={() => setOver(null)}
                  onDrop={(e) => {
                    setOver(null);
                    const id = e.dataTransfer.getData("text/rustcode-thread");
                    if (!id || !droppable) return;
                    if (c.status === "done") settleThread(id);
                    else void setThreadStatus(id, c.status as "review" | "idle");
                  }}
                  className={cx(
                    "flex min-h-0 min-w-[200px] flex-col rounded-xl bg-fill-subtle transition-[background-color,box-shadow] duration-150",
                    over === c.status && "bg-accent/10 shadow-[inset_0_0_0_1.5px_var(--rc-accent)]",
                  )}
                >
                  <Tooltip label={c.hint}>
                    <div className="flex items-center gap-1.5 px-3 pt-3 pb-2 font-semibold text-callout">
                      <StatusIcon status={c.status} size={12} />
                      {STATUS_LABEL[c.status]}
                      <RollingNumber value={c.items.length} className="font-normal text-fg-faint" />
                    </div>
                  </Tooltip>
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                    <AnimatePresence initial={false} mode="popLayout">
                      {c.items.map((x) => (
                        <Card key={x.id} session={x} status={c.status} costs={costs} />
                      ))}
                    </AnimatePresence>
                    {!c.items.length && (
                      <div className="flex flex-1 items-center justify-center px-2 py-8 text-center text-caption text-fg-faint">
                        {droppable ? "Drop a thread here" : "Nothing here"}
                      </div>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        </LayoutGroup>
      </MotionRoot>
    </main>
  );
}
