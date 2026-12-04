import { STOP_CONFIRM_MS } from "../lib/stopConfirm";
import { Kbd } from "./primitives";

export function StopConfirmHint() {
  return (
    <span
      className="pointer-events-none flex flex-col gap-0.5 whitespace-nowrap text-caption text-fg-muted"
      role="status"
    >
      <span className="flex items-center gap-1">
        <Kbd>Esc</Kbd> again to stop
      </span>
      <span
        aria-hidden="true"
        className="rc-stop-confirm-count h-px rounded-full bg-danger motion-reduce:invisible"
        style={{ animationDuration: `${STOP_CONFIRM_MS}ms` }}
      />
    </span>
  );
}
