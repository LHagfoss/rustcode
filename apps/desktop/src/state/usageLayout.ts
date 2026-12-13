export const USAGE_LAYOUT = "rustcode.usage.layout";

export interface UsageItem {
  harness: string;
  label: string;
  hidden: boolean;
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
