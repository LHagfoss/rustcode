// Where an orchestrator thread's delegates stand (issue 3651): the pinned panel above the composer,
// refreshed while it is open, and the row a bare "status" message gets as its local reply. Both draw
// `DelegateStatusRow`s (state/delegateStatus.ts), so they say the same thing in the same words.

import { useEffect, useRef, useState } from "react";
import {
  canStop,
  type DelegateStatusRow,
  finished,
  idleText,
  panelLabelParts,
  panelMarks,
  pullText,
  runsOn,
  settledStatus,
  settledSummary,
  statusRows,
  statusSummary,
} from "../state/delegateStatus";
import { AGENT_WORD, type AgentState } from "../state/delegates";
import { delegateStatusInputs, readDelegatePull, stopDelegate } from "../state/host";
import { selectThread, setView, useApp } from "../state/store";
import { liveRuns, loadWorkflowRuns, useThreadRuns } from "../state/workflows";
import { AgentMarks } from "./AgentStack";
import { HarnessIcon } from "./HarnessIcon";
import { Bot, Check, ChevronDown, Layers, Rows3, X } from "./icons";
import { cx, Pill, Spinner, Tooltip } from "./primitives";
import { WorkflowStatusRow } from "./WorkflowRuns";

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
  "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-xl px-3 text-left hover:bg-fill-subtle active:bg-fill-strong";

/**
 * One delegate in the panel: whose it is, what it does and where it stands. Its Stop shows over the
 * row's end on hover or focus, beside the button that opens the thread and never inside it.
 */
function PanelRow({ row, stop }: { row: DelegateStatusRow; stop: (row: DelegateStatusRow) => void }) {
  const harnessName = useApp((s) => s.harnesses?.harnesses.find((h) => h.id === row.harness)?.name);
  const stoppable = canStop(row);
  const detail = [runsOn(row), row.branch].filter(Boolean).join(" · ");
  return (
    <div className="group relative flex min-w-0 shrink-0">
      <button type="button" onClick={() => selectThread(row.id)} className={PANEL_ROW}>
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-fg-muted">
          {row.harness ? <HarnessIcon id={row.harness} name={harnessName} size={14} /> : <Bot size={14} />}
        </span>
        <span className={cx("min-w-0 truncate text-callout", finished(row) ? "text-fg-muted" : "text-fg")}>
          {row.title}
        </span>
        {detail && (
          <span className="hidden min-w-0 shrink-[2] truncate text-caption text-fg-faint group-focus-within:block group-hover:block">
            {detail}
          </span>
        )}
        <span
          className={cx(
            "ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-caption text-fg-faint tabular",
            stoppable && "group-focus-within:pr-6 group-hover:pr-6 [@media(hover:none)]:pr-6",
          )}
        >
          <PanelState row={row} />
        </span>
      </button>
      {stoppable && (
        <span className="absolute top-1 right-2 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
          <StopButton row={row} stop={stop} />
        </span>
      )}
    </div>
  );
}

/** Where a panel row stands: words only for what needs reading, a mark for what is going well. */
function PanelState({ row }: { row: DelegateStatusRow }) {
  const pull = row.pull?.pull ? pullText(row.pull) : "";
  const word = AGENT_WORD[row.state];
  if (row.state === "needs") return <span className="text-warning">{word}</span>;
  if (row.state === "failed") return <span className="text-danger">{word}</span>;
  if (row.state === "stopped") return <span>{word}</span>;
  return (
    <>
      {pull && <span>{pull}</span>}
      {row.state === "working" ? (
        <>
          {idleText(row.idleMs) && <span>{idleText(row.idleMs)}</span>}
          <Spinner size={10} className="text-accent" />
        </>
      ) : (
        <Check size={14} aria-hidden className="text-success" />
      )}
      <span className="sr-only">{word}</span>
    </>
  );
}

/** One delegate in the transcript's reply: its state and idle time, then what it ran and on what. */
function StatusLine({ row, onOpen }: { row: DelegateStatusRow; onOpen: (id: string) => void }) {
  const detail = detailOf(row);
  return (
    <button
      type="button"
      onClick={() => onOpen(row.id)}
      className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg px-2 py-1 text-left hover:bg-fill-subtle active:bg-fill-strong"
    >
      <span className="flex min-w-0 items-center gap-2 text-callout">
        <span aria-hidden className={cx("size-1.5 shrink-0 rounded-full", TINT[row.state])} />
        <span className="min-w-0 truncate">{row.title}</span>
        <StateWord row={row} idle={idleText(row.idleMs)} />
      </span>
      {detail && <span className="truncate pl-4 text-caption text-fg-faint">{detail}</span>}
    </button>
  );
}

