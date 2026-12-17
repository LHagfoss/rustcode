import type { PlanEntry } from "../acp/types";
import { Check, CircleAlert } from "./icons";
import { cx } from "./primitives";

/**
 * A plan step's state as one mark, as Thread info's to-dos draw it: a
 * tinted check when done, a ring with a dot while on it (it pulses while the turn runs), a warning
 * ring when blocked and an empty ring still to do.
 */
export function PlanStepIcon({ status, live }: { status: PlanEntry["status"]; live?: boolean }) {
  const done = status === "completed";
  return (
    <span
      aria-hidden
      className={cx(
        "relative flex size-4 shrink-0 items-center justify-center rounded-full border transition-[background-color,border-color] duration-150",
        done && "border-success bg-success/15 text-success",
        status === "in_progress" && "border-accent",
        status === "blocked" && "border-warning text-warning",
        status === "pending" && "border-border-strong",
      )}
    >
      <Check
        size={10}
        strokeWidth={3}
        className={cx("absolute transition-[scale] duration-200 ease-spring", !done && "scale-0")}
      />
      {status === "in_progress" && (
        <span className={cx("size-1.5 rounded-full bg-accent", live && "animate-pulse")} />
      )}
      {status === "blocked" && <CircleAlert size={10} />}
    </span>
  );
}
