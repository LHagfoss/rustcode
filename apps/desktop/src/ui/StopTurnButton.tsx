import { controlDisabledReason } from "../state/harness";
import { useStops } from "../state/stopTrace";
import { cancel, useApp } from "../state/store";
import { isRunning } from "../state/thread";
import { Square } from "./icons";
import { Spinner, Tooltip } from "./primitives";

export function StopTurnButton({ threadId }: { threadId?: string }) {
  const running = useApp((s) => !threadId || isRunning(s.threads[threadId]));
  const caps = useApp((s) => (threadId ? s.threads[threadId]?.harness?.capabilities : undefined));
  const stopping = useStops((s) => !!threadId && !!s.pending[threadId]);
  if (!running) return null;
  const blocked = controlDisabledReason("cancel", caps);
  const label = stopping ? "Stopping…" : "Stop turn";
  return (
    <Tooltip label={blocked ?? label}>
      <button
        type="button"
        aria-label={label}
        aria-busy={stopping || undefined}
        disabled={!!blocked || stopping}
        onClick={() => void cancel(threadId)}
        className="rc-m-tap flex size-9 shrink-0 items-center justify-center rounded-full bg-danger text-accent-fg active:opacity-80 disabled:opacity-60"
      >
        {stopping ? <Spinner size={12} /> : <Square size={14} fill="currentColor" />}
      </button>
    </Tooltip>
  );
}
