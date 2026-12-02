import { STOP_CONFIRM_MS } from "../lib/stopConfirm";
import { Square } from "./icons";
import { Kbd } from "./primitives";

/**
 * The card's own word on an armed stop (lib/stopConfirm.ts): one Escape has armed it, and the
 * line under the words counts the window down. It takes no press, so the field keeps its caret.
 */
export function StopConfirmHint() {
  return (
    <div className="rc-stop-confirm" role="status">
      <span className="rc-stop-confirm-pill">
        <span className="flex items-center gap-1.5 font-medium text-callout">
          <Square size={10} fill="currentColor" strokeWidth={0} />
          Press <Kbd>esc</Kbd> again to stop
        </span>
        <span className="h-1 overflow-hidden rounded-full bg-danger/20">
          <span
            className="rc-stop-confirm-count block h-full w-full rounded-full bg-danger"
            style={{ animationDuration: `${STOP_CONFIRM_MS}ms` }}
          />
        </span>
      </span>
    </div>
  );
}
