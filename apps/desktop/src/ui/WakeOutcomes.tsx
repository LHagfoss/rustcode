import { useState } from "react";
import { stateOf } from "../state/host";
import { isActive, LINK_LABEL, type Link, matchesLink } from "../state/orchestration";
import { selectThread, useApp } from "../state/store";
import type { ThreadState } from "../state/thread";
import { useAvailableThread } from "../state/threadMachines";
import { harnessId, recordedWake, type WakeDelegate, type WakeNotice } from "../state/wakeNotice";
import { HarnessIcon } from "./HarnessIcon";
import { Check, CircleAlert, CircleX, Layers, MessageCircleQuestion, PauseCircle } from "./icons";
import { LinkStateIcon } from "./Links";
import { cx, Tooltip } from "./primitives";
import { activityButton, RowChevron, RowMark, stepDetail } from "./TranscriptParts";

const stopped = (state: string) => state === "cancelled" || state === "interrupted";

const outcomeLabels: Record<string, string> = {
  ...LINK_LABEL,
  interrupted: "Stopped",
  asked: "Asked for input",
  stalled: "Stalled",
};

function summaryLabel({ finished, label, stalls, stalled, asking }: WakeNotice, open: boolean) {
  if (open && stalled?.includes("Delegate stalled:") && stalls) {
    label =
      label.slice(0, -stalled.length) +
      (stalls.length === 1 ? "1 delegate stalled" : `${stalls.length} delegates stalled`);
  }
  if (asking.length > 1) label = label.replace("delegates need you", "delegates asked for input");
  const count = finished.filter((entry) => stopped(entry.state)).length;
  if (!count) return label;
  if (count === finished.length) return label.replace("finished", "stopped");
  return `${label} · ${count} stopped`;
}

const columns = "grid grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-2";

function Outcome({ entry, single }: { entry: WakeDelegate; single: boolean }) {
  const { state, worked, harness, reason } = entry;
  const title = entry.title || entry.linkId || "Delegate";

  return (
    <>
      <RowMark>
        {harness ? <HarnessIcon id={harnessId(harness)} name={harness} size={16} /> : <Layers size={16} />}
      </RowMark>
      <span className="@max-sm:col-span-3 [overflow-wrap:anywhere]">
        {single && <span className="sr-only">Delegate </span>}
        {title}
        {harness && !title.split(" · ").includes(harness) && <span className="sr-only"> {harness}</span>}
      </span>
      <span className="contents flex-wrap items-center gap-2 @max-sm:col-span-3 @max-sm:col-start-2 @max-sm:flex">
        {worked && <span className="text-right text-caption tabular whitespace-nowrap">{worked}</span>}
        <span
          className={cx(
            "col-start-4 flex min-w-20 items-center gap-1.5 whitespace-nowrap text-caption",
            state === "failed" && "text-danger",
            (state === "needs_user" || state === "stalled") && "text-warning",
          )}
        >
          {state === "done" && <Check size={13} className={single ? "text-fg-muted" : "text-success"} />}
          {(state === "failed" || state === "needs_user") && <LinkStateIcon state={state} size={13} />}
          {state === "asked" && <MessageCircleQuestion size={13} />}
          {stopped(state) && <PauseCircle size={13} />}
          {state === "stalled" && <CircleAlert size={13} />}
          {Object.hasOwn(outcomeLabels, state) ? outcomeLabels[state] : state}
        </span>
      </span>
      {reason && (
        <span className="col-span-3 col-start-2 text-caption [overflow-wrap:anywhere]">{reason}</span>
      )}
    </>
  );
}

const latestAsk = new WeakMap<ThreadState["items"], Map<Link, string>>();

function superseded(parent: ThreadState | undefined, link: Link, id?: string) {
  if (!parent || !id) return false;
  const asks = (item: { text: string }) =>
    recordedWake(item)?.asking.some((a) => a.linkId && matchesLink(link, a.linkId, a.target ?? link.target));
  if (parent.queue.some((q) => q.wake && asks(q))) return true;
  const { items } = parent;
  let latest = latestAsk.get(items);
  if (!latest) {
    latest = new Map();
    latestAsk.set(items, latest);
  }
  if (!latest.has(link)) {
    const wake = items.findLast((item) => item.kind === "user" && item.wake && asks(item));
    if (wake) latest.set(link, wake.id);
  }
  return latest.get(link) !== id;
}

