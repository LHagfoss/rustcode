import { type ComponentType, memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  animateArrival,
  animateStateChange,
  chatArrivals,
  diffArrivals,
  isFreshTimestamp,
  snappyEasing,
} from "../lib/chatMotion";
import { displayCommand, stripLeadingCd } from "../lib/command";
import { revealKeyboardFocus } from "../lib/followEnd";
import { motionAllowed } from "../lib/sendFlight";
import { commandOf } from "../lib/toolBody";
import { inferToolKind, type LiveActivity } from "../state/fold";
import { formatDuration } from "../state/thread";
import { thoughtPreview } from "../state/threadFormat";
import { displayTool } from "../state/toolNames";
import { databaseCommandLabel } from "../state/toolRowFormat";
import { Check, CircleCheck, CircleX, Sparkles } from "./icons";
import { SquareStop } from "./iconsExtra";
import { Markdown } from "./Markdown";
import { cx, Tooltip } from "./primitives";
import { targetSummary, useThreadTargets } from "./ThreadToolTarget";
import { activityButton, compactRow, RowChevron, RowMark, stepDetail } from "./TranscriptParts";
import { DotMatrix } from "./WorkingIndicator";

export const LIVE_LIST_CAP = 10;

const THOUGHT_FOLD_CHARS = 600;
const THOUGHT_FOLD_LINES = 6;

function thoughtNeedsFold(text: string): boolean {
  if (text.length > THOUGHT_FOLD_CHARS) return true;
  let breaks = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n" && ++breaks >= THOUGHT_FOLD_LINES) return true;
  }
  return false;
}

export const LiveThoughtRow = memo(function LiveThoughtRow({
  item,
  live,
}: {
  item: Extract<LiveActivity, { kind: "thought" }>;
  live: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const folds = thoughtNeedsFold(item.text);

  useLayoutEffect(() => {
    if (live && isFreshTimestamp(item.startedAt) && chatArrivals.claim(`live-thought:${item.id}`)) {
      animateArrival(rowRef.current);
    }
  }, [live, item.id, item.startedAt]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || expanded || !live || !follow.current || !item.text) return;
    el.scrollTo({ top: el.scrollHeight, behavior: motionAllowed() ? "smooth" : "instant" });
  }, [item.text, expanded, live]);

  return (
    <div ref={rowRef} className={cx(stepDetail, "selectable py-0.5")}>
      <div className="mb-1 flex items-center gap-1.5 text-caption font-medium text-fg-faint">
        <Sparkles
          size={12}
          aria-hidden
          className={cx("shrink-0", live && "text-accent motion-safe:animate-pulse")}
        />
        <span>{live ? "Thinking…" : "Thought"}</span>
      </div>
      <div
        ref={bodyRef}
        className={cx(!expanded && folds && "max-h-56 overflow-y-auto [overflow-anchor:none]")}
        onWheel={(e) => {
          follow.current =
            e.deltaY > 0 &&
            e.currentTarget.scrollHeight - e.currentTarget.scrollTop <= e.currentTarget.clientHeight + 4;
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) follow.current = true;
        }}
      >
        <Markdown text={item.text} streaming={live} className="gap-1.5 text-callout text-fg-muted" />
      </div>
      {folds && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="mt-1 text-caption text-accent hover:underline"
        >
          {expanded ? "Show less" : "Show full thought"}
        </button>
      )}
    </div>
  );
});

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

type StepStatus = "failed" | "active" | "done";

