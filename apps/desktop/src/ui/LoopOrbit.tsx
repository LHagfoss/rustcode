/**
 * Live Orbit hero banner, priority badges/menus, and group dividers for the Loops page.
 */

import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";
import { LOOP_PRIORITIES, type Loop, type LoopPriority, type LoopRun, nextRunText } from "../state/loops";
import { isFailedRun } from "./JobRuns";
import { cardSurface, cx, MenuContent, menuItem } from "./primitives";

export type OrbitTick = "done" | "needs-you" | "failed" | null;

export interface OrbitRingData {
  key: string;
  ticks: OrbitTick[];
}

const ORBIT_SIZE = 188;
const ORBIT_TICKS = 40;
const PRIORITY_META: Record<LoopPriority, { label: string; text: string; ring: string }> = {
  1: { label: "P1", text: "text-danger", ring: "border-danger" },
  2: { label: "P2", text: "text-warning", ring: "border-warning" },
  3: { label: "P3", text: "text-accent", ring: "border-accent" },
  4: { label: "P4", text: "text-fg-muted", ring: "border-fg-faint" },
};

/** Classify a run into one Orbit tick color. */
export function runToOrbitTick(run: LoopRun): OrbitTick {
  if (run.state === "running" || run.state === "claimed") return null;
  if (isFailedRun(run)) return "failed";
  if (run.state === "cancelled") return null;
  if (run.outcome === "attention" || run.outcome === "blocked") return "needs-you";
  return "done";
}

/** Rough runs/day estimate for a loop schedule. */
export function scheduleRunsPerDay(loop: Loop): number {
  if (loop.paused) return 0;
  const s = loop.schedule;
  if (s.kind === "daily") return 1;
  if (s.kind === "monthly") return 1 / 30;
  if (s.kind !== "cron") return 0;
  return [
    ...new Set([s.expression, ...(s.additional ?? []).filter((t) => !t.paused).map((t) => t.expression)]),
  ].reduce((total, expression) => total + cronRunsPerDay(expression), 0);
}

function cronRunsPerDay(expression: string): number {
  const [min, hour, dom, , dow] = expression.trim().split(/\s+/);
  let perHour = 1;
  if (min?.startsWith("*/")) {
    const step = Number(min.slice(2));
    if (step > 0) perHour = 60 / step;
  } else if (min === "*") {
    perHour = 60;
  }
  let hoursPerDay = 1;
  if (hour === "*") hoursPerDay = 24;
  else if (hour?.startsWith("*/")) {
    const step = Number(hour.slice(2));
    if (step > 0) hoursPerDay = 24 / step;
  } else if (hour?.includes(",")) {
    hoursPerDay = hour.split(",").length;
  }
  let dayFactor = 1;
  if (dow === "1-5" || dow === "MON-FRI") dayFactor = 5 / 7;
  else if (dow && dow !== "*") dayFactor = dow.split(",").length / 7;
  else if (dom && dom !== "*") dayFactor = 1 / 30;
  return perHour * hoursPerDay * dayFactor;
}

export function PriorityDot({ priority }: { priority: LoopPriority }) {
  return (
    <span
      aria-hidden
      className={cx("inline-block size-2 shrink-0 rounded-full border-[1.5px]", PRIORITY_META[priority].ring)}
    />
  );
}

export function LoopPriorityMenu({
  priority,
  name,
  onChange,
}: {
  priority: LoopPriority;
  name: string;
  onChange: (priority: LoopPriority) => void;
}) {
  const meta = PRIORITY_META[priority];
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={`Priority ${meta.label} for ${name}`}
          onClick={(e) => e.stopPropagation()}
          className={cx(
            "relative inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 font-mono text-[10.5px] font-medium hover:bg-fill",
            meta.text,
          )}
        >
          <PriorityDot priority={priority} />
          {meta.label}
        </button>
      </DropdownMenu.Trigger>
      <MenuContent align="start">
        {LOOP_PRIORITIES.map((level) => (
          <DropdownMenu.Item key={level} className={menuItem} onSelect={() => onChange(level)}>
            <PriorityDot priority={level} />
            <span className="font-mono font-medium">P{level}</span>
            <span className="text-caption text-fg-faint">
              {level === 1 ? "Essential" : level === 2 ? "High" : level === 3 ? "Normal" : "Niche"}
            </span>
          </DropdownMenu.Item>
        ))}
      </MenuContent>
    </DropdownMenu.Root>
  );
}

