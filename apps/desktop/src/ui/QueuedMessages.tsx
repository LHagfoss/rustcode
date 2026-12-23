import { messageBubble } from "./TranscriptParts";
// What waits at the end of a thread: the messages queued for it, drawn as the bubbles of the
// messages already sent but on a dashed edge, and one quiet line for a turn the app will wake it
// with. The dashed edge says it is waiting at rest; its state and what can be done with it appear
// on hover or keyboard focus, as a sent message's do. A queue a stopped or failed turn left reads
// Held at rest, with Resume under it. The composer edits a queued message in place (its pencil, or
// ↑), so a row never opens a field of its own.

import { memo, useLayoutEffect, useRef } from "react";
import { animateActionFeedback, animateArrival, chatArrivals } from "../lib/chatMotion";
import { type Attachment, splicePastes } from "../state/compose";
import {
  isOwnQueued,
  QUEUE_REASON,
  type SteeringCapabilities,
  sendDecision,
  type TurnState,
} from "../state/queue";
import {
  cancelQueuedEdit,
  moveQueued,
  removeQueued,
  resumeQueue,
  sendQueuedNow,
  startQueuedEdit,
  useApp,
} from "../state/store";
import { type QueuedPrompt, stripMarks } from "../state/thread";
import { ArrowUp, ChevronDown, ChevronUp, Clock, FileText, Pencil, RotateCw, X } from "./icons";
import { openLightbox } from "./Lightbox";
import { Markdown } from "./Markdown";
import { cx, Pill, Tooltip } from "./primitives";

export { QueuedAnnouncer } from "./QueuedAnnouncer";

/** One shape for every icon button in the status row: quiet, and the row's own 22px. */
function RowAction({
  label,
  tip,
  onClick,
  disabled,
  children,
}: {
  label: string;
  tip?: string;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip label={tip ?? label}>
      <button
        type="button"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className="flex size-[22px] rc-icon-button"
      >
        {children}
      </button>
    </Tooltip>
  );
}

/** The pictures and files that go with a queued message, above its text. A long paste is in the text. */
const QueuedAttachments = memo(function QueuedAttachments({ list }: { list: Attachment[] }) {
  const pictures = list.flatMap((a) =>
    a.kind === "image" ? [{ src: `data:${a.mimeType};base64,${a.data}`, alt: a.name }] : [],
  );
  return (
    <div className="mb-1.5 flex max-w-[70%] flex-wrap justify-end gap-1.5">
      {list.map((a) =>
        a.kind === "image" ? (
          <button
            key={a.id}
            type="button"
            aria-label={`Open ${a.name}`}
            onClick={(e) =>
              openLightbox(
                pictures,
                pictures.findIndex((p) => p.alt === a.name),
                e.currentTarget,
              )
            }
            className="rounded-lg"
          >
            <img
              src={`data:${a.mimeType};base64,${a.data}`}
              alt={a.name}
              title={a.name}
              className="max-h-[120px] max-w-[180px] rounded-lg object-cover opacity-80"
            />
          </button>
        ) : a.kind === "file" ? (
          <Tooltip key={a.id} label={a.path ?? `${a.name} (sent inline)`}>
            <span className="flex h-[26px] items-center gap-1.5 rounded-full bg-fill-subtle px-2 text-callout text-fg-muted">
              <FileText size={12} />
              <span className="max-w-[200px] truncate">{a.name}</span>
            </span>
          </Tooltip>
        ) : null,
      )}
    </div>
  );
});

/**
 * The bubble itself: a sent message's card, told apart by its dashed edge — the text waits here, it
 * was not said. While the composer has it open, the edge takes the accent. Shared with the row a
 * steer just took, so it leaves looking exactly as it looked while it waited.
 */
