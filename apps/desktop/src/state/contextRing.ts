import type { SessionUsage } from "../acp/types";

export type ContextTone = "muted" | "warning" | "danger";

export const CONTEXT_WARNING_PERCENT = 75;
export const CONTEXT_DANGER_PERCENT = 90;

export interface ContextRingState {
  fraction: number;
  percent: number;
  tone: ContextTone;
  label: string;
  urgent: boolean;
}

/** `950`, `12K`, `1.2K`, `200K`, `1M`, `1.5M`: a token count short enough for a tooltip. */
export function shortTokens(n: number): string {
  const scaled = (value: number, unit: string) => {
    const fixed = value >= 10 ? Math.round(value).toString() : value.toFixed(1).replace(/\.0$/, "");
    return `${fixed}${unit}`;
  };
  if (n >= 1_000_000) return scaled(n / 1_000_000, "M");
  if (n >= 1_000) return scaled(n / 1_000, "K");
  return Math.round(n).toString();
}

export function contextTone(percent: number): ContextTone {
  if (percent >= CONTEXT_DANGER_PERCENT) return "danger";
  if (percent >= CONTEXT_WARNING_PERCENT) return "warning";
  return "muted";
}

/** The composer's context ring: how full the window is, its tone and what its tooltip says. */
export function contextRingState(usage: SessionUsage | undefined): ContextRingState | undefined {
  if (!usage?.size || usage.size <= 0) return undefined;
  const fraction = Math.min(1, Math.max(0, usage.used / usage.size));
  const percent = Math.round(fraction * 100);
  const tone = contextTone(percent);
  const shown = fraction > 0 && percent === 0 ? "<1%" : `${percent}%`;
  const approx = usage.estimated ? "About " : "";
  return {
    fraction,
    percent,
    tone,
    label: `${approx}${shortTokens(usage.used)} of ${shortTokens(usage.size)} tokens used (${shown})`,
    urgent: tone !== "muted",
  };
}
