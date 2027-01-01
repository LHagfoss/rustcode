// The threads a thread delegated to, drawn as a tree: each row is a mark of the
// harness, the thread's name, what it is doing, how long its branch worked and
// what it cost, with the threads that node started indented under it behind a
// tree line. A branch that finished folds to one line; opening a node folds the
// one that was open, so the panel never becomes a wall of rows. The title opens
// the thread, the reply button shows its last answer in place, and a Board card
// reads the same tree as one summary line (state/delegates.ts has the rules).

import { type ReactNode, useMemo, useState } from "react";
import { parseUsageReport } from "../acp/rustcode";
import { Method } from "../acp/types";
import type { ThreadStatus } from "../acp/v2";
import { useNow } from "../lib/useNow";
import { reviewRequest } from "../state/decisionNavigation";
import {
  AGENT_WORD,
  type AgentState,
  branchWord,
  costLabel,
  type DelegateRead,
  type DelegateView,
  delegateCount,
  delegateTree,
  delegateViews,
  forestTotal,
  timeLabel,
} from "../state/delegates";
import { type CostTotals, costOf } from "../state/pricing";
import { selectThread, useApp } from "../state/store";
import { isRunning, stripHarnessMarkup } from "../state/thread";
import { useAvailableThread } from "../state/threadMachines";
import { deliveredDone } from "../state/transcriptDelegates";
import { AgentAvatar, AgentTip } from "./AgentViews";
import { ChevronRight } from "./icons";
import { ListTree, MessageSquareText } from "./iconsExtra";
import { cx, Tooltip } from "./primitives";
import { ReplySegments } from "./ReplySegments";
import { useEngineData } from "./settingsKit";

/** What each delegate thread's own turns cost, from the same read Statistics uses. */
export function useDelegateCosts(): ReadonlyMap<string, CostTotals> {
  const report = useEngineData(Method.dataUsage, parseUsageReport, { groupBy: "thread" });
  return useMemo(() => {
    const costs = new Map<string, CostTotals>();
    for (const row of report.data?.rows ?? []) {
      if (!row.thread) continue;
      costs.set(
        row.thread,
        costOf({
          harness: row.modelHarness ?? row.harness,
          // A thread is estimated only when all its turns ran one harness and model.
          model: row.modelHarness ? row.model : undefined,
          totals: row,
        }),
      );
    }
    return costs;
  }, [report.data]);
}

/** What the store says of one delegate right now. */
interface Reading {
  /** When the approval it waits on was asked. */
  askedAt?: number;
  running: boolean;
  completed: boolean;
  /** The status the engine listed for it, which outlives a restart of this app. */
  listed?: ThreadStatus;
}

const ACTIVITY_SEP = "\u0001";
const FIELD_SEP = "\u0000";

/**
 * The tree of a thread's delegates, with the live readings its rows need. The
 * selector returns one string, so a streamed chunk somewhere else does not
 * redraw the tree: only a delegate starting, stopping or asking does.
 */
