// The messages written now and sent later, in a card over the composer: what the message says, the
// countdown to its time, and the two things it can do before then — send it now, or drop it. A card
// is not a queued row: a queued row waits behind a turn and reads at the end of the transcript, while
// this has a time of its own and never runs until then (state/schedule.ts).

import { useState } from "react";
import { useNow } from "../lib/useNow";
import { countdown, type ScheduledMessage, scheduledSummary, whenText } from "../state/schedule";
import { removeScheduled, sendScheduledNow, useApp } from "../state/store";
import { NoticeRow, noticeCard } from "./ComposerNotice";
import { Clock, X } from "./icons";
import { ChromeButton, cx, Pill, Tooltip } from "./primitives";
import { RowChevron, TranscriptPair } from "./TranscriptParts";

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
        beside
        icon={<Clock size={16} />}
        title={
          <Tooltip label={summary}>
            <span className="line-clamp-1">{summary}</span>
          </Tooltip>
        }
        detail={
          <span className="block truncate tabular first-letter:uppercase">
            {due} · {whenText(item.due, now)}
          </span>
        }
        actions={
          <>
            <Tooltip label={ready ? undefined : "Not connected"}>
              <span className="inline-flex shrink-0">
                <Pill quiet disabled={!ready} onClick={() => void sendScheduledNow(threadId, item.id)}>
                  Send now
                </Pill>
              </span>
            </Tooltip>
            <ChromeButton
              label="Delete the scheduled message"
              tooltip="Delete"
              onClick={() => removeScheduled(threadId, item.id)}
            >
              <X size={14} />
            </ChromeButton>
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
      <div className={cx(noticeCard, "mb-1.5")}>
        <ScheduledCard threadId={threadId} item={rows[0]!} now={now} ready={ready} />
      </div>
    );
  }
  const next = countdown(rows[0]!.due, now);
  return (
    <div className={cx(noticeCard, "mb-1.5 max-h-[45dvh] overflow-y-auto overscroll-contain")}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group flex w-full min-w-0 items-center gap-3 rounded-block px-3 py-1.5 text-left hover:bg-fill-subtle"
      >
        <span className="min-w-0 flex-1">
          <TranscriptPair icon={<Clock size={16} />} title={`${rows.length} scheduled messages`}>
            {!open && <span className="tabular">Next sends {next}</span>}
          </TranscriptPair>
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