const ActivityStepRow = memo(function ActivityStepRow({
  Detail,
  cwd,
  item,
  index,
  expanded,
  registerRow,
  onToggle,
}: {
  Detail: ComponentType<{ item: LiveActivity }>;
  cwd?: string;
  item: LiveActivity;
  index: number;
  expanded: boolean;
  registerRow: (id: string, el: HTMLLIElement | null) => void;
  onToggle: (key: string) => void;
}) {
  const iconRef = useRef<HTMLSpanElement>(null);
  const attachRow = useCallback(
    (el: HTMLLIElement | null) => registerRow(item.id, el),
    [item.id, registerRow],
  );
  const failed = item.kind === "tool" && item.status === "failed";
  const active =
    item.kind === "thought" ? !item.done : item.kind === "tool" && item.status !== "completed" && !failed;
  const status: StepStatus = failed ? "failed" : active ? "active" : "done";
  const prevStatus = useRef<StepStatus>(status);

  useLayoutEffect(() => {
    if (prevStatus.current !== status) {
      prevStatus.current = status;
      animateStateChange(iconRef.current);
    }
  }, [status]);

  if (item.kind === "assistant") {
    return (
      <li ref={attachRow} className="selectable py-1 text-fg-muted">
        <Detail item={item} />
      </li>
    );
  }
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
  return (
    <li ref={attachRow} className="relative">
      {index > 0 && <span aria-hidden className="absolute -top-2 left-3 h-4 w-px bg-border" />}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => onToggle(key)}
        className={cx(
          compactRow,
          "flex h-8 items-center gap-2 rounded-chip text-left text-callout -outline-offset-2 hover:bg-fill-subtle hover:text-fg",
          active ? "text-fg" : "text-fg-muted",
        )}
      >
        <span ref={iconRef} aria-hidden className="flex w-6 shrink-0 justify-center">
          {item.kind === "thought" ? (
            <Sparkles size={13} className="text-fg-faint" />
          ) : failed ? (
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
        <RowChevron end open={expanded} />
      </button>
      {expanded && (
        <div className="rc-reveal-block ml-3 border-l border-border py-2 pr-2 pl-5">
          <Detail item={item} />
        </div>
      )}
    </li>
  );
});

export function shouldFollowActivity(
  el: { matches(selector: string): boolean },
  follow: boolean,
  inspecting: boolean,
) {
  return follow && !inspecting && !el.matches("[data-keyboard-nav] :focus-within");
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
  const seenIds = useRef<Set<string> | null>(null);
  const rowNodes = useRef<Map<string, HTMLLIElement>>(new Map());
  const registerRow = useCallback((id: string, el: HTMLLIElement | null) => {
    if (el) rowNodes.current.set(id, el);
    else rowNodes.current.delete(id);
  }, []);
  const inspecting = steps.some((item) => open.has(`detail-${item.id}`));
  useLayoutEffect(() => {
    if (!inspecting && ref.current) revealKeyboardFocus(ref.current);
  }, [inspecting]);
  const last = steps.at(-1)?.id;
  useLayoutEffect(() => {
    const { nextSeen, arrived } = diffArrivals(
      seenIds.current,
      steps.map((step) => step.id),
    );
    seenIds.current = nextSeen;
    for (const id of arrived) {
      animateArrival(rowNodes.current.get(id) ?? null);
    }
  }, [steps]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !last || !shouldFollowActivity(el, follow.current, inspecting)) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior:
        (el.scrollTop === 0 && steps.length > LIVE_LIST_CAP) || !motionAllowed() ? "instant" : "smooth",
    });
  }, [last, steps.length, inspecting]);
  if (!steps.length) return null;
  return (
    <ol
      ref={ref}
      aria-label="Activity history"
      className={cx("overflow-y-auto [overflow-anchor:none]", inspecting ? "max-h-[32rem]" : "max-h-80")}
      onWheel={(e) => {
        follow.current =
          e.deltaY > 0 &&
          e.currentTarget.scrollHeight - e.currentTarget.scrollTop <= e.currentTarget.clientHeight + 4;
      }}
      onTouchMove={() => {
        follow.current = false;
      }}
      onScroll={(e) => {
        const el = e.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 1) follow.current = true;
      }}
    >
      {steps.map((item, i) => (
        <ActivityStepRow
          key={item.id}
          Detail={Detail}
          cwd={cwd}
          item={item}
          index={i}
          expanded={open.has(`detail-${item.id}`)}
          registerRow={registerRow}
          onToggle={onToggle}
        />
      ))}
    </ol>
  );
});
/**
 * The running turn's header, right under the message that started it:
 */