function DelegateDetail({ entry, single = false }: { entry: WakeDelegate; single?: boolean }) {
  const { linkId } = entry;
  const link = useApp((s) => {
    if (!linkId || (entry.target && entry.state !== "needs_user")) return;
    const matches = s.links.links.filter((l) => matchesLink(l, linkId, entry.target ?? l.target));
    return matches.length === 1 ? matches[0] : undefined;
  });
  const target = entry.target || link?.target;
  const available = useAvailableThread(target);
  const row = "col-span-full grid min-w-0 grid-cols-subgrid items-center py-0.5 text-callout";
  const asked = useApp(
    (s) =>
      entry.state === "needs_user" &&
      linkId &&
      (!link ||
        !isActive(link.state) ||
        stateOf(s, link) !== "needs_user" ||
        superseded(s.threads[link.orchestrator], link, entry.wakeId)),
  );
  const body = <Outcome entry={asked ? { ...entry, state: "asked" } : entry} single={single} />;
  if (!available) return <div className={row}>{body}</div>;
  return (
    <Tooltip label="Open thread">
      <button
        type="button"
        className={cx(
          row,
          "rounded-chip text-left hover:bg-fill-subtle hover:text-fg focus-visible:bg-fill-subtle focus-visible:text-fg",
        )}
        onClick={() => selectThread(available)}
      >
        <span className="sr-only">Open thread </span>
        {body}
      </button>
    </Tooltip>
  );
}

export function WakeOutcomes({
  notice,
  open,
  onToggle,
}: {
  notice: WakeNotice;
  open: boolean;
  onToggle: () => void;
}) {
  const stalls = notice.stalls ?? [];
  const entries = [...notice.finished, ...notice.asking, ...stalls];
  const loneStall = entries.length === 1 && notice.label.startsWith("Delegate stalled:");
  if (
    entries.length === 1 &&
    (!notice.stalled || (loneStall && entries[0]?.linkId)) &&
    (!notice.needsUser || notice.asking.length) &&
    entries[0]?.title
  ) {
    return (
      <div className={cx("@container w-full min-w-0 max-w-md text-fg-muted", columns)}>
        <DelegateDetail entry={entries[0]} single />
      </div>
    );
  }
  const label = summaryLabel(notice, open && !loneStall);
  const mixed = /^(\d+ delegates · )(\d+ failed)(.*)$/.exec(label);
  const summary = (
    <>
      <RowMark>
        {notice.failed ? (
          <CircleX size={16} className="text-danger" />
        ) : notice.needsUser ? (
          <MessageCircleQuestion size={16} className="text-warning" />
        ) : notice.stalled ? (
          <CircleAlert size={16} className="text-warning" />
        ) : notice.finished.some((entry) => stopped(entry.state)) ? (
          <PauseCircle size={16} />
        ) : (
          <Layers size={16} />
        )}
      </RowMark>
      <span className={cx("min-w-0 [overflow-wrap:anywhere]", notice.failed && !mixed && "text-danger")}>
        {mixed ? (
          <>
            {mixed[1]}
            <span className="text-danger">{mixed[2]}</span>
            {mixed[3]}
          </>
        ) : (
          label
        )}
        {!open && notice.titles && <span className="sr-only"> {notice.titles}</span>}
        {!open && notice.harness && <span className="sr-only"> {notice.harness}</span>}
        {!open && notice.reason && <span className="block text-caption text-fg-muted">{notice.reason}</span>}
      </span>
      {!open && notice.worked && <span className="shrink-0 text-caption tabular">{notice.worked}</span>}
    </>
  );
  if (!entries.length || loneStall)
    return <div className="flex items-center gap-2 text-callout text-fg-muted">{summary}</div>;
  return (
    <div className="@container w-full min-w-0 max-w-md">
      <button
        type="button"
        className={cx(activityButton, "text-fg-muted hover:text-fg")}
        aria-expanded={open}
        onClick={onToggle}
      >
        {summary}
        <RowChevron open={open} />
      </button>
      {open && <Details entries={entries} notice={notice} />}
    </div>
  );
}

function Details({ entries, notice }: { entries: WakeDelegate[]; notice: WakeNotice }) {
  const [all, setAll] = useState(false);
  const primary: WakeDelegate[] = [];
  const other: WakeDelegate[] = [];
  const compact = entries.length > 6 && (notice.failed || notice.needsUser || notice.stalled);
  for (const entry of entries) {
    (compact && (entry.state === "done" || stopped(entry.state)) ? other : primary).push(entry);
  }
  const detail = (entry: WakeDelegate, i: number) => (
    <DelegateDetail key={`${i}-${entry.linkId}`} entry={entry} />
  );
  return (
    <div className={cx(stepDetail, columns, "text-fg-muted")}>
      {primary.map(detail)}
      {other.length > 0 && (
        <button
          type="button"
          className={cx(activityButton, "col-span-3 col-start-2")}
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all
            ? "Show fewer outcomes"
            : `Show ${other.length} more ${other.length === 1 ? "outcome" : "outcomes"}`}
          <RowChevron open={all} />
        </button>
      )}
      {all && other.map((entry, i) => detail(entry, primary.length + i))}
    </div>
  );
}
