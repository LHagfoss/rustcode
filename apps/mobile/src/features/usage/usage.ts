/**
 * The usage a host reports (`get_usage`), as numbers and bars the screen can
 * draw.
 *
 * The contract is explicit about absence: a token count or a cost a harness
 * never reported is left out of the frame rather than sent as zero, and a day
 * without a turn is not a row. So everything here keeps `undefined` as
 * "nobody reported this" and the screen omits it; only a reported number is
 * drawn, and a reported zero is a real zero.
 */
import type { UsageDay, UsageResult, UsageTotals } from '@/remote/protocol';

/**
 * The tokens a group reported: the sum of the four token fields that are
 * present, or `undefined` when it reported none of them. A turn can carry a
 * cost without token counts, so this is not derived from `turns`.
 */
export function reportedTokens(totals: UsageTotals | undefined): number | undefined {
  if (!totals) return undefined;
  const fields = [
    totals.inputTokens,
    totals.outputTokens,
    totals.cachedTokens,
    totals.cacheWriteTokens,
  ].filter((value): value is number => value !== undefined);
  if (fields.length === 0) return undefined;
  return fields.reduce((sum, value) => sum + value, 0);
}

/** A token count in the short form a phone row can hold: `980`, `12.4K`, `1.2M`. */
export function formatTokens(tokens: number | undefined): string | undefined {
  if (tokens === undefined || !Number.isFinite(tokens)) return undefined;
  const steps: readonly { size: number; suffix: string }[] = [
    { size: 1_000_000_000, suffix: 'B' },
    { size: 1_000_000, suffix: 'M' },
    { size: 1_000, suffix: 'K' },
  ];
  for (const { size, suffix } of steps) {
    if (Math.abs(tokens) < size) continue;
    const scaled = tokens / size;
    // One decimal below 100 (`1.2M`, `12.4K`), whole numbers above it (`120K`).
    const shown = Math.abs(scaled) >= 100 ? Math.round(scaled) : Math.round(scaled * 10) / 10;
    return `${shown}${suffix}`;
  }
  return String(Math.round(tokens));
}

/**
 * The USD a harness reported, or `undefined` when none did. RustCode never
 * computes a price, so there is no `$0.00` stand-in.
 */
export function formatCost(costUsd: number | undefined): string | undefined {
  if (costUsd === undefined || !Number.isFinite(costUsd)) return undefined;
  if (costUsd === 0) return '$0';
  if (costUsd < 0.01) return '<$0.01';
  return `$${costUsd.toFixed(2)}`;
}

/** One column of the day chart: a day in the window, and what it reported. */
export interface UsageDaySlot {
  /** `YYYY-MM-DD`. */
  day: string;
  /** Tokens reported that day; `undefined` when the day has no turn or no counts. */
  tokens?: number;
  turns: number;
}

/**
 * Every day of the reported window, oldest first, so the chart has one column
 * per day and a missing day stays a gap instead of a zero. A window the host
 * did not date falls back to the days it did list.
 */
export function usageDays(usage: UsageResult): UsageDaySlot[] {
  const byDay = new Map<string, UsageDay>(usage.byDay.map((entry) => [entry.day, entry]));
  const window = dayRange(usage.since, usage.until);
  if (window.length === 0) {
    return [...usage.byDay]
      .sort((left, right) => left.day.localeCompare(right.day))
      .map(slotOf);
  }
  return window.map((day) => slotOf(byDay.get(day) ?? { day, usage: { turns: 0 } }));
}

function slotOf(entry: UsageDay): UsageDaySlot {
  const tokens = reportedTokens(entry.usage);
  return {
    day: entry.day,
    ...(tokens === undefined ? {} : { tokens }),
    turns: entry.usage.turns,
  };
}

/** The `YYYY-MM-DD` days from `since` to `until`, inclusive; empty when unparseable. */
function dayRange(since: string, until: string): string[] {
  const start = Date.parse(`${since}T00:00:00Z`);
  const end = Date.parse(`${until}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return [];
  const days: string[] = [];
  // The contract bounds the window to 30 days; the cap keeps a bad frame small.
  for (let at = start; at <= end && days.length < 400; at += 86_400_000) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

/** The largest token count the chart must scale to; 0 when nothing was reported. */
export function peakTokens(slots: readonly UsageDaySlot[]): number {
  return slots.reduce((peak, slot) => Math.max(peak, slot.tokens ?? 0), 0);
}

/** One proportional bar: a harness or a model, with its share of the largest. */
export interface UsageBar {
  key: string;
  label: string;
  /** The harness of a model row, or the model's absence, under the label. */
  detail?: string;
  tokens?: number;
  costUsd?: number;
  turns: number;
  /** `tokens` over the largest group; `undefined` when nothing reported tokens. */
  share?: number;
  text?: string;
  cost?: string;
}

/** A group as the frame lists it: largest token total first. */
export interface UsageGroup {
  key: string;
  label: string;
  detail?: string;
  usage: UsageTotals;
}

/** The bars of a grouped list, with each one's share of the largest group. */
export function usageBars(groups: readonly UsageGroup[]): UsageBar[] {
  const peak = groups.reduce((max, group) => Math.max(max, reportedTokens(group.usage) ?? 0), 0);
  return groups.map((group) => {
    const tokens = reportedTokens(group.usage);
    return {
      key: group.key,
      label: group.label,
      ...(group.detail ? { detail: group.detail } : {}),
      ...(tokens === undefined ? {} : { tokens }),
      ...(group.usage.costUsd === undefined ? {} : { costUsd: group.usage.costUsd }),
      turns: group.usage.turns,
      ...(tokens === undefined || peak <= 0 ? {} : { share: tokens / peak }),
      ...(formatTokens(tokens) === undefined ? {} : { text: formatTokens(tokens) }),
      ...(formatCost(group.usage.costUsd) === undefined
        ? {}
        : { cost: formatCost(group.usage.costUsd) }),
    };
  });
}

/** The harness groups of a usage answer, as bars. */
export function harnessBars(usage: UsageResult): UsageBar[] {
  return usageBars(
    usage.byHarness.map((entry) => ({
      key: entry.harness,
      label: harnessName(entry.harness),
      usage: entry.usage,
    })),
  );
}

/** The model groups of a usage answer, as bars, with their harness under them. */
export function modelBars(usage: UsageResult): UsageBar[] {
  return usageBars(
    usage.byModel.map((entry) => ({
      key: `${entry.harness}/${entry.model}`,
      label: entry.model.trim() === '' ? 'No model reported' : entry.model,
      detail: harnessName(entry.harness),
      usage: entry.usage,
    })),
  );
}

/**
 * A harness id as the app writes it: the id itself, capitalised where it has
 * one word, and `Claude Code` for the dashed one. Unknown ids pass through.
 */
export function harnessName(harness: string): string {
  if (harness === '') return 'Unknown harness';
  const words = harness.split(/[-_]/).filter(Boolean);
  return words
    .map((word) =>
      word === word.toLowerCase() ? word.charAt(0).toUpperCase() + word.slice(1) : word,
    )
    .join(' ');
}
