/**
 * The Loops page's Review tab: what loops did on their own in the last 7 days, shown as a
 * day-grouped Timeline list or a 4-column Kanban Board (Needs you, Running, Done, Failed),
 * with a To review / All filter and visible "Looks good" toggle on every item.
 */

import { loopMachineLabel, runThreadKey } from "../state/fleetLoops";
import {
  type BoardItemStatus,
  type BoardReviewItem,
  type Loop,
  REVIEW_DAYS,
  reviewDayLabel,
} from "../state/loops";
import { selfName, useLocalIdentity, useMachines } from "../state/machines";
import { useApp } from "../state/store";
import { selectThread } from "../state/threadOpen";
import { Check, Pencil } from "./icons";
import { Archive } from "./iconsExtra";
import { runText } from "./JobRuns";
import { cardSurface, cx, Pill, Spinner, Tooltip } from "./primitives";

export type ReviewLayout = "list" | "board";
export type ReviewFilter = "to-review" | "all";

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
const SHORT_DATE = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

const STATUS_META: Record<BoardItemStatus, { label: string; dot: string; text: string }> = {
  "needs-you": { label: "Needs you", dot: "bg-warning", text: "text-warning" },
  running: { label: "Running", dot: "bg-accent", text: "text-accent" },
  done: { label: "Done", dot: "bg-success", text: "text-success" },
  failed: { label: "Failed", dot: "bg-danger", text: "text-danger" },
};

const BOARD_COLUMNS: readonly BoardItemStatus[] = ["needs-you", "running", "done", "failed"];

function itemSummary(item: BoardReviewItem, threadTitle?: string): string {
  if (item.status === "failed") return item.run.error ?? "Run failed";
  if (item.status === "running") return "Running…";
  if (item.status === "needs-you") {
    return item.run.verdict ?? threadTitle ?? "Finished, and left its thread open for you";
  }
  return item.run.verdict ?? runText(item.run);
}

function ReviewedButton({
  item,
  onToggle,
}: {
  item: BoardReviewItem;
  onToggle: (runId: string, reviewed: boolean) => void;
}) {
  if (item.status === "running") return null;
  return (
    <Pill
      size="sm"
      quiet={!item.reviewed}
      onClick={(event) => {
        event.stopPropagation();
        onToggle(item.run.id, !item.reviewed);
      }}
      className={cx("shrink-0", item.reviewed && "text-success")}
    >
      <Check size={12} />
      {item.reviewed ? "Reviewed" : "Looks good"}
    </Pill>
  );
}

