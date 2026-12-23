import { useLayoutEffect, useRef } from "react";
import { animateActionFeedback } from "../lib/chatMotion";
import { Check, ListEnd } from "./icons";
import { cx, Spinner, Tooltip } from "./primitives";
import { StopConfirmHint } from "./StopConfirmHint";

const CARD_BOTTOM_PADDING = 8;
const TOOLTIP_GAP = 8;
const tooltipBelowCard = { side: "bottom", sideOffset: CARD_BOTTOM_PADDING + TOOLTIP_GAP } as const;

const round = "flex size-8 shrink-0 items-center justify-center rounded-full";
const sendCircle = cx(
  round,
  "bg-send text-send-fg enabled:hover:bg-send/90 disabled:bg-fill disabled:text-fg-faint",
);

export type PrimaryAction = "save" | "stop" | "queue" | "send";

/** The one button at the end of the composer's row: what is written goes first, so Stop gives way to Queue. */
export function primaryAction({
  editingQueued,
  running,
  stopping,
  canSend,
}: {
  editingQueued: boolean;
  running: boolean;
  stopping: boolean;
  canSend: boolean;
}): PrimaryAction {
  if (editingQueued) return "save";
  if (!running) return "send";
  return canSend && !stopping ? "queue" : "stop";
}

/** Laid out after T3 Code's ComposerPrimaryActions (pingdotgg/t3code, MIT). */
export function ComposerPrimaryActions({
  action,
  sendLabel,
  sendDisabled,
  saveLabel,
  saveDisabled,
  savesAsNew,
  stopping,
  stopBlocked,
  confirmingStop,
  feedbackNonce = 0,
  onSend,
  onStop,
}: {
  action: PrimaryAction;
  sendLabel: string;
  sendDisabled: boolean;
  saveLabel: string;
  saveDisabled: boolean;
  savesAsNew: boolean;
  stopping: boolean;
  stopBlocked: string | null | undefined;
  confirmingStop: boolean;
  feedbackNonce?: number;
  onSend: () => void;
  onStop: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const prevState = useRef({ action, stopping, feedbackNonce });

  useLayoutEffect(() => {
    const prev = prevState.current;
    const changed =
      prev.action !== action || (!prev.stopping && stopping) || prev.feedbackNonce !== feedbackNonce;
    prevState.current = { action, stopping, feedbackNonce };
    if (changed) animateActionFeedback(buttonRef.current);
  }, [action, stopping, feedbackNonce]);

  if (action === "stop") {
    return (
      <>
        {confirmingStop && <StopConfirmHint />}
        <Tooltip
          {...tooltipBelowCard}
          label={stopBlocked ?? (stopping ? "Stopping…" : "Stop turn (Esc twice)")}
        >
          <button
            ref={buttonRef}
            type="button"
            aria-label={stopping ? "Stopping…" : "Stop turn"}
            aria-busy={stopping || undefined}
            disabled={!!stopBlocked}
            onClick={onStop}
            className={cx(round, "bg-danger text-accent-fg enabled:hover:bg-danger/90 disabled:opacity-60")}
          >
            {stopping ? (
              <Spinner size={12} />
            ) : (
              <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                <rect x="2" y="2" width="8" height="8" rx="1.5" />
              </svg>
            )}
          </button>
        </Tooltip>
      </>
    );
  }
  if (action === "queue") {
    return (
      <Tooltip {...tooltipBelowCard} label="Queue for when this turn ends (⏎)">
        <button
          ref={buttonRef}
          type="button"
          aria-label="Queue message"
          onClick={onSend}
          className={sendCircle}
        >
          <ListEnd size={16} />
        </button>
      </Tooltip>
    );
  }
  if (action === "save") {
    return (
      <Tooltip {...tooltipBelowCard} label={`${saveLabel} (⏎)`}>
        <button
          ref={buttonRef}
          type="button"
          aria-label={saveLabel}
          disabled={saveDisabled}
          onClick={onSend}
          className={sendCircle}
        >
          {savesAsNew ? <ListEnd size={16} /> : <Check size={16} />}
        </button>
      </Tooltip>
    );
  }
  return (
    <Tooltip {...tooltipBelowCard} label={sendLabel}>
      <button
        ref={buttonRef}
        type="button"
        aria-label="Send"
        disabled={sendDisabled}
        onClick={onSend}
        className={sendCircle}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path
            d="M7 11.5V2.5M7 2.5L3 6.5M7 2.5L11 6.5"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
    </Tooltip>
  );
}
