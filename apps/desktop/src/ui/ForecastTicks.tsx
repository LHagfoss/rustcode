import type { PlanPace } from "../lib/planPace";

export function ForecastTicks({ pace, left }: { pace: PlanPace; left: number }) {
  const tick = "absolute inset-y-0 w-0.5 -translate-x-1/2 bg-fg";
  return (
    <>
      <span aria-hidden className={tick} style={{ left: `${left}%` }} />
      {pace.kind === "atReset" && (
        <span
          aria-hidden
          className={tick}
          style={{ left: `max(3px, ${Math.min(left, 100 - pace.percent)}%)` }}
        />
      )}
    </>
  );
}
