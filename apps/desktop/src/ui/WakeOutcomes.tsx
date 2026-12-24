import { LINK_LABEL, type Link } from "../state/orchestration";
import { selectThread, useApp } from "../state/store";
import { isLoaded } from "../state/thread";
import { useThreadOffline } from "../state/threadMachines";
import { sessionById } from "../state/threadStatus";
import { harnessId, type WakeDelegate, type WakeNotice } from "../state/wakeNotice";
import { HarnessIcon } from "./HarnessIcon";
import { Check, CircleAlert, CircleX, Layers, MessageCircleQuestion, PauseCircle } from "./icons";
import { LinkStateIcon } from "./Links";
import { cx, Tooltip } from "./primitives";
import { activityButton, RowChevron, RowMark, stepDetail } from "./TranscriptParts";

function linkedTarget(links: Link[], id: string) {
  const matches = links.filter((link) => link.id === id || link.legacyId === id);
  return matches.length === 1 ? matches[0]?.target : undefined;
}

const stopped = (state: string) => state === "cancelled" || state === "interrupted";

function outcomeLabel(state: string) {
  if (stopped(state)) return "Stopped";
  if (state === "stalled") return "Stalled";
  if (state === "needs_user" || state === "failed" || state === "done") return LINK_LABEL[state];
  return state;
}

function summaryLabel(notice: WakeNotice) {
  const count = notice.finished.filter((entry) => stopped(entry.state)).length;
  if (!count) return notice.label;
  if (count === notice.finished.length) return notice.label.replace("finished", "stopped");
  return `${notice.label} · ${count} stopped`;
}

const columns = "grid grid-cols-[auto_minmax(0,1fr)_auto_auto] gap-x-2";

function Outcome({ entry, summary = false }: { entry: WakeDelegate; summary?: boolean }) {
  const { state, worked, harness, reason } = entry;
  const title = entry.title || entry.linkId || "Delegate";

  return (
    <>
      <RowMark>
        {harness ? <HarnessIcon id={harnessId(harness)} name={harness} size={16} /> : <Layers size={16} />}
      </RowMark>
      <span className={summary ? "truncate" : "[overflow-wrap:anywhere]"}>
        {title}
        {harness && !title.split(" · ").includes(harness) && <span className="sr-only"> {harness}</span>}
      </span>
      <span className="text-right text-caption tabular">{worked}</span>
      <span
        className={cx(
          "flex min-w-20 items-center gap-1.5 whitespace-nowrap text-caption",
          state === "failed" && "text-danger",
          (state === "needs_user" || state === "stalled") && "text-warning",
        )}
      >
        {state === "done" && <Check size={13} className={summary ? "text-fg-muted" : "text-success"} />}
        {(state === "failed" || state === "needs_user") && <LinkStateIcon state={state} size={13} />}
        {stopped(state) && <PauseCircle size={13} />}
        {state === "stalled" && <CircleAlert size={13} />}
        {outcomeLabel(state)}
        {summary && <RowChevron open={false} end />}
      </span>
      {reason && (
        <span
          className={cx(
            "col-span-3 col-start-2 text-caption [overflow-wrap:anywhere]",
            summary && "line-clamp-2",
          )}
        >
          {reason}
        </span>
      )}
    </>
  );
}

function DelegateDetail({ entry }: { entry: WakeDelegate }) {
  const links = useApp((s) => (entry.target ? undefined : s.links.links));
  const target = entry.target || (links && entry.linkId && linkedTarget(links, entry.linkId));
  const known = useApp(
    (s) =>
      !!target &&
      (!!sessionById(s, target) || (Object.hasOwn(s.threads, target) && isLoaded(s.threads[target]))),
  );
  const offline = useThreadOffline(target);
  const row = "col-span-full grid min-w-0 grid-cols-subgrid items-center py-0.5 text-callout";
  const body = <Outcome entry={entry} />;
  if (!target || !known || offline) return <div className={row}>{body}</div>;
  return (
    <Tooltip label="Open thread">
      <button
        type="button"
        className={cx(
          row,
          "rounded-chip text-left hover:bg-fill-subtle hover:text-fg focus-visible:bg-fill-subtle focus-visible:text-fg",
        )}
        onClick={() => selectThread(target)}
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
  const entries = [...notice.finished, ...notice.asking];
  const single = entries.length === 1 && !notice.stalled && entries[0]?.title ? entries[0] : undefined;
  const summary = (
    <>
      <RowMark>
        {notice.failed ? (
          <CircleX size={16} className="text-danger" />
        ) : notice.asking.length ? (
          <MessageCircleQuestion size={16} className="text-warning" />
        ) : notice.stalled ? (
          <CircleAlert size={16} className="text-warning" />
        ) : notice.finished.some((entry) => stopped(entry.state)) ? (
          <PauseCircle size={16} />
        ) : (
          <Layers size={16} />
        )}
      </RowMark>
      <span className={cx("min-w-0 [overflow-wrap:anywhere]", notice.failed && "text-danger")}>
        {summaryLabel(notice)}
        {!open && notice.titles && <span className="sr-only"> {notice.titles}</span>}
        {!open && notice.harness && <span className="sr-only"> {notice.harness}</span>}
        {!open &&
          entries.map(
            (entry, i) =>
              entry.reason && (
                <span key={i} className="block text-caption text-fg-muted">
                  {entries.length > 1 && entry.title && `${entry.title}: `}
                  {entry.reason}
                </span>
              ),
          )}
      </span>
      {!open && notice.worked && <span className="shrink-0 text-caption tabular">{notice.worked}</span>}
    </>
  );
  if (!entries.length)
    return <div className="flex items-center gap-2 text-callout text-fg-muted">{summary}</div>;
  return (
    <div className="w-full min-w-0 max-w-md">
      <button
        type="button"
        className={cx(activityButton, "text-fg-muted hover:text-fg")}
        aria-expanded={open}
        onClick={onToggle}
      >
        {!open && single ? (
          <span className={cx(columns, "w-md min-w-0 items-center")}>
            <span className="sr-only">Delegate </span>
            <Outcome entry={single} summary />
          </span>
        ) : (
          <>
            {summary}
            <RowChevron open={open} />
          </>
        )}
      </button>
      {open && (
        <div className={cx(stepDetail, columns, "text-fg-muted")}>
          {entries.map((entry, i) => (
            <DelegateDetail key={`${i}-${entry.linkId}`} entry={entry} />
          ))}
        </div>
      )}
    </div>
  );
}
