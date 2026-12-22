import { leftPercent, type PlanUsage, resetLabel, windowTitle } from "../../acp/rustcode";
import { paceLabel, planPace } from "../../lib/planPace";
import { useClock } from "../../lib/useNow";
import { planIsStale, visiblePlanWindows } from "../../state/planUsage";
import { type AppState, openSettings, planKeyFor, useApp } from "../../state/store";
import { isRemoteThread } from "../../state/threadKeys";
import { Tooltip } from "../primitives";

export function threadQuotaPlan(s: AppState, id: string, now: number) {
  const own = s.planUsage[id];
  if (own?.windows.length && !own.stale && !planIsStale(own, now)) return own;
  if (isRemoteThread(id)) return;
  const key = planKeyFor(s, id);
  const cached = key ? s.planCache[key] : undefined;
  if (cached && !cached.stale && !planIsStale(cached, now)) return cached;
}

export function quotaReading(plan: PlanUsage, now: number) {
  const windows = visiblePlanWindows(plan.source, plan.windows);
  const w = windows.find((item) => item.usedPercent >= 100) ?? windows[0];
  if (!w || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || !w.resetsAt || w.resetsAt <= now) return;
  const minutes = Math.ceil((w.resetsAt - now) / 60000);
  const reset =
    minutes < 60
      ? `${minutes}m`
      : minutes < 1440
        ? `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`
        : `${Math.floor(minutes / 1440)}d ${Math.floor(minutes / 60) % 24}h`;
  const left = `${leftPercent(w)}% left`;
  const pace = planPace(w, now);
  const label = [
    w.label || windowTitle(w),
    left,
    resetLabel(w, now),
    pace && paceLabel(pace, now),
    "Open Usage",
  ]
    .filter(Boolean)
    .join(" · ");
  return { left, reset, label };
}

export function ThreadQuota({ threadId }: { threadId: string }) {
  const now = useClock();
  const plan = useApp((s) => threadQuotaPlan(s, threadId, now));
  const reading = plan && quotaReading(plan, now);
  if (!reading) return null;
  return (
    <Tooltip label={reading.label} side="bottom">
      <button
        type="button"
        aria-label={reading.label}
        onClick={() => openSettings("usage")}
        className="hidden @min-[420px]/thread:inline-flex h-7 items-center rounded-full px-2 text-sub tabular-nums text-fg-muted hover:bg-fill-subtle hover:text-fg"
      >
        {reading.left}
        <span className="hidden @min-[680px]/thread:inline whitespace-pre"> · {reading.reset}</span>
      </button>
    </Tooltip>
  );
}
