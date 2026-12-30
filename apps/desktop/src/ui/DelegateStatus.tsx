import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { reviewRequest } from "../state/decisionNavigation";
import {
  canStop,
  type DelegateStatusRow,
  finished,
  idleText,
  panelLabelParts,
  pullText,
  runsOn,
  settledStatus,
  settledSummary,
  statusRows,
  statusSummary,
} from "../state/delegateStatus";
import { AGENT_WORD, type AgentState } from "../state/delegates";
import { delegateStatusInputs, readDelegatePull, stopDelegate } from "../state/host";
import { selectThread, useApp } from "../state/store";
import { liveRuns, loadWorkflowRuns, useThreadRuns } from "../state/workflows";
import { HarnessIcon } from "./HarnessIcon";
import { Bot, Layers, X } from "./icons";
import { cx, Tooltip } from "./primitives";
import {
  activityButton,
  agentCard,
  RowChevron,
  RowMark,
  stepDetail,
  TranscriptPair,
} from "./TranscriptParts";

const WorkflowStatusRow = lazy(() =>
  import("./WorkflowRuns").then((m) => ({ default: m.WorkflowStatusRow })),
);

const TINT: Record<AgentState, string> = {
  working: "bg-accent",
  needs: "bg-warning",
  done: "bg-success",
  failed: "bg-danger",
  stopped: "bg-fg-faint",
};

/** How often the panel looks again: the transcripts are in memory, so this costs no request. */
const REFRESH_MS = 2_000;
/** How old a pull request read may be before the panel reads it again (`gh`, one per delegate). */
const PULL_REFRESH_MS = 25_000;