function ReviewTimelineRow({
  item,
  showMachine,
  onToggleReviewed,
  onReviewAndSettle,
  onEditJob,
}: {
  item: BoardReviewItem;
  showMachine: boolean;
  onToggleReviewed: (runId: string, reviewed: boolean) => void;
  onReviewAndSettle?: (runIds: string[], threadId?: string) => void;
  onEditJob?: (loop: Loop) => void;
}) {
  const machines = useMachines((s) => s.machines);
  const local = useLocalIdentity();
  const localName = local.displayName ?? selfName();
  const threadId = runThreadKey(item.loop, item.run, machines, localName);
  const machineLabel =
    showMachine || item.loop.machine ? loopMachineLabel(item.loop, machines, localName) : null;
  const title = useApp((s) =>
    threadId ? s.sessions.find((session) => session.id === threadId)?.title : undefined,
  );
  const meta = STATUS_META[item.status];
  const text = itemSummary(item, title);
  const openRun = () => {
    if (!threadId) return;
    if (!item.reviewed) onToggleReviewed(item.run.id, true);
    selectThread(threadId);
  };

  return (
    <li
      className={cx(
        "group/row relative grid grid-cols-[3.2rem_1rem_minmax(0,1fr)_auto] items-start gap-x-2 rounded-lg py-2 pr-2 hover:bg-fill-subtle",
        item.reviewed && "opacity-60",
      )}
    >
      <time
        dateTime={new Date(item.at).toISOString()}
        className="tabular pt-0.5 text-right font-mono text-caption text-fg-muted"
      >
        {TIME.format(item.at)}
      </time>
      <span className="flex justify-center pt-[6px]">
        {item.status === "running" ? (
          <Spinner size={10} />
        ) : (
          <span aria-hidden className={cx("size-2 rounded-full", meta.dot)} />
        )}
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {threadId ? (
            <button
              type="button"
              onClick={openRun}
              className="truncate text-left font-medium text-callout text-fg after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none keyboard:focus-visible:after:ring-2 keyboard:focus-visible:after:ring-focus/75"
            >
              {item.loop.name}
            </button>
          ) : (
            <span className="truncate font-medium text-callout text-fg">{item.loop.name}</span>
          )}
          <span className={cx("shrink-0 text-caption font-medium", meta.text)}>{meta.label}</span>
          {machineLabel && <span className="shrink-0 text-caption text-fg-muted">{machineLabel}</span>}
        </div>
        <p
          className={cx(
            "line-clamp-2 text-caption",
            item.status === "failed"
              ? "text-danger"
              : item.status === "needs-you"
                ? "text-fg-muted"
                : "text-fg-faint",
          )}
        >
          {text}
        </p>
      </div>
      <div className="relative z-10 flex shrink-0 items-center gap-1">
        {item.status === "failed" && onEditJob && (
          <Tooltip label="Edit autopilot">
            <button
              type="button"
              aria-label={`Edit ${item.loop.name}`}
              onClick={() => onEditJob(item.loop)}
              className="inline-flex size-7 items-center justify-center rounded-full text-fg-muted opacity-0 transition-opacity hover:bg-fill hover:text-fg focus-within:opacity-100 group-hover/row:opacity-100"
            >
              <Pencil size={13} />
            </button>
          </Tooltip>
        )}
        {item.status === "needs-you" && threadId && onReviewAndSettle && (
          <Tooltip label="Mark reviewed and settle thread">
            <button
              type="button"
              aria-label="Mark reviewed and settle thread"
              onClick={() => onReviewAndSettle([item.run.id], threadId)}
              className="inline-flex size-7 items-center justify-center rounded-full text-fg-muted opacity-0 transition-opacity hover:bg-fill hover:text-fg focus-within:opacity-100 group-hover/row:opacity-100"
            >
              <Archive size={13} />
            </button>
          </Tooltip>
        )}
        <ReviewedButton item={item} onToggle={onToggleReviewed} />
      </div>
    </li>
  );
}

function ReviewBoardCard({
  item,
  now,
  onToggleReviewed,
}: {
  item: BoardReviewItem;
  now: number;
  onToggleReviewed: (runId: string, reviewed: boolean) => void;
}) {
  const machines = useMachines((s) => s.machines);
  const local = useLocalIdentity();
  const localName = local.displayName ?? selfName();
  const threadId = runThreadKey(item.loop, item.run, machines, localName);
  const title = useApp((s) =>
    threadId ? s.sessions.find((session) => session.id === threadId)?.title : undefined,
  );
  const day = reviewDayLabel(item.at, now);
  const when =
    day === "Today"
      ? TIME.format(item.at)
      : day === "Yesterday"
        ? `Yest ${TIME.format(item.at)}`
        : `${SHORT_DATE.format(item.at)}, ${TIME.format(item.at)}`;
  const text = itemSummary(item, title);
  const openRun = () => {
    if (!threadId) return;
    if (!item.reviewed) onToggleReviewed(item.run.id, true);
    selectThread(threadId);
  };

  return (
    <li
      className={cx(
        "relative flex flex-col gap-1.5 px-4 py-3",
        cardSurface,
        threadId && "hover:bg-surface-2",
        item.reviewed && "opacity-60",
      )}
    >
      <div className="flex items-center justify-between gap-2 text-caption text-fg-muted">
        {threadId ? (
          <button
            type="button"
            onClick={openRun}
            className="min-w-0 truncate text-left font-medium text-callout text-fg after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none keyboard:focus-visible:after:ring-2 keyboard:focus-visible:after:ring-focus/75"
          >
            {item.loop.name}
          </button>
        ) : (
          <span className="min-w-0 truncate font-medium text-callout text-fg">{item.loop.name}</span>
        )}
        <span className="tabular shrink-0 font-mono text-[11px]">{when}</span>
      </div>
      <p
        className={cx(
          "line-clamp-3 text-caption",
          item.status === "failed" ? "text-danger" : "text-fg-muted",
        )}
      >
        {text}
      </p>
      {item.status !== "running" && (
        <div className="relative z-10 mt-1 flex justify-end">
          <ReviewedButton item={item} onToggle={onToggleReviewed} />
        </div>
      )}
    </li>
  );
}

