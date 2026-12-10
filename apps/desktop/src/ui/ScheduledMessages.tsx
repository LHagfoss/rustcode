// The messages written now and sent later, in a card over the composer: what the message says, the
// countdown to its time, and the two things it can do before then — send it now, or drop it. A card
// is not a queued row: a queued row waits behind a turn and reads at the end of the transcript, while
// this has a time of its own and never runs until then (state/schedule.ts).

import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useNow } from "../lib/useNow";
import { countdown, type ScheduledMessage, scheduledSummary, whenText } from "../state/schedule";
import { removeScheduled, sendScheduledNow, useApp } from "../state/store";
import { ChevronDown, Clock, X } from "./icons";
import { cx, Pill, Tooltip } from "./primitives";

const EMPTY: ScheduledMessage[] = [];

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
    <div
      role="group"
      aria-label={`Scheduled message: ${summary}`}
      className="flex h-8 items-center gap-1.5 rounded-full bg-surface pr-1.5 pl-3 text-caption"
    >
      <Clock size={12} className="shrink-0 text-fg-muted" />
      <Tooltip label={`${summary}\nSends ${due} · ${whenText(item.due, now)}`}>
        <span className="min-w-0 flex-1 truncate text-fg">{summary}</span>
      </Tooltip>
      <span className="shrink-0 text-fg-muted tabular">{due}</span>
      <Tooltip label={ready ? undefined : "Not connected"}>
        <span className="inline-flex shrink-0">
          <Pill quiet size="sm" disabled={!ready} onClick={() => void sendScheduledNow(threadId, item.id)}>
            Send now
          </Pill>
        </span>
      </Tooltip>
      <Tooltip label="Delete">
        <button
          type="button"
          aria-label="Delete the scheduled message"
          onClick={() => removeScheduled(threadId, item.id)}
          className="flex size-[22px] shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong"
        >
          <X size={13} />
        </button>
      </Tooltip>
    </div>
  );
}

/** Every message this thread is holding for a time, soonest first; nothing at all when there are none. */
export function ScheduledMessages({ threadId }: { threadId: string }) {
  const rows = useApp(useShallow((s) => s.scheduled[threadId] ?? EMPTY));
  const ready = useApp((s) => s.engine.phase === "ready");
  const [open, setOpen] = useState(false);
  // The countdown is the only thing that changes while the card waits: one tick a second.
  const now = useNow(rows.length > 0);
  if (!rows.length) return null;
  if (rows.length === 1) {
    return (
      <div className="mb-1.5">
        <ScheduledCard threadId={threadId} item={rows[0]!} now={now} ready={ready} />
      </div>
    );
  }
  const next = countdown(rows[0]!.due, now);
  return (
    <div className="mb-1.5 flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-8 w-full items-center gap-1.5 rounded-full bg-surface px-3 text-left text-caption text-fg-muted hover:bg-fill-subtle"
      >
        <ChevronDown
          size={12}
          aria-hidden
          className={cx("shrink-0 text-fg-faint transition-transform duration-150", !open && "-rotate-90")}
        />
        <Clock size={12} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate font-medium text-fg">{rows.length} scheduled</span>
        <span className="shrink-0 tabular">{next}</span>
      </button>
      {open &&
        rows.map((item) => (
          <ScheduledCard key={item.id} threadId={threadId} item={item} now={now} ready={ready} />
        ))}
    </div>
  );
}
