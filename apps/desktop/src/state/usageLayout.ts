import { planHarness } from "../acp/rustcode";

export const USAGE_LAYOUT = "rustcode.usage.layout";
export const USAGE_HIDDEN_ACCOUNTS = "rustcode.usage.hiddenAccounts";

export interface UsageItem {
  harness: string;
  label: string;
  hidden: boolean;
}

export function usageAccountKey(plan: { harness?: string; id: string; fingerprint?: string; name: string }) {
  return `${plan.harness ?? planHarness(plan.id)}:${plan.fingerprint || plan.id || plan.name}`;
}

export function normalizeHiddenAccounts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

export function toggleHiddenAccount(hidden: readonly string[], accountKey: string): string[] {
  return hidden.includes(accountKey)
    ? hidden.filter((entry) => entry !== accountKey)
    : [...hidden, accountKey];
}

export function filterVisiblePlans<
  T extends { plan: { harness?: string; id: string; fingerprint?: string; name: string } },
>(plans: readonly T[], hidden: ReadonlySet<string>): T[] {
  return plans.filter((entry) => !hidden.has(usageAccountKey(entry.plan)));
}

export function usageLayout(raw: unknown, harnesses: string[]): UsageItem[] {
  const items = new Map<string, UsageItem>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = item?.harness;
      if (typeof id !== "string" || !id || items.has(id)) continue;
      items.set(id, {
        harness: id,
        label: typeof item.label === "string" ? item.label : "",
        hidden: item.hidden === true,
      });
    }
  }
  for (const harness of harnesses) {
    if (!items.has(harness)) items.set(harness, { harness, label: "", hidden: false });
  }
  return [...items.values()];
}

export function moveUsageItem(items: UsageItem[], id: string, other: string) {
  const next = [...items];
  const a = items.findIndex((item) => item.harness === id);
  const b = items.findIndex((item) => item.harness === other);
  if (a >= 0 && b >= 0) [next[a], next[b]] = [items[b]!, items[a]!];
  return next;
}

export function visibleUsageGroups<T extends { harness: string }>(all: readonly T[], items: UsageItem[]) {
  return items.flatMap(({ harness, label, hidden }) => {
    const group = all.find((g) => g.harness === harness);
    return group && !hidden ? [{ ...group, label: label.trim() || undefined }] : [];
  });
}