/** A transcript row's second line: what it last ran, what it runs on, where its work is. */
function detailOf(row: DelegateStatusRow): string {
  return [
    row.lastTool ? `last tool ${row.lastTool}` : "",
    runsOn(row),
    row.branch ?? "",
    row.pull ? pullText(row.pull) : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

const PANEL_ROW =
  "flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded-chip text-left hover:bg-fill-subtle active:bg-fill-strong";

/**
 * One delegate in the panel: whose it is, what it does and where it stands. Its Stop shows over the
 * row's end on hover or focus, beside the button that opens the thread and never inside it.
 */
function PanelRow({ row, stop }: { row: DelegateStatusRow; stop: (row: DelegateStatusRow) => void }) {
  const harnessName = useApp((s) => s.harnesses?.harnesses.find((h) => h.id === row.harness)?.name);
  const stoppable = canStop(row);
  const detail = [runsOn(row), row.branch].filter(Boolean).join(" · ");
  return (
    <div className="group relative flex min-w-0 shrink-0 items-start gap-2">
      <button
        type="button"
        onClick={() => (row.state === "needs" ? reviewRequest(row.id) : selectThread(row.id))}
        className={PANEL_ROW}
      >
        <TranscriptPair
          icon={
            row.harness ? <HarnessIcon id={row.harness} name={harnessName} size={16} /> : <Bot size={16} />
          }
          title={row.title}
        >
          <StateWord row={row} idle={idleText(row.idleMs)} />
          {detail && <span className="truncate">· {detail}</span>}
          {row.pull?.pull && <span>{pullText(row.pull)}</span>}
        </TranscriptPair>
      </button>
      {stoppable && (
        <span className="shrink-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
          <StopButton row={row} stop={stop} />
        </span>
      )}
    </div>
  );
}

/** One delegate in the transcript's reply: its state and idle time, then what it ran and on what. */
function StatusLine({ row }: { row: DelegateStatusRow }) {
  const detail = detailOf(row);
  return (
    <button
      type="button"
      onClick={() => (row.state === "needs" ? reviewRequest(row.id) : selectThread(row.id))}
      className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1 text-left hover:bg-fill-subtle active:bg-fill-strong"
    >
      <TranscriptPair
        icon={<span className={cx("size-2 rounded-full", TINT[row.state])} />}
        title={row.title}
      >
        <StateWord row={row} idle={idleText(row.idleMs)} />
        {detail && <span className="truncate">· {detail}</span>}
      </TranscriptPair>
    </button>
  );
}

function StateWord({ row, idle }: { row: DelegateStatusRow; idle: string }) {
  return (
    <span
      className={cx(
        "shrink-0 text-sub",
        row.state === "needs" ? "text-warning" : row.state === "failed" ? "text-danger" : "text-fg-muted",
      )}
    >
      {AGENT_WORD[row.state]}
      {idle ? ` · ${idle}` : ""}
    </span>
  );
}

function StopButton({ row, stop }: { row: DelegateStatusRow; stop: (row: DelegateStatusRow) => void }) {
  return (
    <Tooltip label="Stop this work in that thread">
      <button
        type="button"
        aria-label={`Stop ${row.title}`}
        onClick={() => stop(row)}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-fg-faint hover:bg-fill hover:text-fg active:bg-fill-strong"
      >
        <X size={12} strokeWidth={2.5} />
      </button>
    </Tooltip>
  );
}

/**
 * Extra activity without a dedicated transcript card (including a workflow run:
 * its row comes first, always shown, with its own Stop), and folded to a summary
 * until opened: how many delegates there are and what needs the
 * reader in its own tint. Opened, it lists a row per delegate (state, idle time, account and model,
 * branch, pull request and checks) with Open and Stop, scrolled inside a bounded height; Escape folds
 * it again. Read off the app's own state every couple of seconds, and the pull requests every
 * half minute, so it moves without the thread being asked anything.
 */
export function DelegateStatusPanel({
  threadId,
  shownTargets,
  shownRuns,
}: {
  threadId: string;
  shownTargets: ReadonlySet<string>;
  shownRuns: ReadonlySet<string>;
}) {
  const [allRows, setRows] = useState<DelegateStatusRow[]>([]);
  const [folded, setFolded] = useState(true);
  const [showEnded, setShowEnded] = useState(false);
  const header = useRef<HTMLButtonElement>(null);
  // A workflow run the thread started is this panel's too: one place for what the thread has going.
  const active = liveRuns(useThreadRuns(threadId)).filter((run) => !shownRuns.has(run.id));
  useEffect(() => {
    void loadWorkflowRuns(threadId);
  }, [threadId]);
  useEffect(() => {
    const read = () => {
      const state = useApp.getState();
      const next = statusRows(delegateStatusInputs(state, threadId), Date.now());
      setRows((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    read();
    const unsubscribe = useApp.subscribe((state, previous) => {
      if (state.links.links !== previous.links.links) read();
    });
    const timer = setInterval(read, REFRESH_MS);
    return () => {
      unsubscribe();
      clearInterval(timer);
    };
  }, [threadId]);
  const rows = allRows.filter((row) => !shownTargets.has(row.id));
  const live = rows.some((row) => row.state === "working" || row.state === "needs");
  // The delegates whose pull request can still change: not merged, not closed.
  const open = rows
    .filter((row) => !row.pull?.pull || (!row.pull.pull.merged && row.pull.pull.state === "open"))
    .map((row) => row.id)
    .join(",");
  useEffect(() => {
    if (!live || !open) return;
    const load = () => {
      if (document.hidden) return;
      for (const id of open.split(",")) {
        void readDelegatePull(id, PULL_REFRESH_MS).then((pull) => {
          setRows((prev) => prev.map((row) => (row.id === id ? { ...row, pull } : row)));
        });
      }
    };
    load();
    const timer = setInterval(load, PULL_REFRESH_MS);
    return () => clearInterval(timer);
  }, [live, open]);
  if (!live && !active.length) return null;
  const only = rows.length === 1 ? rows[0] : undefined;
  const stop = (row: DelegateStatusRow) => void stopDelegate(threadId, row.id);
  const ended = rows.filter(finished);
  // A few finished rows are read faster than a fold over them; more would push out what still works.
  const fold = ended.length > 2 && ended.length < rows.length;
  const shown = fold && !showEnded ? rows.filter((row) => !finished(row)) : rows;
  const rowsId = `delegate-status-${threadId}`;
  return (
    <section
      aria-label="Delegate status"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || folded) return;
        event.stopPropagation();
        setFolded(true);
        header.current?.focus();
      }}
      className={cx("flex flex-col gap-0.5", live && "w-full min-w-0 max-w-xl")}
    >
      {active.map((run) => (
        <Suspense key={run.id} fallback={null}>
          <WorkflowStatusRow run={run} threadId={threadId} />
        </Suspense>
      ))}
      {live && only && <PanelRow row={only} stop={stop} />}
      {live && !only && (
        <>
          <div className="flex min-w-0 items-center">
            <button
              ref={header}
              type="button"
              aria-expanded={!folded}
              aria-controls={folded ? undefined : rowsId}
              onClick={() => setFolded(!folded)}
              className={cx(activityButton, "text-fg-muted hover:text-fg")}
            >
              <RowMark>
                <Layers size={16} />
              </RowMark>
              <span className="min-w-0">
                {panelLabelParts(rows).map((part, i) => (
                  <span
                    key={part.text}
                    className={cx(
                      part.state === "needs" && "text-warning",
                      part.state === "failed" && "text-danger",
                    )}
                  >
                    {i > 0 && <span className="text-fg-faint"> · </span>}
                    {part.text}
                  </span>
                ))}
              </span>
              <RowChevron end open={!folded} />
            </button>
          </div>
          {!folded && (
            <div
              id={rowsId}
              className={cx(stepDetail, "flex max-h-[min(264px,35vh)] min-w-0 flex-col overflow-y-auto")}
            >
              {shown.map((row) => (
                <PanelRow key={row.id} row={row} stop={stop} />
              ))}
              {fold && (
                <button
                  type="button"
                  aria-expanded={showEnded}
                  onClick={() => setShowEnded(!showEnded)}
                  className={cx(PANEL_ROW, "flex-none text-caption text-fg-faint")}
                >
                  <RowChevron open={showEnded} />
                  {showEnded ? "Hide finished" : `${ended.length} finished`}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * The reply to a bare "status": the same rows, drawn as the transcript's own card with the words
 * that it came from the app and not the model, so nobody reads it as the thread's reasoning.
 */
export function StatusReplyRow({ rows }: { rows: readonly DelegateStatusRow[] }) {
  const settled = rows.filter(settledStatus);
  const visible = rows.filter((row) => !settledStatus(row));
  return (
    <div className={cx(agentCard, "flex flex-col gap-1 p-1")}>
      <div className="flex flex-wrap items-center gap-2 px-2 py-1 text-sub text-fg-muted">
        <RowMark>
          <Layers size={16} />
        </RowMark>
        <span className="font-medium text-fg text-callout">Status</span>
        <span className="min-w-0 truncate">· {statusSummary(rows)}</span>
        <span className="ml-auto shrink-0 text-fg-faint">Local reply · no model turn</span>
      </div>
      {visible.map((row) => (
        <StatusLine key={row.id} row={row} />
      ))}
      {settled.length > 0 && (
        <details className="px-2 text-caption text-fg-muted">
          <summary className="cursor-pointer rounded-lg py-1 hover:bg-fill-subtle">
            {settledSummary(settled)}
          </summary>
          {settled.map((row) => (
            <StatusLine key={row.id} row={row} />
          ))}
        </details>
      )}
    </div>
  );
}
