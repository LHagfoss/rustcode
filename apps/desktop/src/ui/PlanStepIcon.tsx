import type { PlanEntry } from "../acp/types";
import { Check, CircleAlert } from "./icons";
import { cx } from "./primitives";

/**
 * A plan step's state as one mark, the same in the chat's plan card and Thread info's to-dos: a
 * filled check when done, a ring with a dot while on it (it pulses while the turn runs), a warning
 * ring when blocked and an empty ring still to do.
 */
export function PlanStepIcon({ status, live }: { status: PlanEntry["status"]; live?: boolean }) {
  return (
    <span
      aria-hidden
      className={cx(
        "flex size-4 shrink-0 items-center justify-center rounded-full border",
        status === "completed" && "border-accent bg-accent text-accent-fg",
        status === "in_progress" && "border-accent",
        status === "blocked" && "border-warning text-warning",
        status === "pending" && "border-border-strong",
      )}
    >
      {status === "completed" && <Check size={10} strokeWidth={3} />}
      {status === "in_progress" && (
        <span className={cx("size-1.5 rounded-full bg-accent", live && "animate-pulse")} />
      )}
      {status === "blocked" && <CircleAlert size={10} />}
    </span>
  );
}
