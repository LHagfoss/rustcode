import { emptyExtras } from "../state/compose";
import { type ContextTone, contextRingState } from "../state/contextRing";
import { askConfirm, runPrompt, useApp } from "../state/store";
import { isRunning } from "../state/thread";
import { cx, Tooltip } from "./primitives";

const TONE_CLASS: Record<ContextTone, string> = {
  muted: "text-fg-muted",
  warning: "text-warning",
  danger: "text-danger",
};

const SIZE = 16;
const STROKE = 2;
const RADIUS = (SIZE - STROKE) / 2;

/**
 * How full the thread's context window is, as a small ring beside Send; the tooltip gives the
 * exact tokens. Pressing it offers Compact before a turn fails on a full window. After
 * PandaCode's composer context ring (pandacode, MIT).
 */
export function ComposerContextRing({
  threadId,
  tooltip,
}: {
  threadId: string;
  tooltip: { side: "bottom"; sideOffset: number };
}) {
  const usage = useApp((s) => s.threads[threadId]?.usage);
  const running = useApp((s) => isRunning(s.threads[threadId]));
  const ring = contextRingState(usage);
  if (!ring) return null;
  const canCompact = !running;
  const tip = canCompact
    ? `${ring.label}${ring.urgent ? " · Compact now to make room" : " · Compact"}`
    : ring.label;
  return (
    <Tooltip {...tooltip} label={tip}>
      <button
        type="button"
        aria-label={`Context usage: ${ring.label}`}
        disabled={!canCompact}
        onClick={() =>
          askConfirm({
            title: "Compact this conversation?",
            message: `${ring.label}. Compacting summarizes the conversation so far to free room for the next turns.`,
            action: "Compact",
            run: () => void runPrompt(threadId, "/compact", emptyExtras),
          })
        }
        className={cx(
          "flex size-7 shrink-0 items-center justify-center rounded-full enabled:hover:bg-fill disabled:cursor-default",
          TONE_CLASS[ring.tone],
        )}
      >
        <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} className="-rotate-90" aria-hidden>
          <circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.2}
            strokeWidth={STROKE}
          />
          <circle
            cx={SIZE / 2}
            cy={SIZE / 2}
            r={RADIUS}
            fill="none"
            stroke="currentColor"
            strokeWidth={STROKE}
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray="100"
            strokeDashoffset={100 - Math.max(1, ring.fraction * 100)}
          />
        </svg>
      </button>
    </Tooltip>
  );
}
