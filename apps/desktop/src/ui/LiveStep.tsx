import { memo, useLayoutEffect, useRef } from "react";
import type { LiveActivity } from "../state/fold";
import { formatDuration } from "../state/thread";
import { thoughtPreview } from "../state/threadFormat";
import { displayTool } from "../state/toolNames";
import { Check, ChevronDown, CircleCheck, CircleX, Sparkles } from "./icons";
import { cx } from "./primitives";
import { targetSummary, useThreadTargets } from "./ThreadToolTarget";

function ToolLabel({ item }: { item: Extract<LiveActivity, { kind: "tool" }> }) {
  const targets = useThreadTargets(item.title, item.input);
  const { title, summary } = displayTool(item.title, item.input, item.status);
  const detail = summary || targetSummary(targets);
  return (
    <>
      {title}
      {detail && ` · ${detail}`}
    </>
  );
}

export const ActivityList = memo(function ActivityList({
  steps,
  open,
  onToggle,
}: {
  steps: LiveActivity[];
  open: ReadonlySet<string>;
  onToggle: (key: string) => void;
}) {
  const ref = useRef<HTMLOListElement>(null);
  const follow = useRef(true);
  const last = steps.at(-1)?.id;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !follow.current || !last) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior:
        (el.scrollTop === 0 && steps.length > 4) || matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
    });
  }, [last, steps.length]);
  if (!steps.length) return null;
  return (
    <ol
      ref={ref}
      aria-label="Activity history"
      className="h-24 overflow-y-auto"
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
            <ToolLabel item={item} />
          ) : item.kind === "notice" && (item.count ?? 1) > 1 ? (
            `${item.text} ×${item.count}`
          ) : (
            item.text
          );
        const key = `detail-${item.id}`;
        return (
          <li key={item.id} className="relative rc-fade-in">
            {i > 0 && <span aria-hidden className="absolute -top-2 left-2 h-4 w-px bg-border" />}
            <button
              type="button"
              aria-expanded={open.has(key)}
              onClick={() => onToggle(key)}
              className={cx(
                "flex h-8 max-w-full items-center gap-2 text-left text-callout hover:text-fg",
                active ? "text-fg" : "text-fg-muted",
              )}
            >
              <span aria-hidden className="flex w-4 shrink-0 justify-center">
                {failed ? (
                  <CircleX size={13} className="text-danger" />
                ) : active ? (
                  <span className="size-1.5 rounded-full bg-fg-muted ring-4 ring-fill-subtle motion-safe:animate-pulse" />
                ) : (
                  <Check size={13} />
                )}
              </span>
              <span className="truncate">{label}</span>
              {failed && <span className="sr-only">Failed</span>}
            </button>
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
  elapsedMs,
  awaitingApproval,
}: {
  steps?: number;
  expanded?: boolean;
  onToggle?: () => void;
  startedAt?: number;
  now: number;
  /** The turn finished: the line settles on a check for a moment instead of vanishing. */
  done?: boolean;
  /** The finished turn's own duration, once `turnStartedAt` is gone. */
  elapsedMs?: number;
  awaitingApproval?: boolean;
}) {
  const elapsed = elapsedMs ?? (startedAt ? Math.max(0, now - startedAt) : undefined);
  const time = elapsed !== undefined ? formatDuration(Math.floor(elapsed / 1000) * 1000) : undefined;
  const content = (
    <>
      {done ? <CircleCheck size={16} aria-hidden /> : <Sparkles size={16} aria-hidden />}
      <span
        role={done ? undefined : "status"}
        className={cx("truncate", !done && !awaitingApproval && "rc-shimmer")}
      >
        {done ? "Worked" : awaitingApproval ? "Waiting for approval" : "Working…"}
      </span>
      {time && done && <span className="sr-only">{" for "}</span>}
      {time && (
        <span className="shrink-0 rounded-xs bg-fill-subtle px-1.5 py-0.5 text-caption tabular">{time}</span>
      )}
      {!!steps && (
        <ChevronDown
          size={13}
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
