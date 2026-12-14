import { STOP_CONFIRM_MS } from "../lib/stopConfirm";
import { Kbd } from "./primitives";

export function StopConfirmHint() {
  return (
    <span
      className="pointer-events-none relative flex h-7 items-center gap-1 overflow-hidden whitespace-nowrap rounded-full bg-danger/10 px-3 text-caption text-danger rc-in"
      role="status"
    >
      <Kbd>Esc</Kbd>
      <span>again to stop</span>
      <span
        aria-hidden="true"
        className="rc-stop-confirm-count absolute inset-x-0 bottom-0 h-0.5 bg-danger/70 motion-reduce:invisible"
        style={{ animationDuration: `${STOP_CONFIRM_MS}ms` }}
      />
    </span>
  );
}
