// The side panel's home, Multica-style: foldable sections on one card with no tabs. A header names
// the thread; then its rows, to-dos, usage (context, totals, plan limits) and its work (changes,
// pull requests, turns), drawn by ui/threadInfo/ThreadInfoBody.tsx from the pieces kept here. The
// full diff and pull list open from their sections (ui/RightPanel.tsx).

import {
  type ReactElement,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { pullErrorTitle } from "../acp/rustcode";
import { type GitChanges, openExternal } from "../lib/native";
import { turnItemsByEnd } from "../state/fold";
import { changesOn } from "../state/machineChanges";
import { formatCost } from "../state/pricing";
import { PULL_LIMIT, pullScope, usePullList } from "../state/pullQueries";
import { showPanel, useApp } from "../state/store";
import { formatDuration, type TranscriptItem } from "../state/thread";
import { type TurnCompletion, turnCompletion } from "../state/threadFormat";
import { ChevronDown, ChevronLeft, ChevronRight, CircleCheck, CircleX } from "./icons";
import { CircleSlash } from "./iconsExtra";
import { PullRow } from "./OverviewPulls";
import {
  pullsForBranches,
  type OverviewSection as SectionId,
  type TurnEntry,
  turnEntries,
  turnHasTrace,
} from "./overview";
import { cx, Tooltip } from "./primitives";
import { type LogTurn, TurnEvents } from "./TurnEvents";
import { TurnTrace } from "./TurnTrace";
import { ThreadInfoBody } from "./threadInfo/ThreadInfoBody";
import { useThreadInfo } from "./threadInfo/useThreadInfo";
import { turnCost } from "./threadTotals";

/**
 * The thread's working tree against HEAD, read on its machine once its turn ends, so a finished turn counts. Only
 * the counts and branch: the panel shows no diff here. Another folder starts empty, so the previous
 * thread's branch is never shown under this one while the read is out.
 */
export function useChanges(host: string, cwd: string | undefined, running: boolean) {
  const [changes, setChanges] = useState<{ at: string; changes: GitChanges | null } | null>(null);
  const at = `${host}\u0000${cwd ?? ""}`;
  useEffect(() => {
    if (!cwd || running) return;
    let alive = true;
    void changesOn(host, cwd, { summary: true }).then(
      (result) => alive && setChanges({ at, changes: result }),
      () => alive && setChanges(null),
    );
    return () => {
      alive = false;
    };
  }, [at, host, cwd, running]);
  return changes && changes.at === at ? changes.changes : null;
}

/** What the thread did, counted from its transcript: messages typed, tool calls, first message. */
export function threadCounts(items: readonly TranscriptItem[]) {
  let messages = 0;
  let tools = 0;
  let startedAt: number | undefined;
  for (const item of items) {
    if (item.kind === "user") {
      if (item.wake || item.continued) continue;
      messages++;
      if (startedAt === undefined && item.at) startedAt = item.at;
    } else if (item.kind === "tool") tools++;
  }
  return { messages, tools, startedAt };
}

type ItemFacts = {
  items?: readonly TranscriptItem[];
  running: boolean;
  counts: ReturnType<typeof threadCounts>;
  entries: TurnEntry[];
  /** `entries` as text, kept so each new transcript serializes only its own turns to compare. */
  entriesText?: string;
};
const NO_ITEMS: readonly TranscriptItem[] = [];

/**
 * The counts and finished turns a thread's details show, as the same objects while they read the
 * same: a streamed chunk replaces the items but changes neither, so the panel does not redraw.
 */
export function itemFacts(
  last: ItemFacts,
  items: readonly TranscriptItem[] | undefined,
  running: boolean,
): ItemFacts {
  if (items === last.items && running === last.running) return last;
  const counts = threadCounts(items ?? []);
  const entries = turnEntries(items ?? [], running);
  const sameCounts =
    counts.messages === last.counts.messages &&
    counts.tools === last.counts.tools &&
    counts.startedAt === last.counts.startedAt;
  const entriesText = JSON.stringify(entries);
  const sameEntries = entriesText === (last.entriesText ?? JSON.stringify(last.entries));
  if (sameCounts && sameEntries) return { ...last, items, running, entriesText };
  return {
    items,
    running,
    counts: sameCounts ? last.counts : counts,
    entries: sameEntries ? last.entries : entries,
    entriesText,
  };
}

/** The selected thread's details: what it is, its to-dos and usage, then its work (`ui/threadInfo/`). */
export default function ThreadDetails({ className }: { className?: string } = {}) {
  const info = useThreadInfo();
  return (
    <div
      className={cx("flex min-h-0 flex-1 flex-col overflow-y-auto gap-3 px-1 pb-2 [&>*]:shrink-0", className)}
    >
      {info ? (
        <ThreadInfoBody key={info.id} info={info} />
      ) : (
        <p className="px-3 py-4 text-center text-callout text-fg-muted">Open a thread to see its details.</p>
      )}
    </div>
  );
}

/** The pulls opened from a thread's branch, read on its machine (`host`, `""` for this one). */
export function useBranchPulls(
  host: string,
  cwd: string | undefined,
  branch: string | undefined,
  enabled = true,
) {
  const branches = useMemo(() => (branch ? [branch] : []), [branch]);
  const { data, error } = usePullList(pullScope(host, cwd), "all", {
    limit: PULL_LIMIT,
    enabled: enabled && !!branch,
  });
  const rows = useMemo(() => pullsForBranches(data, branches), [data, branches]);
  return { rows, error };
}

/** The pulls opened from the thread's branch, on Thread info's screen of its own. */
export function PullsSection({
  cwd,
  host,
  branch,
  folded,
  onToggle,
  onBack,
}: {
  cwd: string | undefined;
  /** The paired computer the thread runs on, `""` for this one: `gh` reads the folder there. */
  host: string;
  branch: string | undefined;
  folded: boolean;
  onToggle: (id: SectionId) => void;
  onBack?: () => void;
}) {
  const { rows, error } = useBranchPulls(host, cwd, branch);
  const openAll = () => showPanel("pulls");
  return (
    <Section
      id="pulls"
      title="Pull requests"
      count={rows.length || undefined}
      folded={folded}
      onToggle={onToggle}
      onBack={onBack}
      action={
        <div className="flex items-center gap-0.5">
          <OpenButton label="Issues" onClick={() => showPanel("issues")} />
          <OpenButton label="All" tip="All pull requests" onClick={openAll} />
        </div>
      }
    >
      {rows.map((pull) => (
        <PullRow
          key={pull.number}
          pull={pull}
          onOpen={() => (pull.url ? openExternal(pull.url) : openAll())}
        />
      ))}
      {rows.length === 0 && (
        <p className="flex min-h-7 items-center px-2 text-callout text-fg-muted">
          {error ? pullErrorTitle(error.code) : branch ? "None for this branch yet." : "No branch yet."}
        </p>
      )}
    </Section>
  );
}

/** The event log of every turn rather than one. */
const ALL = "all";

/** A turn's outcome: its icon, its colour and what its tip says. */
const OUTCOME = {
  completed: { icon: CircleCheck, tone: "text-success", label: "Completed" },
  cancelled: { icon: CircleSlash, tone: "text-fg-muted", label: "Cancelled" },
  failed: { icon: CircleX, tone: "text-danger", label: "Failed" },
} as const;

/** A turn's price: reported, else estimated (marked `~`), else nothing rather than a placeholder. */
function turnPrice(
  turn: TurnEntry,
  harness: string | undefined,
  model: string | undefined,
): string | undefined {
  const cost = turnCost(turn, harness, model);
  if (!cost) return undefined;
  return `${cost.estimated ? "~" : ""}${formatCost(cost.usd)}`;
}

/** Finished turns, newest first. Open a row for its messages and calls. */
export function TurnsSection({
  turns: oldestFirst,
  threadId,
  running,
  model,
  harness,
  rawModel,
  folded,
  onToggle,
  onBack,
}: {
  turns: readonly TurnEntry[];
  threadId: string;
  running?: boolean;
  model?: string;
  harness?: string;
  /** The model's id as the harness names it, for list prices. */
  rawModel?: string;
  folded: boolean;
  onToggle: (id: SectionId) => void;
  onBack?: () => void;
}) {
  const turns = useMemo(() => [...oldestFirst].reverse(), [oldestFirst]);
  const [open, setOpen] = useState<string | null>(null);
  const items = useApp((s) => s.threads[threadId]?.items) ?? NO_ITEMS;
  const checks = useMemo(() => turnChecks(items), [items]);
  const byEnd = useMemo(() => turnItemsByEnd(items, undefined, running), [items, running]);
  const ends = useMemo(() => {
    const map = new Map<string, Extract<TranscriptItem, { kind: "turnEnd" }>>();
    for (const item of items) if (item.kind === "turnEnd") map.set(item.id, item);
    return map;
  }, [items]);
  const opened = open && open !== ALL ? turns.find((turn) => turn.id === open) : undefined;
  const openedEnd = opened ? ends.get(opened.id) : undefined;
  const logTurn = (turn: (typeof turns)[number]): LogTurn => ({ ...turn, items: byEnd[turn.id] ?? [] });
  const log =
    open === ALL
      ? { title: "All turns", turns: [...turns].reverse().map(logTurn) }
      : opened
        ? { title: opened.prompt, turns: [logTurn(opened)] }
        : undefined;
  return (
    <Section
      id="log"
      title="Turns"
      count={turns.length || undefined}
      action={
        turns.length > 1 ? (
          <Tooltip label="Open the transcript for all turns">
            <button
              type="button"
              onClick={() => setOpen(ALL)}
              className="flex h-6 items-center rounded-full px-2 text-caption text-fg-muted hover:bg-fill hover:text-fg"
            >
              All turns
            </button>
          </Tooltip>
        ) : undefined
      }
      folded={folded}
      onToggle={onToggle}
      onBack={onBack}
      grow
    >
      <PanelScroll label="Turn history">
        {turns.length === 0 && (
          <p className="flex min-h-7 items-center px-2 text-callout text-fg-muted">No turns yet.</p>
        )}
        {turns.map((turn) => {
          const outcome = OUTCOME[turn.outcome];
          const Icon = outcome.icon;
          return (
            <button
              key={turn.id}
              type="button"
              aria-haspopup="dialog"
              onClick={() => setOpen(turn.id)}
              className="flex w-full items-center gap-2 rounded-full px-2 py-1.5 text-left hover:bg-fill-subtle"
            >
              <span
                role="img"
                aria-label={outcome.label}
                className={cx("flex size-4 shrink-0 items-center justify-center", outcome.tone)}
              >
                <Icon size={13} />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-callout">{turn.prompt}</span>
                <span className="truncate text-caption text-fg-muted tabular">
                  {[
                    turn.origin,
                    turn.elapsedMs === undefined ? undefined : formatDuration(turn.elapsedMs),
                    turnPrice(turn, harness, rawModel),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              {checks.get(turn.id) && <TurnChecks checks={checks.get(turn.id)!} />}
              <ChevronRight size={14} className="shrink-0 text-fg-muted" />
            </button>
          );
        })}
      </PanelScroll>
      {log && (
        <TurnEvents
          open
          onOpenChange={(next) => !next && setOpen(null)}
          title={log.title}
          turns={log.turns}
          trace={
            openedEnd && opened && turnHasTrace(opened) ? (
              <TurnTrace end={openedEnd} items={byEnd[opened.id]} model={model} />
            ) : undefined
          }
        />
      )}
    </Section>
  );
}

type Checks = TurnCompletion["checks"];

/** Each finished turn's checks, by the id of its end, for the turns that ran any. */
function turnChecks(items: readonly TranscriptItem[]): Map<string, Checks> {
  const map = new Map<string, Checks>();
  items.forEach((item, index) => {
    if (item.kind !== "turnEnd") return;
    const checks = turnCompletion(items as TranscriptItem[], index)?.checks;
    if (checks?.length) map.set(item.id, checks);
  });
  return map;
}

const TURN_CHECKS_TIP_LIMIT = 5;

/** A turn's checks in one mark: green when they all passed, red with the count when some failed. */
function TurnChecks({ checks }: { checks: Checks }) {
  const failed = checks.filter((c) => c.outcome === "failed").length;
  const passed = !failed && checks.every((c) => c.outcome === "passed");
  if (!failed && !passed) return null;
  const shown = checks.slice(0, TURN_CHECKS_TIP_LIMIT);
  const hidden = checks.length - shown.length;
  return (
    <Tooltip
      label={
        <span className="flex flex-col gap-0.5">
          {shown.map((c) => (
            <span key={c.command} className="flex min-w-0 items-center gap-1.5">
              <span className={cx("shrink-0", c.outcome === "failed" ? "text-danger" : "text-success")}>
                {c.outcome === "failed" ? "✕" : "✓"}
              </span>
              <span className="truncate font-mono text-caption text-fg-muted">{c.command}</span>
            </span>
          ))}
          {hidden > 0 && <span className="text-caption text-fg-muted">+{hidden} more</span>}
        </span>
      }
    >
      <span
        role="img"
        aria-label={failed ? `${failed} checks failed` : "Checks passed"}
        className={cx(
          "flex shrink-0 items-center gap-1 text-caption",
          failed ? "text-danger" : "text-success",
        )}
      >
        {failed ? <CircleX size={12} /> : <CircleCheck size={12} />}
        {failed ? failed : null}
      </span>
    </Tooltip>
  );
}

export function PanelScroll({ children, label }: { children: ReactNode; label: string }) {
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = viewport.current;
    const rows = content.current;
    if (!node || !rows) return;

    const update = () => {
      node.toggleAttribute("data-more-above", node.scrollTop > 1);
      node.toggleAttribute("data-more-below", node.scrollHeight - node.clientHeight - node.scrollTop > 1);
    };
    const observer = new ResizeObserver(update);
    observer.observe(node);
    observer.observe(rows);
    node.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      observer.disconnect();
      node.removeEventListener("scroll", update);
    };
  }, []);

  return (
    <div
      ref={viewport}
      role="region"
      aria-label={label}
      className="turn-history min-h-0 flex-1 overflow-y-auto overscroll-y-contain scroll-py-5"
    >
      <div ref={content} className="py-1">
        {children}
      </div>
    </div>
  );
}

