import { useEffect } from "react";
import { visiblePlanWindows } from "../../state/planUsage";
import { formatCost } from "../../state/pricing";
import { onlyCachedPlan, planKeyFor, refreshPlanUsage, shownPlan, useApp } from "../../state/store";
import { formatDuration, formatTokens } from "../../state/thread";
import { isRemoteThread } from "../../state/threadKeys";
import { cx } from "../primitives";
import { costTotal } from "../threadTotals";
import type { ThreadInfo } from "./useThreadInfo";

export const fmt = { cost: formatCost, tokens: formatTokens, duration: formatDuration };

/** The thread's plan usage as Activity shows it: its own report, else the account's cached one. */
export function usePlan(threadId: string) {
  const own = useApp((s) => s.planUsage[threadId]);
  const cached = useApp((s) => {
    if (isRemoteThread(threadId)) return undefined;
    const key = planKeyFor(s, threadId);
    return key ? s.planCache[key] : onlyCachedPlan(s.planCache);
  });
  useEffect(() => {
    void refreshPlanUsage(threadId);
  }, [threadId]);
  const plan = shownPlan(own, cached).plan;
  return plan && { ...plan, windows: visiblePlanWindows(plan.source, plan.windows) };
}

export function costOf(info: ThreadInfo) {
  return costTotal(info.totals, info.billing, formatCost);
}

export function contextOf(info: ThreadInfo) {
  const usage = info.usage;
  if (!usage?.size) return undefined;
  const fraction = Math.min(1, usage.used / usage.size);
  const compactAt = usage.context?.compactAt;
  return { used: usage.used, size: usage.size, fraction, estimated: usage.estimated, compactAt };
}

export const percent = (fraction: number) =>
  fraction > 0 && fraction < 0.01 ? "<1%" : `${Math.round(fraction * 100)}%`;

function tintFor(fraction: number) {
  return fraction < 0.8 ? "var(--rc-accent)" : fraction < 0.95 ? "var(--rc-warning)" : "var(--rc-danger)";
}

function toneBackground(tone: "default" | "muted" | "warn" | "danger", fraction: number) {
  if (tone === "danger") return "var(--rc-danger)";
  if (tone === "warn") return "var(--rc-warning)";
  if (tone === "muted") return "var(--rc-text-muted)";
  return tintFor(fraction);
}

/** A thin horizontal meter on the panel's fill, with an optional threshold or pace tick. */
export function Meter({
  fraction,
  remaining,
  thin,
  tick,
  tone = "default",
  className,
}: {
  fraction: number;
  remaining?: boolean;
  thin?: boolean;
  tick?: number;
  tone?: "default" | "muted" | "warn" | "danger";
  className?: string;
}) {
  const clamped = Math.max(0, Math.min(1, fraction));
  const width = remaining ? clamped * 100 : clamped > 0 ? Math.max(2, clamped * 100) : 0;
  return (
    <div
      style={thin ? { height: 3 } : undefined}
      className={cx("relative rounded-full bg-fill", !thin && "h-1.5 overflow-hidden", className)}
    >
      {width > 0 && (
        <div
          className="h-full rounded-full"
          style={{
            width: `${width}%`,
            background: toneBackground(tone, remaining ? 1 - clamped : clamped),
          }}
        />
      )}
      {tick !== undefined && tick > 0 && tick < 1 && (
        <span
          aria-hidden
          className="pointer-events-none absolute h-2 w-px -translate-x-1/2 rounded-full bg-fg opacity-70"
          style={{ top: -2.5, left: `clamp(2px, ${tick * 100}%, calc(100% - 2px))` }}
        />
      )}
    </div>
  );
}

/** A ring meter: the used share drawn as an arc around a muted track. */
export function Ring({
  fraction,
  diameter = 92,
  stroke = 8,
}: {
  fraction: number;
  diameter?: number;
  stroke?: number;
}) {
  const r = (diameter - stroke) / 2;
  const c = 2 * Math.PI * r;
  return (
    <svg
      width={diameter}
      height={diameter}
      viewBox={`0 0 ${diameter} ${diameter}`}
      className="shrink-0 -rotate-90"
      aria-hidden
    >
      <circle
        cx={diameter / 2}
        cy={diameter / 2}
        r={r}
        fill="none"
        stroke="var(--rc-fill)"
        strokeWidth={stroke}
      />
      <circle
        cx={diameter / 2}
        cy={diameter / 2}
        r={r}
        fill="none"
        stroke={tintFor(fraction)}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={`${Math.max(0.01, fraction) * c} ${c}`}
      />
    </svg>
  );
}

/** A quiet link-like button for a section's way onward. */
export function TextAction({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-6 items-center rounded-full px-2 text-caption text-fg-muted hover:bg-fill hover:text-fg"
    >
      {label}
    </button>
  );
}
