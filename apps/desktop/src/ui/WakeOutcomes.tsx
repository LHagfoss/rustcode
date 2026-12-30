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
import {
  activityButton,
  delegateGroup,
  delegateLimit,
  RowChevron,
  RowMark,
  stepDetail,
  TranscriptPair,
} from "./TranscriptParts";

const stopped = (state: string) => state === "cancelled" || state === "interrupted";

const outcomeLabels: Record<string, string> = {
  ...LINK_LABEL,
  interrupted: "Stopped",
  asked: "Asked for input",
  stalled: "Stalled",
};

function summaryLabel({ finished, label, stalls, incomplete, asking }: WakeNotice) {
  if (incomplete) return label;
  const count = finished.filter((entry) => stopped(entry.state)).length;
  const total = finished.length + asking.length + (stalls?.length ?? 0);
  if (total > 1 && (asking.length || stalls?.length)) {
    const failed = finished.filter((entry) => entry.state === "failed").length;
    const parts = [`${total} delegates`];
    if (failed) parts.push(`${failed} failed`);
    if (asking.length) parts.push(`${asking.length} asked`);
    if (stalls?.length) parts.push(`${stalls.length} stalled`);
    if (count) parts.push(`${count} stopped`);
    return parts.join(" · ");
  }
  if (!count) return label;
  if (count === finished.length) return label.replace("finished", "stopped");
  return `${label} · ${count} stopped`;
}

const columns = "grid grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-2";

function Outcome({ entry, single }: { entry: WakeDelegate; single: boolean }) {
  const { state, worked, harness, reason } = entry;
  const title = entry.title || entry.linkId || "Delegate";

  const icon = harness ? (
    <HarnessIcon id={harnessId(harness)} name={harness} size={16} />
  ) : (
    <Layers size={16} />
  );
  const name = harness && !title.split(" · ").includes(harness) ? harness : undefined;
  const status = (
    <span
      className={cx(
        "flex items-center gap-1.5 whitespace-nowrap text-sub",
        !single && "col-start-4 min-w-20 pt-0.5",
        state === "failed" && "text-danger",
        (state === "needs_user" || state === "stalled") && "text-warning",
      )}
    >
      {state === "done" && <Check size={13} className="text-success" />}
      {(state === "failed" || state === "needs_user") && <LinkStateIcon state={state} size={13} />}
      {state === "asked" && <MessageCircleQuestion size={13} />}
      {stopped(state) && <PauseCircle size={13} />}
      {state === "stalled" && <CircleAlert size={13} />}
      {Object.hasOwn(outcomeLabels, state) ? outcomeLabels[state] : state}
    </span>
  );
  if (single) {
    return (
      <TranscriptPair
        icon={icon}
        title={
          <>
            <span className="sr-only">Delegate </span>
            {title}
          </>
        }
      >
        {status}
        {worked && <span className="whitespace-nowrap">· {worked}</span>}
        {name && <span className="truncate">· {name}</span>}
        {reason && (
          <span className="w-full text-callout leading-chat-sub [overflow-wrap:anywhere]">{reason}</span>
        )}
      </TranscriptPair>
    );
  }
  return (
    <>
      <RowMark>{icon}</RowMark>
      <span className="pt-0.5 text-fg @max-md:col-span-3 [overflow-wrap:anywhere]">
        {title}
        {name && <span className="sr-only"> {name}</span>}
      </span>
      <span className="contents flex-wrap items-center gap-2 @max-md:col-span-3 @max-md:col-start-2 @max-md:flex">
        {worked && <span className="pt-0.5 text-right text-sub tabular whitespace-nowrap">{worked}</span>}
        {status}
      </span>
      {reason && (
        <span className="col-span-3 col-start-2 text-callout leading-chat-sub [overflow-wrap:anywhere]">
          {reason}
        </span>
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
  const row = single
    ? "-ml-1.5 flex w-fit max-w-full px-1.5 py-1"
    : "col-span-full grid min-w-0 grid-cols-subgrid items-start py-0.5 text-callout";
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
  const entries = [...notice.asking, ...notice.finished, ...stalls];
  const loneStall = entries.length === 1 && notice.label.startsWith("Delegate stalled:");
  if (
    entries.length === 1 &&
    !notice.incomplete &&
    (!notice.stalled || (loneStall && entries[0]?.linkId)) &&
    (!notice.needsUser || notice.asking.length) &&
    entries[0]?.title
  ) {
    return (
      <div className={delegateGroup}>
        <DelegateDetail entry={entries[0]} single />
      </div>
    );
  }
  const priority = !notice.incomplete && (notice.failed || notice.needsUser || notice.stalled);
  const label = summaryLabel(notice);
  const expanded = open && entries.length > 1 && priority;
  const mixed = /^(\d+ delegates · )(\d+ failed)(.*)$/.exec(label);
  const summary = (
    <>
      <RowMark>
        {expanded ? (
          <Layers size={16} />
        ) : notice.failed ? (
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
      <span
        className={cx(
          "min-w-0 [overflow-wrap:anywhere]",
          notice.failed && !mixed && !expanded && "text-danger",
        )}
      >
        {expanded ? (
          <>{entries.length} delegate updates</>
        ) : mixed ? (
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
    <div className={delegateGroup}>
      <button
        type="button"
        className={cx(activityButton, "text-fg-muted hover:text-fg")}
        aria-description={expanded ? label : undefined}
        aria-expanded={open}
        onClick={onToggle}
      >
        {summary}
        <RowChevron open={open} />
      </button>
      {open && <Details entries={entries} compact={!!priority} />}
    </div>
  );
}

function Details({ entries, compact }: { entries: WakeDelegate[]; compact: boolean }) {
  const [all, setAll] = useState(false);
  const primary: WakeDelegate[] = [];
  const other: WakeDelegate[] = [];
  for (const entry of entries) {
    const defer = compact || primary.length >= delegateLimit;
    (defer && entry.state === "done" ? other : primary).push(entry);
  }
  const detail = (entry: WakeDelegate, i: number) => (
    <DelegateDetail key={`${i}-${entry.linkId}`} entry={entry} />
  );
  return (
    <div className={cx(stepDetail, columns, "gap-y-1 text-fg-muted")}>
      {primary.map(detail)}
      {other.length > 0 && (
        <button
          type="button"
          className={cx(activityButton, "col-span-3 col-start-2")}
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all
            ? "Show fewer"
            : !compact
              ? `Show ${other.length} more`
              : `${other.length} ${other.length === 1 ? "other" : "others"} finished`}
          <RowChevron open={all} />
        </button>
      )}
      {all && other.map((entry, i) => detail(entry, primary.length + i))}
    </div>
  );
}