/** A section's way to its full view: the diff, the pull list. */
/** A quiet text link in a section heading: its word says where it goes, so two never read alike. */
export function OpenButton({ label, tip, onClick }: { label: string; tip?: string; onClick: () => void }) {
  return (
    <Tooltip label={tip ?? label}>
      <button
        type="button"
        aria-label={tip ?? label}
        onClick={onClick}
        className="flex h-6 items-center rounded-full px-2 text-caption text-fg-muted hover:bg-fill hover:text-fg"
      >
        {label}
      </button>
    </Tooltip>
  );
}

/** A label in the fixed left column and its value beside it; a value that acts gets a hover fill. */
export function Property({
  label,
  children,
  onClick,
  tip,
  wrap,
}: {
  label: string;
  children: ReactNode;
  onClick?: () => void;
  tip?: string;
  /** Makes the value a button and hands it to a popover that opens from it. */
  wrap?: (body: ReactElement) => ReactNode;
}) {
  const value =
    "flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-full px-2 text-left text-callout text-fg";
  const body =
    onClick || wrap ? (
      <button type="button" onClick={onClick} className={cx(value, "hover:bg-fill")}>
        {children}
        <ChevronDown size={12} className="ml-auto shrink-0 text-fg-muted" />
      </button>
    ) : (
      <div className={value} tabIndex={tip ? 0 : undefined} aria-description={tip}>
        {children}
      </div>
    );
  return (
    <div className="flex items-center gap-2">
      <span className="w-20 shrink-0 px-2 text-caption text-fg-muted">{label}</span>
      {wrap ? wrap(body) : tip ? <Tooltip label={tip}>{body}</Tooltip> : body}
    </div>
  );
}