export function LoopGroupDivider({
  label,
  count,
  tone = "muted",
}: {
  label: string;
  count: number;
  tone?: "danger" | "warning" | "accent" | "muted";
}) {
  const textClass =
    tone === "danger"
      ? "text-danger"
      : tone === "warning"
        ? "text-warning"
        : tone === "accent"
          ? "text-accent"
          : "text-fg-muted";
  return (
    <div className="flex items-center gap-2 pt-2 pb-1">
      <span className={cx("font-semibold text-caption tracking-wide", textClass)}>{label}</span>
      <span className="tabular text-caption text-fg-muted">{count}</span>
      <span aria-hidden className="h-px flex-1 bg-border" />
    </div>
  );
}

export function OrbitDial({
  rings,
  runsPerDay,
  dormant = false,
}: {
  rings: readonly OrbitRingData[];
  runsPerDay: number;
  dormant?: boolean;
}) {
  const center = ORBIT_SIZE / 2;
  const ringCount = dormant ? 3 : Math.max(1, Math.min(5, rings.length));
  const outerRadius = center - 10;
  const ringStep = 13;

  return (
    <div
      className="relative flex shrink-0 items-center justify-center"
      style={{ width: ORBIT_SIZE, height: ORBIT_SIZE }}
      aria-hidden
    >
      <svg
        aria-hidden="true"
        width={ORBIT_SIZE}
        height={ORBIT_SIZE}
        viewBox={`0 0 ${ORBIT_SIZE} ${ORBIT_SIZE}`}
      >
        {Array.from({ length: ringCount }, (_, ringIdx) => {
          const r = outerRadius - ringIdx * ringStep;
          const ticks = dormant
            ? Array<OrbitTick>(ORBIT_TICKS).fill(null)
            : (rings[ringIdx]?.ticks ?? Array<OrbitTick>(ORBIT_TICKS).fill(null));
          return (
            <g key={ringIdx}>
              <circle
                cx={center}
                cy={center}
                r={r}
                fill="none"
                stroke="currentColor"
                className="text-border"
                strokeWidth="1"
                strokeOpacity="0.45"
              />
              {ticks.map((tick, i) => {
                const angle = (i / ORBIT_TICKS) * Math.PI * 2 - Math.PI / 2;
                const x1 = center + Math.cos(angle) * (r - 2.6);
                const y1 = center + Math.sin(angle) * (r - 2.6);
                const x2 = center + Math.cos(angle) * (r + 2.6);
                const y2 = center + Math.sin(angle) * (r + 2.6);
                const strokeClass =
                  tick === "done"
                    ? "text-success"
                    : tick === "needs-you"
                      ? "text-warning"
                      : tick === "failed"
                        ? "text-danger"
                        : "text-fg-faint";
                return (
                  <line
                    key={i}
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    stroke="currentColor"
                    strokeWidth={tick ? 2.1 : 1.1}
                    strokeLinecap="round"
                    strokeOpacity={tick ? 0.92 : 0.22}
                    className={strokeClass}
                  />
                );
              })}
            </g>
          );
        })}
      </svg>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
        <span className="tabular font-semibold text-title3 text-fg">
          {dormant ? "0" : runsPerDay >= 10 ? Math.round(runsPerDay) : runsPerDay.toFixed(1)}
        </span>
        <span className="text-[10px] text-fg-faint">runs / day</span>
      </div>
    </div>
  );
}

function OrbitStat({
  label,
  value,
  hint,
  bar,
  onClick,
}: {
  label: string;
  value: ReactNode;
  hint: ReactNode;
  bar: ReactNode;
  onClick?: () => void;
}) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag
      {...(onClick ? { type: "button" as const, onClick } : {})}
      className={cx(
        "flex min-w-0 flex-col gap-1 text-left",
        onClick && "cursor-pointer rounded-lg p-1 -m-1 hover:bg-fill-subtle",
      )}
    >
      <span className="text-caption text-fg-muted">{label}</span>
      <span className="tabular font-semibold text-title2 leading-none text-fg">{value}</span>
      <div className="mt-0.5 h-1 w-full overflow-hidden rounded-full bg-fill">{bar}</div>
      <span className="text-caption text-fg-muted">{hint}</span>
    </Tag>
  );
}