export function WorkingRow({
  steps,
  failed,
  expanded,
  onToggle,
  startedAt,
  now,
  done,
  stopped,
  failedTurn,
  summary,
  timestamp,
  elapsedMs,
  awaitingApproval,
  awaitingAnswer,
}: {
  steps?: number;
  failed?: number;
  expanded?: boolean;
  onToggle?: () => void;
  startedAt?: number;
  now: number;
  /** The turn finished: the line settles on a check for a moment instead of vanishing. */
  done?: boolean;
  stopped?: boolean;
  failedTurn?: boolean;
  summary?: string;
  timestamp?: string;
  /** The finished turn's own duration, once `turnStartedAt` is gone. */
  elapsedMs?: number;
  awaitingApproval?: boolean;
  awaitingAnswer?: boolean;
}) {
  const rowRef = useRef<HTMLElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const phase = done
    ? stopped
      ? "stopped"
      : failedTurn
        ? "failed"
        : "done"
    : awaitingAnswer
      ? "answer"
      : awaitingApproval
        ? "approval"
        : "working";
  const working = phase === "working";
  const previousTop = useRef<number | null>(null);
  useLayoutEffect(() => {
    const row = rowRef.current;
    const before = previousTop.current;
    const top = working && row ? row.offsetTop : null;
    previousTop.current = top;
    if (!row || top === null || before === null || !motionAllowed()) return;
    const shift = before - top;
    if (shift && Math.abs(shift) <= 120) {
      row.animate([{ translate: `0 ${shift}px` }, { translate: "0 0" }], {
        duration: 200,
        easing: snappyEasing(row),
      });
    }
  });

  const prevPhase = useRef(phase);

  useLayoutEffect(() => {
    if (!done && isFreshTimestamp(startedAt) && chatArrivals.claim(`working:${startedAt}`)) {
      animateArrival(rowRef.current);
    }
  }, [done, startedAt]);

  useLayoutEffect(() => {
    if (prevPhase.current !== phase) {
      prevPhase.current = phase;
      animateStateChange(labelRef.current);
    }
  }, [phase]);

  const elapsed = elapsedMs ?? (startedAt ? Math.max(0, now - startedAt) : undefined);
  const time = elapsed !== undefined ? formatDuration(elapsed) : undefined;
  const Icon = stopped ? SquareStop : failedTurn ? CircleX : done ? CircleCheck : Sparkles;
  const content = (
    <>
      <RowMark tone={done ? "neutral" : awaitingApproval || awaitingAnswer ? "warning" : "accent"}>
        {working ? (
          <DotMatrix pattern="ring" cycle />
        ) : (
          <Icon size={16} className={failedTurn ? "text-danger" : undefined} />
        )}
      </RowMark>
      <span className={working ? "sr-only" : "flex min-w-0 flex-wrap items-center gap-x-2"}>
        <span
          ref={labelRef}
          role={!steps && !done ? "status" : undefined}
          aria-live={done ? undefined : "polite"}
        >
          {done
            ? stopped
              ? "Stopped by you"
              : failedTurn
                ? "Failed"
                : "Worked"
            : awaitingAnswer
              ? "Waiting for you"
              : awaitingApproval
                ? "Waiting for approval"
                : "Working…"}
        </span>
        <span className="flex flex-wrap items-center gap-x-2 text-sub font-normal tabular">
          {time && done && <span className="sr-only">{stopped || failedTurn ? " after " : " for "}</span>}
          {time && <span className="text-fg-faint">{time}</span>}
          {!!steps && (
            <span className={done ? "sr-only" : undefined}>
              {time && "· "}
              {steps} {steps === 1 ? "step" : "steps"}
            </span>
          )}
          {!!failed && <span className="text-danger">{failed} failed</span>}
        </span>
        {(summary || timestamp) && (
          <span className="flex min-w-0 items-center gap-2 font-normal">
            {summary && <span className="truncate">{summary}</span>}
            {timestamp && <span className="shrink-0 text-sub tabular">· {timestamp}</span>}
          </span>
        )}
      </span>
      {!working && !!steps && <RowChevron end open={!!expanded} />}
    </>
  );
  const style = "min-h-7 font-medium text-fg-muted";
  const title = working
    ? [time, steps && `${steps} ${steps === 1 ? "step" : "steps"}`, failed && `${failed} failed`]
        .filter(Boolean)
        .join(" · ")
    : undefined;
  const control = steps ? (
    <button
      ref={rowRef as React.RefObject<HTMLButtonElement | null>}
      type="button"
      className={cx(activityButton, style, "hover:text-fg", expanded && "text-fg")}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {content}
    </button>
  ) : (
    <div
      ref={rowRef as React.RefObject<HTMLDivElement | null>}
      className={cx(style, "flex w-fit min-w-0 max-w-full items-center gap-2 text-callout")}
    >
      {content}
    </div>
  );
  return <Tooltip label={title}>{control}</Tooltip>;
}