export function JobReview({
  items,
  layout,
  filter,
  now,
  showMachine = false,
  onToggleReviewed,
  onReviewAndSettle,
  onEditJob,
}: {
  items: readonly BoardReviewItem[];
  layout: ReviewLayout;
  filter: ReviewFilter;
  now: number;
  showMachine?: boolean;
  onToggleReviewed: (runId: string, reviewed: boolean) => void;
  onReviewAndSettle?: (runIds: string[], threadId?: string) => void;
  onEditJob?: (loop: Loop) => void;
}) {
  const visible =
    filter === "all"
      ? items
      : items.filter(
          (item) =>
            !item.reviewed &&
            (item.status === "needs-you" || item.status === "failed" || item.status === "running"),
        );

  if (!visible.length) {
    return (
      <p className="py-12 text-center text-callout text-fg-muted">
        {filter === "to-review"
          ? `All caught up. Failed runs, blocked checks, and threads autopilots left open in the last ${REVIEW_DAYS} days show here.`
          : `No autopilot runs recorded in the last ${REVIEW_DAYS} days.`}
      </p>
    );
  }

  if (layout === "board") {
    return (
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {BOARD_COLUMNS.map((status) => {
          const column = visible.filter((item) => item.status === status);
          const meta = STATUS_META[status];
          return (
            <section
              key={status}
              aria-label={meta.label}
              className="flex min-w-0 flex-col gap-2 rounded-xl bg-fill-subtle/60 p-3"
            >
              <header className="flex items-center gap-2 px-1 py-0.5">
                {status === "running" && column.length > 0 ? (
                  <Spinner size={10} />
                ) : (
                  <span aria-hidden className={cx("size-2 rounded-full", meta.dot)} />
                )}
                <span className={cx("font-semibold text-caption", meta.text)}>{meta.label}</span>
                <span className="tabular ml-auto text-caption text-fg-muted">{column.length}</span>
              </header>
              {column.length === 0 ? (
                <p className="px-2 py-6 text-center text-caption text-fg-muted">None</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {column.map((item) => (
                    <ReviewBoardCard
                      key={item.id}
                      item={item}
                      now={now}
                      onToggleReviewed={onToggleReviewed}
                    />
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    );
  }

  const days: { label: string; items: BoardReviewItem[] }[] = [];
  for (const item of visible) {
    const label = reviewDayLabel(item.at, now);
    const day = days.at(-1);
    if (day?.label === label) day.items.push(item);
    else days.push({ label, items: [item] });
  }

  return (
    <div className="flex flex-col gap-4">
      {days.map((day) => (
        <section key={day.label} aria-label={day.label}>
          <h2 className="pb-1 pl-[5rem] font-semibold text-caption uppercase tracking-wider text-fg-muted">
            {day.label} · {day.items.length}
          </h2>
          <ol className="relative flex flex-col before:absolute before:top-3 before:bottom-3 before:left-[calc(4.2rem-0.5px)] before:w-px before:bg-border">
            {day.items.map((item) => (
              <ReviewTimelineRow
                key={item.id}
                item={item}
                showMachine={showMachine}
                onToggleReviewed={onToggleReviewed}
                onReviewAndSettle={onReviewAndSettle}
                onEditJob={onEditJob}
              />
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