function useDelegateViews(
  threadId: string,
  costs: ReadonlyMap<string, CostTotals> | undefined,
  clock = true,
) {
  const links = useApp((s) => s.links.links);
  const sessions = useApp((s) => s.sessions);
  const nodes = useMemo(() => delegateTree(threadId, links), [threadId, links]);
  const flat = useMemo(() => flattenNodes(nodes), [nodes]);
  // The list's own answer, which changes rarely, stays out of the selector below.
  const listed = useMemo(() => new Map(sessions.map((session) => [session.id, session.status])), [sessions]);
  const activity = useApp((s) =>
    flat
      .map(({ id, link }) => {
        const thread = s.threads[id];
        const completed = deliveredDone(link, s.threads[link.orchestrator]?.items);
        return [id, thread?.permissions[0]?.at ?? "", isRunning(thread) ? 1 : 0, completed ? 1 : 0].join(
          FIELD_SEP,
        );
      })
      .join(ACTIVITY_SEP),
  );
  const readings = useMemo(() => {
    const map = new Map<string, Reading>();
    for (const entry of activity.split(ACTIVITY_SEP)) {
      if (!entry) continue;
      const [id, asked, running, completed] = entry.split(FIELD_SEP);
      if (!id) continue;
      map.set(id, {
        askedAt: asked ? Number(asked) : undefined,
        running: running === "1",
        completed: completed === "1",
        listed: listed.get(id),
      });
    }
    return map;
  }, [activity, listed]);
  // A row only ticks while a thread works: a waiting one holds still, and a
  // finished branch has nothing to count.
  const ticking = useMemo(
    () =>
      flat.some((node) => {
        const reading = readings.get(node.id);
        return (
          node.link.state === "working" ||
          node.link.state === "queued" ||
          !!reading?.running ||
          reading?.listed === "running"
        );
      }),
    [flat, readings],
  );
  const now = useNow(clock && ticking);
  const byId = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  const read: DelegateRead = {
    now,
    title: (id, link) => byId.get(id)?.title ?? link.targetTitle,
    harness: (id, link) => byId.get(id)?.harness ?? link.harness,
    completed: (id) => readings.get(id)?.completed,
    activity: (id) => {
      const reading = readings.get(id);
      if (reading?.askedAt !== undefined) return "needs_input";
      if (reading?.running) return "running";
      return reading?.listed;
    },
    waitingSince: (id, link) => readings.get(id)?.askedAt ?? link.waitingSince,
    cost: (id) => costs?.get(id),
  };
  return delegateViews(nodes, read);
}

function flattenNodes(nodes: ReturnType<typeof delegateTree>): ReturnType<typeof delegateTree> {
  return nodes.flatMap((node) => [node, ...flattenNodes(node.children)]);
}

const STATE_TINT: Partial<Record<AgentState, string>> = {
  working: "text-accent",
  needs: "text-warning",
  failed: "text-danger",
};

function DelegateLink({
  view,
  label,
  ariaLabel,
  className,
  children,
}: {
  view: DelegateView;
  label: ReactNode;
  ariaLabel?: string;
  className: string;
  children: ReactNode;
}) {
  const target = useAvailableThread(view.id);
  return (
    <Tooltip label={target ? label : `Thread unavailable · ${view.title}`}>
      {target ? (
        <button
          type="button"
          className={className}
          aria-label={ariaLabel}
          onClick={() => (view.state === "needs" ? reviewRequest(target) : selectThread(target))}
        >
          {children}
        </button>
      ) : (
        <span className={className}>{children}</span>
      )}
    </Tooltip>
  );
}

