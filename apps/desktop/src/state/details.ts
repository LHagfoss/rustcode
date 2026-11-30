/** What a thread's Details panel shows of its context window, worked out from the thread. */
import type { SessionUsage } from "../acp/types";

/** How full the context window is, 0-100; nothing when the harness reports no size. */
export function contextPercent(usage: SessionUsage | undefined): number | undefined {
  if (!usage?.size) return undefined;
  return Math.min(100, Math.round((usage.used / usage.size) * 100));
}
