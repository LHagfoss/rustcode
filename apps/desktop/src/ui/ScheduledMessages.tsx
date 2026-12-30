// The messages written now and sent later, in a card over the composer: what the message says, the
// countdown to its time, and the two things it can do before then — send it now, or drop it. A card
// is not a queued row: a queued row waits behind a turn and reads at the end of the transcript, while
// this has a time of its own and never runs until then (state/schedule.ts).

import { useState } from "react";
import { useNow } from "../lib/useNow";
import { countdown, type ScheduledMessage, scheduledSummary, whenText } from "../state/schedule";
import { removeScheduled, sendScheduledNow, useApp } from "../state/store";
import { NoticeMenu, NoticeRow, noticeCard } from "./ComposerNotice";

import { cx, Pill, Tooltip } from "./primitives";
import { RowChevron } from "./TranscriptParts";

function ScheduledCard({
  threadId,
  item,
  now,
  ready,
}: {
  threadId: string;
  item: ScheduledMessage;
  now: number;
  ready: boolean;
}) {
  const summary = scheduledSummary(item.text, item.extras);
  const due = countdown(item.due, now);
  return (
    <div role="group" aria-label={`Scheduled message: ${summary}`}>
      <NoticeRow
        title={
          <Tooltip label={`${summary} · ${whenText(item.due, now)}`}>
            <span className="line-clamp-1">{summary}</span>
          </Tooltip>
        }
        detail={<span className="block truncate tabular ">{due}</span>}
        actions={
          <>
            <Tooltip label={ready ? undefined : "Not connected"}>
              <span className="inline-flex shrink-0">
                <Pill quiet disabled={!ready} onClick={() => void sendScheduledNow(threadId, item.id)}>
                  Send now
                </Pill>
              </span>
            </Tooltip>
            <NoticeMenu
              label={`More actions for ${summary}`}
              action="Delete scheduled message"
              onSelect={() => removeScheduled(threadId, item.id)}
            />
          </>
        }
      />
    </div>
  );
}

export function ScheduledCards({ threadId, rows }: { threadId: string; rows: ScheduledMessage[] }) {
  const ready = useApp((s) => s.engine.phase === "ready");
  const [open, setOpen] = useState(false);
  // The countdown is the only thing that changes while the card waits: one tick a second.
  const now = useNow(true);
  if (rows.length === 1) {
    return (
      <div className={noticeCard}>
        <ScheduledCard threadId={threadId} item={rows[0]!} now={now} ready={ready} />
      </div>
    );
  }
  const next = countdown(rows[0]!.due, now);
  return (
    <div className={cx(noticeCard, "max-h-[45dvh] overflow-y-auto overscroll-contain")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group flex min-h-9 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-left hover:bg-fill-subtle"
      >
        <span className="min-w-0 flex-1 truncate text-callout">
          {rows.length} scheduled {!open && <span className="text-fg-muted">· next {next}</span>}
        </span>
        <RowChevron open={open} />
      </button>
      {open &&
        rows.map((item) => (
          <ScheduledCard key={item.id} threadId={threadId} item={item} now={now} ready={ready} />
        ))}
    </div>
  );
}