/** One node's line, and the rows of what it started when it is open, under a tree line. */
function DelegateRow({
  view,
  depth,
  ancestors,
  openPath,
  answerId,
  onOpen,
  onAnswer,
}: {
  view: DelegateView;
  depth: number;
  /** The nodes above it, so opening it keeps them open. */
  ancestors: string[];
  /** The one branch that is open, from its top down. */
  openPath: readonly string[];
  answerId: string | undefined;
  onOpen: (id: string, above: string[]) => void;
  onAnswer: (id: string) => void;
}) {
  const open = openPath.includes(view.id);
  const showAnswer = answerId === view.id;
  const hasChildren = view.children.length > 0;
  const answer = view.link.answer ? stripHarnessMarkup(view.link.answer).trim() : "";
  const time = timeLabel(view.total.ms);
  const cost = costLabel(view.total.usd, view.total.estimated);
  const summary = hasChildren ? `${view.total.threads} threads · ${branchWord(view.total)}` : undefined;
  return (
    <div className="relative">
      <div className="group relative flex min-w-0 items-center gap-2 rounded-md py-1 pr-0.5 pl-2 hover:bg-fill-subtle">
        {depth > 0 && <span aria-hidden className="absolute top-1/2 -left-2 h-px w-2 bg-border" />}
        <AgentAvatar harness={view.harness} state={view.state} />
        <DelegateLink
          view={view}
          ariaLabel={`Open ${view.title}`}
          className="min-w-0 flex-1 truncate text-left font-medium text-fg text-sub"
          label={
            <AgentTip
              title={view.title}
              relationship={summary ?? "Thread it started"}
              state={view.state}
              elapsed={`${time} · ${cost}`}
              task={view.task}
            />
          }
        >
          {view.title}
        </DelegateLink>
        {/* A fixed width as well as fixed time and cost columns: "Done" is not "Needs you",
            and the numbers after it must not move with the word. */}
        <span
          className={cx(
            "w-16 shrink-0 truncate text-right text-caption",
            STATE_TINT[view.state] ?? "text-fg-muted",
          )}
        >
          {AGENT_WORD[view.state]}
        </span>
        <span className="w-12 shrink-0 text-right text-caption text-fg-muted tabular">{time}</span>
        <span className="w-14 shrink-0 text-right text-caption text-fg-muted tabular">{cost}</span>
        {/* Both slots are on every row, used or not: a leaf's time and cost must land on the
            same columns as its siblings' and its parent's, at every depth. */}
        <span className="flex size-[22px] shrink-0 items-center justify-center">
          {answer && (
            <Tooltip label={showAnswer ? "Hide its last answer" : "Show its last answer"}>
              <button
                type="button"
                aria-label={showAnswer ? `Hide ${view.title}'s answer` : `Show ${view.title}'s answer`}
                aria-expanded={showAnswer}
                onClick={() => onAnswer(view.id)}
                className={cx(
                  "flex size-[22px] rc-icon-button",
                  !showAnswer && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
                )}
              >
                <MessageSquareText size={12} />
              </button>
            </Tooltip>
          )}
        </span>
        <span className="flex size-[22px] shrink-0 items-center justify-center">
          {hasChildren && (
            <button
              type="button"
              aria-label={open ? `Fold ${view.title}` : `Unfold ${view.title}`}
              aria-expanded={open}
              onClick={() => onOpen(view.id, ancestors)}
              className="flex size-[22px] rc-icon-button"
            >
              <ChevronRight
                size={14}
                aria-hidden
                className={cx("transition-transform duration-200", open && "rotate-90")}
              />
            </button>
          )}
        </span>
      </div>
      {showAnswer && answer && (
        <div className="rc-expand mb-1 ml-8 max-h-48 overflow-y-auto rounded-xl bg-surface p-3">
          <ReplySegments text={answer} className="text-callout" />
        </div>
      )}
      {open && hasChildren && (
        <div className="rc-expand ml-3 flex flex-col border-border border-l pl-2">
          {view.children.map((child) => (
            <DelegateRow
              key={child.id}
              view={child}
              depth={depth + 1}
              ancestors={[...ancestors, view.id]}
              openPath={openPath}
              answerId={answerId}
              onOpen={onOpen}
              onAnswer={onAnswer}
            />
          ))}
        </div>
      )}
    </div>
  );
}

const DELEGATE_TIP_LIMIT = 6;

/** Every delegate of a branch, indented, for a hover tip. */
function DelegateTip({ views }: { views: readonly DelegateView[] }) {
  const rows: { view: DelegateView; depth: number }[] = [];
  const walk = (list: readonly DelegateView[], depth: number) => {
    for (const view of list) {
      rows.push({ view, depth });
      walk(view.children, depth + 1);
    }
  };
  walk(views, 0);
  const shown = rows.slice(0, DELEGATE_TIP_LIMIT);
  const hidden = rows.length - shown.length;
  return (
    <div className="flex flex-col gap-0.5">
      {shown.map(({ view, depth }) => (
        <span key={view.id} className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: depth * 10 }}>
          <span className={cx("shrink-0", STATE_TINT[view.state] ?? "text-fg-muted")}>
            {AGENT_WORD[view.state]}
          </span>
          <span className="min-w-0 flex-1 truncate text-fg-muted">{view.title}</span>
          <span className="shrink-0 text-fg-faint tabular">{timeLabel(view.total.ms)}</span>
          <span className="shrink-0 text-fg-faint tabular">
            {costLabel(view.total.usd, view.total.estimated)}
          </span>
        </span>
      ))}
      {hidden > 0 && <span className="text-caption text-fg-faint">+{hidden} more</span>}
    </div>
  );
}

