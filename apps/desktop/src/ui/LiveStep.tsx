import { type ComponentType, memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  animateArrival,
  animateStateChange,
  chatArrivals,
  diffArrivals,
  FEEDBACK_MS,
  isFreshTimestamp,
} from "../lib/chatMotion";
import { displayCommand, stripLeadingCd } from "../lib/command";
import { revealKeyboardFocus } from "../lib/followEnd";
import { motionAllowed } from "../lib/sendFlight";
import { commandOf } from "../lib/toolBody";
import { turnFlavor, workingLabel } from "../lib/workingMotion";
import { inferToolKind, type LiveActivity } from "../state/fold";
import { formatDuration } from "../state/thread";
import { thoughtPreview } from "../state/threadFormat";
import { displayTool, orchestrationTool } from "../state/toolNames";
import { databaseCommandLabel } from "../state/toolRowFormat";
import { Check, CircleCheck, CircleX, Clock, Sparkles } from "./icons";
import { Brain, SquareStop } from "./iconsExtra";
import { Markdown } from "./Markdown";
import { cx, Tooltip } from "./primitives";
import { targetSummary, useThreadTargets } from "./ThreadToolTarget";
import { activityButton, compactRow, RowChevron, RowMark, stepDetail } from "./TranscriptParts";
import { DotMatrix, WaveText } from "./WorkingIndicator";
import { useWorkingPosition } from "./workingPosition";

export const LIVE_LIST_CAP = 10;