export function LoopOrbit({
  activeLoops,
  allLoops,
  needsYou,
  failedToday,
  now,
  onOpenReview,
}: {
  activeLoops: readonly Loop[];
  allLoops: readonly Loop[];
  needsYou: number;
  failedToday: number;
  now: number;
  onOpenReview?: () => void;
}) {
  const rings: OrbitRingData[] = [...activeLoops]
    .sort((a, b) => b.runs.length - a.runs.length)
    .slice(0, 5)
    .map((loop) => {
      const recent = loop.runs.slice(0, ORBIT_TICKS).reverse().map(runToOrbitTick);
      return {
        key: `${loop.host}/${loop.id}`,
        ticks: [...Array<OrbitTick>(Math.max(0, ORBIT_TICKS - recent.length)).fill(null), ...recent],
      };
    });

  const runsPerDay = activeLoops.reduce((sum, loop) => sum + scheduleRunsPerDay(loop), 0);
  const totalRuns = allLoops.reduce((sum, loop) => sum + loop.runs.length, 0);
  const runningNow = activeLoops.filter(
    (loop) => loop.runs[0]?.state === "running" || loop.runs[0]?.state === "claimed",
  ).length;
  let settled = 0;
  let autonomous = 0;
  for (const loop of allLoops) {
    for (const run of loop.runs) {
      if (run.state === "running" || run.state === "claimed" || run.state === "cancelled") continue;
      settled += 1;
      if (run.state === "succeeded" && (run.quiet || run.silent || run.outcome === "clear")) {
        autonomous += 1;
      }
    }
  }
  const ownPercent = settled === 0 ? null : Math.round((100 * autonomous) / settled);
  const remoteCount = activeLoops.filter((loop) => Boolean(loop.host || loop.machine)).length;
  const localCount = activeLoops.length - remoteCount;
  const nextLoop = [...activeLoops]
    .filter((loop) => loop.nextDueAt !== undefined)
    .sort((a, b) => (a.nextDueAt ?? Infinity) - (b.nextDueAt ?? Infinity))[0];

  return (
    <section
      aria-label="Autopilots at a glance"
      className={cx("flex flex-col gap-5 px-6 py-5 sm:flex-row sm:items-center sm:gap-7", cardSurface)}
    >
      <div className="flex shrink-0 flex-col items-center gap-2">
        <OrbitDial rings={rings} runsPerDay={runsPerDay} />
        <div className="flex items-center gap-3 text-caption text-fg-muted">
          <span className="flex items-center gap-1">
            <span className="h-[3px] w-2 rounded-full bg-success" />
            On its own
          </span>
          <span className="flex items-center gap-1">
            <span className="h-[3px] w-2 rounded-full bg-warning" />
            Needed you
          </span>
          <span className="flex items-center gap-1">
            <span className="h-[3px] w-2 rounded-full bg-danger" />
            Failed
          </span>
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 font-semibold text-caption tracking-[0.08em] text-success">
          <span className={cx("size-1.5 rounded-full bg-success", runningNow > 0 && "animate-pulse")} />
          {runningNow > 0 ? `${runningNow} RUNNING` : "SCHEDULER ON"}
        </div>
        <div className="mt-1 font-semibold text-title leading-tight tracking-tight text-fg">
          {activeLoops.length} active {activeLoops.length === 1 ? "autopilot" : "autopilots"}
        </div>
        <div className="mt-0.5 text-caption text-fg-muted">
          {localCount} on this computer
          {remoteCount > 0 ? ` · ${remoteCount} remote` : ""}
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2 lg:gap-6">
          <OrbitStat
            label="Runs so far"
            value={totalRuns.toLocaleString("en-US")}
            hint="All recorded runs"
            bar={<div className="h-full w-full rounded-full bg-accent/70" />}
          />
          <OrbitStat
            label="On their own"
            value={ownPercent === null ? "—" : `${ownPercent}%`}
            hint="No human needed"
            bar={<div className="h-full rounded-full bg-success" style={{ width: `${ownPercent ?? 0}%` }} />}
          />
          <OrbitStat
            label="Need you"
            value={<span className={needsYou > 0 ? "text-warning" : "text-fg"}>{needsYou}</span>}
            hint={
              <span className={failedToday > 0 ? "text-danger" : undefined}>{failedToday} failed today</span>
            }
            bar={
              <div
                className="h-full rounded-full bg-warning"
                style={{ width: `${ownPercent === null ? 0 : 100 - ownPercent}%` }}
              />
            }
            onClick={onOpenReview}
          />
        </div>
        {nextLoop && (
          <div className="mt-4 truncate border-t border-border pt-3 text-caption text-fg-muted">
            Next up:{" "}
            <span className="font-medium text-fg">
              {nextLoop.name} · {nextRunText(nextLoop, now)}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
