import type { HarnessSnapshot } from "../acp/types";
import { optimisticWrites } from "./optimisticWrites";

export const {
  useWrites: useHarnessToggles,
  keyOf: harnessToggleKey,
  save: saveHarnessToggle,
} = optimisticWrites<boolean>();

export function mergeHarnessEnabled(
  current: HarnessSnapshot,
  saved: HarnessSnapshot,
  id: string,
): HarnessSnapshot {
  const confirmed = saved.harnesses.find((harness) => harness.id === id);
  if (!confirmed) return current;
  return {
    ...current,
    harnesses: current.harnesses.map((harness) =>
      harness.id === id ? { ...harness, enabled: confirmed.enabled } : harness,
    ),
  };
}
