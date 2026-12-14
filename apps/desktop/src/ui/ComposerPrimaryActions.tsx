import { Check, ListEnd } from "./icons";
import { cx, Spinner, Tooltip } from "./primitives";
import { StopConfirmHint } from "./StopConfirmHint";

const CARD_BOTTOM_PADDING = 8;
const TOOLTIP_GAP = 8;
const tooltipBelowCard = { side: "bottom", sideOffset: CARD_BOTTOM_PADDING + TOOLTIP_GAP } as const;

const round =
  "flex size-8 shrink-0 items-center justify-center rounded-full transition-[background-color,opacity,scale] duration-150";
const sendCircle = cx(
  round,
  "bg-send text-send-fg enabled:hover:scale-105 enabled:hover:bg-send/90 disabled:bg-fill-strong disabled:text-fg-muted",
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
  onSend: () => void;
  onStop: () => void;
}) {
  if (action === "stop") {
    return (
      <>
        {confirmingStop && <StopConfirmHint />}
        <Tooltip
          {...tooltipBelowCard}
          label={stopBlocked ?? (stopping ? "Stopping…" : "Stop turn (Esc twice)")}
        >
          <button
            type="button"
            aria-label={stopping ? "Stopping…" : "Stop turn"}
            aria-busy={stopping || undefined}
            disabled={!!stopBlocked}
            onClick={onStop}
            className={cx(round, "bg-danger/90 text-accent-fg hover:bg-danger disabled:opacity-60")}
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
      <>
        <Tooltip {...tooltipBelowCard} label={stopBlocked ?? "Stop turn"}>
          <button
            type="button"
            aria-label="Stop turn"
            disabled={!!stopBlocked}
            onClick={onStop}
            className={cx(round, "bg-danger/14 text-danger hover:bg-danger/22 disabled:opacity-60")}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
              <rect x="2" y="2" width="8" height="8" rx="1.5" />
            </svg>
          </button>
        </Tooltip>
        <Tooltip {...tooltipBelowCard} label="Queue for when this turn ends (⏎)">
          <button type="button" aria-label="Queue message" onClick={onSend} className={sendCircle}>
            <ListEnd size={16} />
          </button>
        </Tooltip>
      </>
    );
  }
  if (action === "save") {
    return (
      <Tooltip {...tooltipBelowCard} label={`${saveLabel} (⏎)`}>
        <button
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
      <button type="button" aria-label="Send" disabled={sendDisabled} onClick={onSend} className={sendCircle}>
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
