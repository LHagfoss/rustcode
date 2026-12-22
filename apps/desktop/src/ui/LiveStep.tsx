import { type ComponentType, memo, useLayoutEffect, useRef } from "react";
import { displayCommand, stripLeadingCd } from "../lib/command";
import { commandOf } from "../lib/toolBody";
import { inferToolKind, type LiveActivity } from "../state/fold";
import { formatDuration } from "../state/thread";
import { thoughtPreview } from "../state/threadFormat";
import { displayTool } from "../state/toolNames";
import { databaseCommandLabel } from "../state/toolRowFormat";
import { Check, ChevronDown, CircleCheck, CircleX, Sparkles } from "./icons";
import { SquareStop } from "./iconsExtra";
import { cx } from "./primitives";
import { targetSummary, useThreadTargets } from "./ThreadToolTarget";

function ToolLabel({ item, cwd }: { cwd?: string; item: Extract<LiveActivity, { kind: "tool" }> }) {
  const targets = useThreadTargets(item.title, item.input);
  const database = databaseCommandLabel(item);
  if (database) return database;
  const { title, summary } = displayTool(item.title, item.input, item.status);
  const command = inferToolKind(item) === "execute" ? commandOf(item.input) : undefined;
  const label = stripLeadingCd(displayCommand(command ?? title), cwd);
  const detail = summary || targetSummary(targets);
  return (
    <>
      {label}
      {detail && ` · ${detail}`}
    </>
  );
}

export const ActivityList = memo(function ActivityList({
  Detail,
  cwd,
  steps,
  open,
  onToggle,
}: {
  Detail: ComponentType<{ item: LiveActivity }>;
  cwd?: string;
  steps: LiveActivity[];
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
}) {
  const ref = useRef<HTMLOListElement>(null);
  const follow = useRef(true);
  const inspecting = steps.some((item) => open.has(`detail-${item.id}`));
  const last = steps.at(-1)?.id;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !follow.current || inspecting || !last) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior:
        (el.scrollTop === 0 && steps.length > 4) || matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
    });
  }, [last, steps.length, inspecting]);
  if (!steps.length) return null;
  return (
    <ol
      ref={ref}
      aria-label="Activity history"
      className={cx("overflow-y-auto [overflow-anchor:none]", inspecting ? "min-h-24 max-h-96" : "h-24")}
      onWheel={(e) => {
        follow.current = e.deltaY > 0 && e.currentTarget.scrollHeight - e.currentTarget.scrollTop <= 132;
      }}
      onTouchMove={() => {
        follow.current = false;
      }}
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) follow.current = true;
      }}
    >
      {steps.map((item, i) => {
        const failed = item.kind === "tool" && item.status === "failed";
        const active =
          item.kind === "thought"
            ? !item.done
            : item.kind === "tool" && item.status !== "completed" && !failed;
        const label =
          item.kind === "thought" ? (
            thoughtPreview(item.text) || "Thinking…"
          ) : item.kind === "tool" ? (
            <ToolLabel item={item} cwd={cwd} />
          ) : item.kind === "notice" && (item.count ?? 1) > 1 ? (
            `${item.text} ×${item.count}`
          ) : (
            item.text
          );
        const key = `detail-${item.id}`;
        const expanded = open.has(key);
        return (
          <li key={item.id} className="relative rc-reveal-block">
            {i > 0 && <span aria-hidden className="absolute -top-2 left-2 h-4 w-px bg-border" />}
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => onToggle(key)}
              className={cx(
                "flex h-8 w-full items-center gap-2 rounded-chip text-left text-callout hover:bg-fill-subtle hover:text-fg",
                active ? "text-fg" : "text-fg-muted",
              )}
            >
              <span
                key={failed ? "failed" : active ? "active" : "done"}
                aria-hidden
                className="rc-reveal-block flex w-4 shrink-0 justify-center"
              >
                {failed ? (
                  <CircleX size={13} className="text-danger" />
                ) : active ? (
                  <span className="size-1.5 rounded-full bg-accent ring-4 ring-accent/15 motion-safe:animate-pulse" />
                ) : (
                  <Check size={13} />
                )}
              </span>
              {active && <span className="sr-only">In progress</span>}
              <span className="truncate">{label}</span>
              {failed && <span className="sr-only">Failed</span>}
              <ChevronDown
                size={16}
                aria-hidden
                className={cx(
                  "shrink-0 motion-safe:transition-transform",
                  expanded ? "rotate-180" : "text-fg-muted",
                )}
              />
            </button>
            {expanded && (
              <div className="rc-reveal-block ml-2 border-l border-border py-2 pr-2 pl-4">
                <Detail item={item} />
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
});
/**
 * The running turn's header, right under the message that started it:
 */
export function WorkingRow({
  steps,
  expanded,
  onToggle,
  startedAt,
  now,
  done,
  stopped,
  summary,
  timestamp,
  elapsedMs,
  awaitingApproval,
  awaitingAnswer,
}: {
  steps?: number;
  expanded?: boolean;
  onToggle?: () => void;
  startedAt?: number;
  now: number;
  /** The turn finished: the line settles on a check for a moment instead of vanishing. */
  done?: boolean;
  stopped?: boolean;
  summary?: string;
  timestamp?: string;
  /** The finished turn's own duration, once `turnStartedAt` is gone. */
  elapsedMs?: number;
  awaitingApproval?: boolean;
  awaitingAnswer?: boolean;
}) {
  const elapsed = elapsedMs ?? (startedAt ? Math.max(0, now - startedAt) : undefined);
  const time = elapsed !== undefined ? formatDuration(elapsed) : undefined;
  const Icon = stopped ? SquareStop : done ? CircleCheck : Sparkles;
  const content = (
    <>
      <Icon size={16} className="shrink-0" aria-hidden />
      <span
        key={done ? "done" : awaitingApproval ? "approval" : "working"}
        role={done ? undefined : "status"}
        className={cx("rc-reveal-block truncate", stopped && "shrink-0")}
      >
        {done ? (
          stopped ? (
            "Stopped by you"
          ) : (
            "Worked"
          )
        ) : awaitingAnswer ? (
          "Waiting for you"
        ) : awaitingApproval ? (
          "Waiting for approval"
        ) : (
          <span className="rc-shimmer">Working…</span>
        )}
      </span>
      {time && done && <span className="sr-only">{stopped ? " after " : " for "}</span>}
      {time && (
        <span className="shrink-0 rounded-xs bg-fill-subtle px-1.5 py-0.5 text-caption tabular">{time}</span>
      )}
      {summary && <span className="min-w-0 truncate text-callout font-normal">{summary}</span>}
      {timestamp && <span className="shrink-0 text-sub font-normal tabular">· {timestamp}</span>}
      {!!steps && (
        <ChevronDown
          size={16}
          aria-hidden
          className={cx("shrink-0 motion-safe:transition-transform", expanded && "rotate-180")}
        />
      )}
    </>
  );
  const style = "flex h-7 max-w-full items-center gap-2 text-body font-medium text-fg-muted";
  return steps ? (
    <button
      type="button"
      className={cx(style, "rounded-full hover:text-fg")}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {content}
    </button>
  ) : (
    <div className={style}>{content}</div>
  );
}
