import { leftPercent, type UsageWindow, windowTitle } from "../acp/rustcode";
import type { MergedUsagePlan } from "../state/fleetUsage";

export interface UsageSegment {
  entry: MergedUsagePlan;
  window: UsageWindow;
}

export function usagePools(entries: MergedUsagePlan[]) {
  const pools = new Map<string, UsageSegment[]>();
  for (const entry of entries) {
    if (entry.plan.status !== "ok") continue;
    for (const window of entry.plan.windows) {
      const label = window.label || windowTitle(window);
      const key = JSON.stringify([label, window.minutes]);
      const segments = pools.get(key) ?? [];
      segments.push({ entry, window });
      pools.set(key, segments);
    }
  }
  return Array.from(pools, ([key, segments]) => {
    const first = segments[0]!.window;
    const usedPercent =
      segments.reduce((sum, segment) => sum + segment.window.usedPercent, 0) / segments.length;
    return { key, label: first.label || windowTitle(first), segments, left: leftPercent({ usedPercent }) };
  });
}