export const LiveThoughtRow = memo(function LiveThoughtRow({
  item,
  live,
}: {
  item: Extract<LiveActivity, { kind: "thought" }>;
  live: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const preview = !expanded && !live && thoughtPreview(item.text);
  const title = live ? "Thinking…" : preview && preview.length <= 48 ? preview : "Thought";

  useLayoutEffect(() => {
    if (live && isFreshTimestamp(item.startedAt) && chatArrivals.claim(`live-thought:${item.id}`)) {
      animateArrival(rowRef.current);
    }
  }, [live, item.id, item.startedAt]);

  return (
    <div ref={rowRef}>
      <button
        type="button"
        className={cx(activityButton, "min-h-7 text-fg-muted hover:text-fg")}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="flex w-6 shrink-0 justify-center" aria-hidden>
          <Brain size={16} className={live ? "text-accent" : "text-fg-muted"} />
        </span>
        <span className="min-w-0 text-left [overflow-wrap:anywhere]">{title}</span>
        <RowChevron open={expanded} />
      </button>
      {expanded && (
        <div className={cx(stepDetail, "selectable")}>
          <Markdown text={item.text} streaming={live} className="gap-1.5 text-callout text-fg-muted" />
        </div>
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
          "flex h-8 items-center gap-2 rounded-chip text-left text-callout -outline-offset-2 hover:bg-fill-subtle text-fg-muted hover:text-fg",
        )}
      >
        <span ref={iconRef} aria-hidden className="flex w-6 shrink-0 justify-center">
          {item.kind === "thought" ? (
            <Brain size={14} className="text-fg-muted" />
          ) : failed ? (
            <CircleX size={13} className="text-danger" />
          ) : active ? (
            <span className="size-1.5 rounded-full bg-accent" />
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
  history,
  open,
  onToggle,
}: {
  Detail: ComponentType<{ item: LiveActivity }>;
  cwd?: string;
  steps: LiveActivity[];
  history?: boolean;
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
    if (history || !el || !last || !shouldFollowActivity(el, follow.current, inspecting)) return;
    const frame = requestAnimationFrame(() => {
      if (!el.isConnected || el.scrollHeight <= el.clientHeight) return;
      el.scrollTo({
        top: el.scrollHeight,
        behavior:
          (el.scrollTop === 0 && steps.length > LIVE_LIST_CAP) || !motionAllowed() ? "instant" : "smooth",
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [last, steps.length, inspecting, history]);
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
 * Live status and finished turn disclosure.
 */
export function WorkingRow({
  tools,
  footer,
  activity,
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
  tools?: number;
  footer?: boolean;
  activity?: import("../state/thread").TranscriptItem;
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
  const header = tools !== undefined;
  const working = !header && phase === "working";
  useWorkingPosition(rowRef, working);

  const elapsed = elapsedMs ?? (startedAt ? Math.max(0, now - startedAt) : undefined);
  const action = workingLabel(activity);
  const label = footer ? turnFlavor(startedAt).word : action;
  const detail = footer ? workingAction(activity) : undefined;
  const generic = label === "Working…";
  const status = working ? (detail ?? label) : phase;
  const prevPhase = useRef(status);

  useLayoutEffect(() => {
    if (!header && !done && isFreshTimestamp(startedAt) && chatArrivals.claim(`working:${startedAt}`)) {
      animateArrival(rowRef.current);
    }
  }, [done, header, startedAt]);

  useLayoutEffect(() => {
    if (prevPhase.current !== status) {
      prevPhase.current = status;
      if (!footer) animateStateChange(labelRef.current);
    }
  }, [status, footer]);

  const time = !footer && elapsed !== undefined ? formatDuration(elapsed) : undefined;
  const Icon = stopped ? SquareStop : failedTurn ? CircleX : done ? CircleCheck : Sparkles;
  const content = (
    <>
      {header ? (
        <RowMark>
          <Clock size={16} />
        </RowMark>
      ) : working ? (
        <DotMatrix pattern="ring" cycle className="mx-1" />
      ) : (
        <RowMark tone={done ? "neutral" : "warning"}>
          <Icon size={16} className={failedTurn ? "text-danger" : undefined} />
        </RowMark>
      )}
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        <span
          ref={labelRef}
          role={!header && !steps && !done ? "status" : undefined}
          aria-live={done || header ? undefined : "polite"}
        >
          {header ? (
            <span className="sr-only">Working</span>
          ) : done ? (
            stopped ? (
              "Stopped by you"
            ) : failedTurn ? (
              "Failed"
            ) : (
              "Worked"
            )
          ) : awaitingAnswer ? (
            "Waiting for you"
          ) : awaitingApproval ? (
            "Waiting for approval"
          ) : (
            <>
              <span aria-hidden>
                <WaveText
                  className="rc-wave-line tabular"
                  text={time ? `${label.replace(/…$/, "")} ${generic ? "for" : "·"} ${time}` : label}
                />
              </span>
              <span className="sr-only">{time ? label.replace(/…$/, "") : label}</span>
              {detail && <ActionLabel text={detail} />}
            </>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-x-2 text-sub font-normal tabular">
          {time && done && <span className="sr-only">{stopped || failedTurn ? " after " : " for "}</span>}
          {time && (
            <span className={working ? "sr-only" : "text-fg-faint"}>
              {working && (generic ? "for " : "elapsed ")}
              {time}
            </span>
          )}
          {header ? (
            <span className="inline-flex items-center gap-1.5 rounded-chip bg-fill-subtle px-1.5 font-medium">
              {tools}
              <span className="sr-only">{tools === 1 ? " tool call" : " tool calls"}</span>
              {!!failed && (
                <span className="size-1.5 rounded-full bg-danger opacity-70">
                  <span className="sr-only">{failed} failed</span>
                </span>
              )}
            </span>
          ) : (
            !!steps && (
              <span className={done || working ? "sr-only" : undefined}>
                {time && "· "}
                {steps} {steps === 1 ? "step" : "steps"}
              </span>
            )
          )}
          {!header && !!failed && <span className="text-danger">{failed} failed</span>}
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
    ? [steps && `${steps} ${steps === 1 ? "step" : "steps"}`, failed && `${failed} failed`]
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
      className={cx(style, "flex w-fit min-w-0 max-w-full items-center gap-2 text-callout leading-chat-sub")}
    >
      {content}
    </div>
  );
  return <Tooltip label={title}>{control}</Tooltip>;
}

function workingAction(item: import("../state/thread").TranscriptItem | undefined) {
  if (item?.kind === "assistant") return "Writing reply";
  if (item?.kind === "thought") return "Thinking";
  const label = workingLabel(item);
  if (label !== "Working…") return label.slice(0, -1);
  if (item?.kind === "tool") {
    if (item.status === "in_progress" || item.status === "pending") {
      if (orchestrationTool(item.title) === "start_session") return "Starting thread";
      return "Running a tool";
    }
    return "Reviewing results";
  }
  return "Processing request";
}

function ActionLabel({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const last = useRef(text);
  useLayoutEffect(() => {
    const node = ref.current;
    const previous = last.current;
    last.current = text;
    if (!node || previous === text || !motionAllowed()) return;
    const old = document.createElement("span");
    old.className = "absolute left-0 top-0 whitespace-nowrap";
    old.setAttribute("aria-hidden", "true");
    old.textContent = previous;
    node.parentElement?.append(old);
    const exit = old.animate([{ opacity: 1 }, { opacity: 0 }], FEEDBACK_MS);
    const enter = node.animate([{ opacity: 0 }, { opacity: 1 }], FEEDBACK_MS);
    exit.onfinish = () => old.remove();
    return () => {
      exit.cancel();
      enter.cancel();
      old.remove();
    };
  }, [text]);
  return (
    <span className="text-fg-faint text-sub font-normal">
      {" "}
      ·{" "}
      <span className="relative inline-block">
        <span ref={ref}>{text}</span>
      </span>
    </span>
  );
}