const QueuedBubble = memo(function QueuedBubble({
  item,
  editing,
}: {
  item: QueuedPrompt;
  editing?: boolean;
}) {
  const attachments = item.extras?.attachments ?? [];
  const command = item.extras?.command;
  const links = item.extras?.links ?? [];
  // A paste is in the text where it was pasted, as in the message once it is sent; the command and
  // links keep their chips at the top.
  const body = splicePastes(stripMarks(item.text), attachments);
  return (
    <>
      {attachments.length > 0 && <QueuedAttachments list={attachments} />}
      <div
        className={cx(
          messageBubble,
          "max-w-[80%] border border-border-strong border-dashed bg-message/40 text-fg",
          editing && "border-accent/50",
        )}
      >
        {(command || links.length > 0) && (
          <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
            {command && (
              <span className="flex h-[22px] items-center rounded-xs bg-accent/12 px-1.5 font-semibold text-accent text-callout">
                {command.name}
              </span>
            )}
            {links.map((url) => (
              <span
                key={url}
                className="flex h-[22px] max-w-[280px] items-center truncate rounded-xs bg-accent/12 px-1.5 text-accent text-callout"
              >
                {url}
              </span>
            ))}
          </div>
        )}
        {body ? (
          <Markdown
            text={body}
            links="plain"
            className="text-fg [&_li]:whitespace-pre-wrap [&_p]:whitespace-pre-wrap"
          />
        ) : (
          <p className="text-callout text-fg-muted">Attachments only</p>
        )}
      </div>
    </>
  );
});

/**
 * A queued row the turn just read as a steer: it leaves the stack by gliding up toward the
 * transcript it was read in, and fades there (`index.css` `rc-steer-away`). `state/thread.ts`
 * `departing` holds it for the length of that glide, so the rows under it do not jump while the
 * reader watches it go. It takes no pointer and answers no key: it is on its way out.
 */
export const LeavingQueuedRow = memo(function LeavingQueuedRow({ item }: { item: QueuedPrompt }) {
  return (
    <div aria-hidden className="rc-steer-away flex flex-col items-end pointer-events-none select-none">
      <QueuedBubble item={item} />
    </div>
  );
});

/**
 * One queued message, at the end of the thread: right-aligned like a sent one, with a dashed edge
 * instead of a fill so it reads as waiting. Under it its state, and on hover or focus what can be
 * done with it: send it into the running turn, edit it in the composer, move it, remove it.
 */