/**
 * A thread's delegates: the full tree in the right panel, or one sum line for a
 * Board card (`compact`). The costs are read once by the caller that draws many
 * of them, so a board of cards is one read, not one per card.
 */
export function DelegateTree({
  threadId,
  compact = false,
  costs,
}: {
  threadId: string;
  /** One line: how many delegates, what they do and what the branch cost. */
  compact?: boolean;
  costs?: ReadonlyMap<string, CostTotals>;
}) {
  const views = useDelegateViews(threadId, costs);
  // The branch the reader opened, as the path down to it: opening a node folds
  // what was open beside it, while the nodes above it stay open around it.
  const [openPath, setOpenPath] = useState<string[]>(() => {
    const live = views.find((view) => view.children.length && !view.total.finished);
    return live ? [live.id] : [];
  });
  const [answerId, setAnswerId] = useState<string | undefined>(undefined);

  if (compact) {
    if (!views.length) return null;
    const total = forestTotal(views);
    const word = branchWord(total);
    return (
      <Tooltip label={<DelegateTip views={views} />}>
        <span className="mt-1 flex min-w-0 items-center gap-1 text-caption text-fg-muted">
          <ListTree size={12} aria-hidden className="shrink-0 text-fg-faint" />
          <span className="shrink-0 tabular">
            {total.threads} {total.threads === 1 ? "delegate" : "delegates"}
          </span>
          <span className="min-w-0 truncate">· {word}</span>
          <span className="ml-auto shrink-0 text-fg-faint tabular">
            {costLabel(total.usd, total.estimated)}
          </span>
        </span>
      </Tooltip>
    );
  }

  if (!views.length) return null;
  return (
    <div role="group" aria-label="Delegated threads" className="flex flex-col gap-px py-0.5">
      {views.map((view) => (
        <DelegateRow
          key={view.id}
          view={view}
          depth={0}
          ancestors={[]}
          openPath={openPath}
          answerId={answerId}
          onOpen={(id, above) => setOpenPath((open) => (open.includes(id) ? above : [...above, id]))}
          onAnswer={(id) => setAnswerId((open) => (open === id ? undefined : id))}
        />
      ))}
    </div>
  );
}

export function useDelegateTotal(threadId: string) {
  return forestTotal(useDelegateViews(threadId, undefined, false));
}

export function DelegatePreview({ threadId }: { threadId: string }) {
  const views = useDelegateViews(threadId, undefined);
  const agents: DelegateView[] = [];
  const visit = (view: DelegateView) => {
    agents.push(view);
    view.children.forEach(visit);
  };
  views.forEach(visit);
  const active = agents
    .filter((view) => view.state === "needs" || view.state === "working")
    .sort((a, b) => Number(b.state === "needs") - Number(a.state === "needs"));
  const previous = agents.filter((view) => view.state !== "needs" && view.state !== "working");
  const renderAgent = (view: DelegateView) => (
    <DelegateLink
      key={view.id}
      view={view}
      label={view.title}
      className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-callout enabled:hover:bg-fill-subtle"
    >
      <AgentAvatar harness={view.harness} state={view.state} className="size-5" />
      <span className="min-w-0 flex-1 truncate">{view.title}</span>
      <span className={cx("shrink-0 text-caption", STATE_TINT[view.state] ?? "text-fg-muted")}>
        {AGENT_WORD[view.state]}
      </span>
    </DelegateLink>
  );
  const heading = "px-2 pt-1 font-medium text-caption text-fg-muted";
  return (
    <section aria-label="Delegates" className="flex flex-col gap-1">
      {active.length > 0 && <h3 className={heading}>Working</h3>}
      {active.map(renderAgent)}
      {previous.length > 0 && <h3 className={heading}>Finished</h3>}
      {previous.map(renderAgent)}
    </section>
  );
}

/** A thread's delegates, named for a `Started` heading: one count for the whole branch. */
export function delegateBranchCount(threadId: string, links: Parameters<typeof delegateTree>[1]): number {
  return delegateCount(delegateTree(threadId, links));
}