function StateWord({ row, idle }: { row: DelegateStatusRow; idle: string }) {
  return (
    <span
      className={cx(
        "ml-auto shrink-0 text-caption",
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
 * Pinned above the composer while a thread has delegates working or waiting (or a workflow run going:
 * its row comes first, always shown, with its own Stop), and folded to one line
 * until opened: the harness icons of what is live, how many delegates there are, and what needs the
 * reader in its own tint. Opened, it lists a row per delegate (state, idle time, account and model,
 * branch, pull request and checks) with Open and Stop, scrolled inside a bounded height; Escape folds
 * it again. Read off the app's own state every couple of seconds, and the pull requests every
 * half minute, so it moves without the thread being asked anything. A fan-out keeps the line once its
 * threads finish, for the Compare at its end.
 */
export function DelegateStatusPanel({ threadId }: { threadId: string }) {
  const [rows, setRows] = useState<DelegateStatusRow[]>([]);
  const [folded, setFolded] = useState(true);
  const [showEnded, setShowEnded] = useState(false);
  const header = useRef<HTMLButtonElement>(null);
  // A workflow run the thread started is this panel's too: one place for what the thread has going.
  const active = liveRuns(useThreadRuns(threadId));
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
    const timer = setInterval(read, REFRESH_MS);
    return () => clearInterval(timer);
  }, [threadId]);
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
  const fanOut = useApp((s) => s.links.fanOuts.findLast((f) => f.orchestrator === threadId)?.id);
  if (!live && !active.length && !fanOut) return null;
  const only = rows.length === 1 && !fanOut ? rows[0] : undefined;
  const stop = (row: DelegateStatusRow) => void stopDelegate(threadId, row.id);
  const ended = rows.filter(finished);
  // A few finished rows are read faster than a fold over them; more would push out what still works.
  const fold = ended.length > 2 && ended.length < rows.length;
  const shown = fold && !showEnded ? rows.filter((row) => !finished(row)) : rows;
  const compare = fanOut && (
    <Pill size="sm" quiet className="text-caption" onClick={() => setView({ kind: "compare", fanOut })}>
      <Rows3 size={12} /> Compare
    </Pill>
  );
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
      className="flex flex-col gap-0.5"
    >
      {active.map((run) => (
        <WorkflowStatusRow key={run.id} run={run} threadId={threadId} />
      ))}
      {live && only && <PanelRow row={only} stop={stop} />}
      {(live || fanOut) && !only && (
        <>
          <div className="relative flex min-w-0 items-center">
            <button
              ref={header}
              type="button"
              aria-expanded={!folded}
              aria-controls={folded ? undefined : rowsId}
              onClick={() => setFolded(!folded)}
              className={cx(PANEL_ROW, "text-caption text-fg-muted")}
            >
              {folded && live && (
                <AgentMarks agents={panelMarks(rows)} size="sidebar" tone="surface" live={false} />
              )}
              <span className={cx("min-w-0 truncate", compare && "pr-20")}>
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
              <ChevronDown
                size={12}
                aria-hidden
                className={cx(
                  "ml-auto shrink-0 text-fg-faint transition-transform duration-200",
                  folded && "rotate-180",
                )}
              />
            </button>
            {compare && <span className="absolute right-8">{compare}</span>}
          </div>
          {!folded && (
            <div id={rowsId} className="flex max-h-[min(264px,35vh)] flex-col overflow-y-auto">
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
                  <ChevronDown
                    size={12}
                    aria-hidden
                    className={cx("mx-0.5 transition-transform duration-200", !showEnded && "-rotate-90")}
                  />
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
    <div className="flex flex-col gap-1 rounded-xl border border-border bg-fill-subtle px-1 py-1.5">
      <div className="flex items-center gap-1.5 px-2 text-caption text-fg-muted">
        <Layers size={12} aria-hidden className="shrink-0 text-fg-faint" />
        <span className="font-medium text-fg">Status</span>
        <span className="min-w-0 truncate">· {statusSummary(rows)}</span>
        <span className="ml-auto shrink-0 text-fg-faint">Local reply · no model turn</span>
      </div>
      {visible.map((row) => (
        <StatusLine key={row.id} row={row} onOpen={selectThread} />
      ))}
      {settled.length > 0 && (
        <details className="px-2 text-caption text-fg-muted">
          <summary className="cursor-pointer rounded-lg py-1 hover:bg-fill-subtle">
            {settledSummary(settled)}
          </summary>
          {settled.map((row) => (
            <StatusLine key={row.id} row={row} onOpen={selectThread} />
          ))}
        </details>
      )}
    </div>
  );
}