export const QueuedMessageRow = memo(function QueuedMessageRow({
  threadId,
  item,
  index,
  count,
  held,
  steering,
  turn,
  from,
}: {
  threadId: string;
  item: QueuedPrompt;
  index: number;
  count: number;
  held: boolean;
  /** The harness's steering record and the turn's state: the send rule's other half. */
  steering: SteeringCapabilities;
  turn: TurnState;
  /** The thread that sent it, for a message delivered for another thread. */
  from?: string;
}) {
  // Only this one row listens for "this is the message the composer has open".
  const editing = useApp((s) => s.queuedEdits[threadId]?.queuedId === item.id);
  const checking = !!item.dispatchPending;
  const steeringRow = !!item.steering;
  const rowRef = useRef<HTMLDivElement>(null);
  const prevSteering = useRef(steeringRow);

  useLayoutEffect(() => {
    if (!held && !checking && chatArrivals.claim(`queued:${item.id}`)) {
      animateArrival(rowRef.current, 6);
    }
  }, [held, checking, item.id]);

  useLayoutEffect(() => {
    if (!prevSteering.current && steeringRow) {
      animateActionFeedback(rowRef.current);
    }
    prevSteering.current = steeringRow;
  }, [steeringRow]);
  const own = isOwnQueued(item) && !checking && !steeringRow;
  const state = checking ? "Delivery unconfirmed" : steeringRow ? "Steering…" : held ? "Held" : "Queued";
  const label = checking
    ? `Message ${index + 1} of ${count}, delivery unconfirmed`
    : steeringRow
      ? `Message ${index + 1} of ${count}, steering`
      : `${state} message ${index + 1} of ${count}, not sent`;
  // The same rule ⌘⏎ and `sendQueuedNow` follow: the arrow is active whenever it says steer — for
  // pictures too, on a harness that takes them mid-turn — and otherwise says exactly why it waits.
  const send = sendDecision(item.extras, steering, turn);
  const why = send.action === "queue" ? QUEUE_REASON[send.reason] : "Stops this turn and sends this one";
  return (
    <div ref={rowRef} className="group flex flex-col items-end" role="group" aria-label={label}>
      {/* A message another thread sent is that thread's, not the user's: it says whose it is, and
          it cannot be edited here. */}
      {from && <p className="mb-1 text-caption text-fg-faint">From “{from}”</p>}
      <QueuedBubble item={item} editing={editing} />
      {/* Its state, and what can be done with it, in one reveal: hidden at rest (the dashed edge says
          it waits) and in together on hover of the row or keyboard focus inside it. A held queue says
          Held at rest, since that is why nothing runs; one being edited says so at rest too. A wake is
          never a row (it is one quiet line), and a message another thread sent is not the user's to
          edit. */}
      <div className="mt-1 flex h-[22px] items-center gap-1.5 text-caption text-fg-muted">
        <span
          className={cx(
            "flex items-center gap-1",
            !held && !editing && !checking && !steeringRow && "rc-meta-reveal",
          )}
        >
          <Clock size={12} className="text-fg-faint" />
          {state}
        </span>
        {editing ? (
          <span className="flex items-center gap-1 text-accent">
            <Pencil size={12} />
            Editing in the composer
            <button
              type="button"
              aria-label="Cancel editing the queued message"
              onClick={() => cancelQueuedEdit(threadId)}
              className="ml-0.5 rounded-full px-2 text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong"
            >
              Cancel
            </button>
          </span>
        ) : steeringRow ? null : (
          <span className={cx("flex items-center gap-0.5", !held && !checking && "rc-meta-reveal")}>
            {!held &&
              !checking &&
              (send.action === "steer" || send.action === "interruptRestart" ? (
                <RowAction
                  label="Send now"
                  tip={
                    send.action === "steer"
                      ? "Send now: the turn reads it after its current step"
                      : "Send now: stops this turn and sends this one"
                  }
                  onClick={() => void sendQueuedNow(threadId, item.id)}
                >
                  <ArrowUp size={13} />
                </RowAction>
              ) : (
                <Tooltip label={why}>
                  <span
                    role="img"
                    aria-label={why}
                    className="flex size-[22px] items-center justify-center text-fg-faint"
                  >
                    <ArrowUp size={13} />
                  </span>
                </Tooltip>
              ))}
            {own && (
              <RowAction
                label="Edit in the composer"
                tip="Edit in the composer (⏎ saves, esc cancels)"
                onClick={() => startQueuedEdit(threadId, item.id)}
              >
                <Pencil size={12} />
              </RowAction>
            )}
            {!checking && count > 1 && index > 0 && (
              <RowAction label="Move up" onClick={() => moveQueued(threadId, item.id, -1)}>
                <ChevronUp size={13} />
              </RowAction>
            )}
            {!checking && count > 1 && index < count - 1 && (
              <RowAction label="Move down" onClick={() => moveQueued(threadId, item.id, 1)}>
                <ChevronDown size={13} />
              </RowAction>
            )}
            <RowAction
              label="Remove queued message"
              tip={
                checking
                  ? "Remove the local copy"
                  : item.link
                    ? "Remove: the thread that sent it is told the message was withdrawn"
                    : "Remove"
              }
              onClick={() => removeQueued(threadId, item.id)}
            >
              <X size={13} />
            </RowAction>
          </span>
        )}
      </div>
    </div>
  );
});

/** Resume starts what a stopped or failed turn left waiting; nothing runs until it is pressed. */
export const ResumeQueueRow = memo(function ResumeQueueRow({
  threadId,
  count,
}: {
  threadId: string;
  count: number;
}) {
  const checking = useApp((s) => !!s.threads[threadId]?.queue[0]?.dispatchPending);
  return (
    <div className="flex items-center justify-end gap-2">
      <span className="text-caption text-fg-muted">
        {checking ? (
          "Resume checks delivery"
        ) : (
          <>
            {count === 1 ? "1 held message" : count ? `${count} held messages` : "A wake-up held"} · not sent
          </>
        )}
      </span>
      <Pill onClick={() => void resumeQueue(threadId)}>
        <RotateCw size={12} />
        Resume
      </Pill>
    </div>
  );
});

/**
 * Says what changed in the queue, for a reader who cannot see the rows appear: polite, and only
 * after the first look (a queue that was already there when the thread opened is not news).
 */