/**
 * A titled group that folds away from its title; the fold is the reader's habit, kept for every
 * thread. With `onBack` it is a sub-screen of Thread info instead: always open, its title the way
 * back to the overview.
 */
export function Section({
  id,
  title,
  count,
  folded: foldedIn,
  onToggle,
  onBack,
  action,
  grow,
  children,
}: {
  id: SectionId;
  title: string;
  count?: number;
  /** Take the card's remaining height and scroll the rows inside it. */
  grow?: boolean;
  folded: boolean;
  onToggle: (id: SectionId) => void;
  onBack?: () => void;
  action?: ReactNode;
  children: ReactNode;
}) {
  const folded = !onBack && foldedIn;
  return (
    <section
      style={id === "todos" ? { maxHeight: "max-content" } : undefined}
      className={cx(
        "px-2 pt-1",
        grow && !folded && "flex min-h-40 flex-1 flex-col",
        id === "todos" && !folded && "flex min-h-36 flex-1 flex-col",
      )}
    >
      <div className="mb-1 flex min-h-7 items-center gap-1 px-1">
        {onBack ? (
          <Tooltip label="Back to Thread info">
            <button
              type="button"
              aria-label="Back to Thread info"
              onClick={onBack}
              className="flex min-h-7 items-center gap-1 rounded-full pr-2 pl-1 font-medium text-callout text-fg hover:bg-fill-subtle"
            >
              <ChevronLeft size={14} className="text-fg-muted" />
              {title}
              {count !== undefined && <span className="text-caption text-fg-muted tabular">{count}</span>}
            </button>
          </Tooltip>
        ) : (
          <button
            type="button"
            aria-expanded={!folded}
            onClick={() => onToggle(id)}
            className="flex min-h-7 items-center gap-1 rounded-full px-2 font-medium text-callout text-fg hover:bg-fill-subtle"
          >
            {title}
            {count !== undefined && <span className="text-caption text-fg-muted tabular">{count}</span>}
            <ChevronDown
              size={12}
              className={cx("text-fg-muted transition-transform", folded && "-rotate-90")}
            />
          </button>
        )}
        <span className="flex-1" />
        <div className="flex shrink-0 items-center gap-1.5">{action}</div>
      </div>
      {!folded && (
        <div className={cx("pb-1", (grow || id === "todos") && "flex min-h-0 flex-1 flex-col")}>
          {children}
        </div>
      )}
    </section>
  );
}
