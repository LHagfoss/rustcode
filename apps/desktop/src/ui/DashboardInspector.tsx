import { useEffect, useMemo, useState } from "react";
import type { UsageRow } from "../acp/rustcode";
import { isImeEvent } from "../lib/ime";
import { count } from "../lib/plural";
import { daysAgo, localDay, previousRows, trend } from "../state/period";
import { costOfRows, formatBestCost } from "../state/pricing";
import { useApp } from "../state/store";
import { formatTokens } from "../state/thread";
import {
  activitySummary,
  type HeatCell,
  heatmapWeeks,
  modelGroup,
  periodTotals,
  sharePercent,
  sharesBy,
  streakOf,
  turnsPerDay,
  weekdayTurns,
  weeksOfHistory,
} from "../state/widgets";
import { HarnessIcon } from "./HarnessIcon";
import { Bot, Gauge, Layers, X } from "./icons";
import { Activity, CalendarDays, Flame, Sun } from "./iconsExtra";
import { ModelIcon } from "./ModelIcon";
import { AnimatePresence, m, SPRING_MORPH, SpringHighlight } from "./motion";
import { cx, Tooltip } from "./primitives";
import { shareShade, TrendPill } from "./StatisticsCharts";

export type InspectableCard = "activity" | "spend" | "models" | "harnesses" | "today" | "rhythm";

const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const SHADE: Record<HeatCell["level"], string> = {
  0: "bg-fill-subtle",
  1: "bg-accent/25",
  2: "bg-accent/45",
  3: "bg-accent/70",
  4: "bg-accent",
};

const shortDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

const fullDay = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

function StatPill({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="flex min-w-0 flex-col rounded-lg bg-fill-subtle px-3 py-2">
      <span className="truncate text-caption text-fg-muted">{label}</span>
      <span className="truncate font-semibold text-body text-fg tabular">{value}</span>
      {detail && <span className="truncate text-caption text-fg-faint tabular">{detail}</span>}
    </div>
  );
}

function ActivityInspector({ rows }: { rows: UsageRow[] }) {
  const turns = useMemo(() => turnsPerDay(rows), [rows]);
  const weeks = useMemo(() => Math.max(20, Math.min(34, weeksOfHistory(turns))), [turns]);
  const columns = useMemo(() => heatmapWeeks(turns, weeks), [turns, weeks]);
  const streak = useMemo(() => streakOf(turns), [turns]);
  const summary = useMemo(() => activitySummary(turns), [turns]);
  const byDay = useMemo(() => {
    const map = new Map<string, { turns: number; tokens: number; rows: UsageRow[] }>();
    for (const row of rows) {
      if (!row.day) continue;
      const entry = map.get(row.day) ?? { turns: 0, tokens: 0, rows: [] };
      entry.turns += row.turns ?? 0;
      entry.tokens += (row.input ?? 0) + (row.output ?? 0);
      entry.rows.push(row);
      map.set(row.day, entry);
    }
    return map;
  }, [rows]);
  const topDays = useMemo(
    () =>
      [...byDay.entries()]
        .filter(([, data]) => data.turns > 0)
        .sort((a, b) => b[1].turns - a[1].turns)
        .slice(0, 7),
    [byDay],
  );
  const [pickedDay, setPickedDay] = useState<string | null>(() => topDays[0]?.[0] ?? null);
  const totalTurns = useMemo(() => [...turns.values()].reduce((sum, n) => sum + n, 0), [turns]);
  const activeDays = turns.size;
  const average = activeDays > 0 ? (totalTurns / activeDays).toFixed(1) : "0";
  const peakTurns = topDays[0]?.[1].turns ?? 1;
  const inspected = pickedDay ? byDay.get(pickedDay) : undefined;
  const inspectedCost = inspected ? costOfRows(inspected.rows) : undefined;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <StatPill label={`Turns (${weeks}w)`} value={totalTurns.toLocaleString()} />
        <StatPill label="This week" value={count(summary.week, "turn")} />
        <StatPill label="Active days" value={String(activeDays)} detail={`${average} turns/day avg`} />
        <StatPill
          label="Streak"
          value={streak.current > 0 ? `${streak.current}d active` : "None"}
          detail={`Best ${count(streak.longest, "day")}`}
        />
      </div>

      <div className="flex flex-col gap-2 rounded-xl bg-bg/60 p-3 ring-1 ring-border">
        <div className="flex flex-wrap items-center justify-between gap-2 text-caption">
          <span className="font-medium text-fg">
            {pickedDay ? fullDay(pickedDay) : "Hover or click a day"}
          </span>
          <span className="text-fg-muted tabular">
            {pickedDay && inspected
              ? `${count(inspected.turns, "turn")} · ${formatTokens(inspected.tokens)} tokens${inspectedCost?.usd !== undefined ? ` · ${formatBestCost(inspectedCost)}` : ""}`
              : pickedDay
                ? "No turns recorded"
                : `${count(totalTurns, "turn")} total`}
          </span>
        </div>
        <div className="flex justify-center overflow-x-auto py-1">
          <div className="flex gap-1">
            {columns.map((week, weekIndex) => (
              <div key={week.find(Boolean)?.day ?? weekIndex} className="flex shrink-0 flex-col gap-1">
                {week.map((cell, dayIndex) =>
                  cell ? (
                    <button
                      key={cell.day}
                      type="button"
                      aria-label={`${cell.day}: ${count(cell.turns, "turn")}`}
                      onMouseEnter={() => setPickedDay(cell.day)}
                      onFocus={() => setPickedDay(cell.day)}
                      onClick={() => setPickedDay(cell.day)}
                      className={cx(
                        "size-3 rounded-xs transition-transform duration-150 ease-spring hover:scale-125",
                        SHADE[cell.level],
                        pickedDay === cell.day && "ring-1 ring-fg",
                      )}
                    />
                  ) : (
                    <span key={`future-${weekIndex}-${dayIndex}`} className="size-3 rounded-xs" />
                  ),
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {topDays.length > 0 && (
        <div className="flex flex-col gap-2">
          <h4 className="font-medium text-caption text-fg-muted">Top activity days</h4>
          <div className="flex flex-col gap-1.5">
            {topDays.map(([day, data], index) => {
              const cost = costOfRows(data.rows);
              return (
                <button
                  key={day}
                  type="button"
                  onMouseEnter={() => setPickedDay(day)}
                  onClick={() => setPickedDay(day)}
                  className="relative flex items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-fill-subtle"
                >
                  {pickedDay === day && (
                    <SpringHighlight layoutId="activity-top-day" className="rounded-lg bg-fill-subtle" />
                  )}
                  <span className="relative w-16 shrink-0 text-caption text-fg tabular">{shortDay(day)}</span>
                  <div className="relative h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-fill-subtle">
                    <m.div
                      initial={{ scaleX: 0 }}
                      animate={{ scaleX: 1 }}
                      transition={{ ...SPRING_MORPH, delay: index * 0.03 }}
                      style={{
                        width: `${Math.max(4, (data.turns / peakTurns) * 100)}%`,
                        transformOrigin: "left center",
                      }}
                      className={cx("h-full rounded-full", index === 0 ? "bg-accent" : "bg-accent/55")}
                    />
                  </div>
                  <span className="relative shrink-0 text-caption text-fg-muted tabular">
                    {count(data.turns, "turn")} · {formatTokens(data.tokens)}
                    {cost.usd !== undefined ? ` · ${formatBestCost(cost)}` : ""}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function SpendInspector({
  rows,
  month,
  twoMonths,
}: {
  rows: UsageRow[];
  month: UsageRow[];
  twoMonths: UsageRow[];
}) {
  const days = useMemo(() => Array.from({ length: 30 }, (_, i) => daysAgo(new Date(), 29 - i)), []);
  const byDay = useMemo(() => {
    const map = new Map<string, UsageRow[]>();
    for (const row of rows) {
      if (!row.day) continue;
      map.set(row.day, [...(map.get(row.day) ?? []), row]);
    }
    return days.map((day) => {
      const list = map.get(day) ?? [];
      const cost = costOfRows(list);
      const totals = periodTotals(list, "");
      return { day, usd: cost.usd ?? 0, cost, tokens: totals.tokens, turns: totals.turns };
    });
  }, [rows, days]);
  const [active, setActive] = useState<number | null>(null);
  const nowCost = useMemo(() => costOfRows(month), [month]);
  const prevCost = useMemo(() => costOfRows(previousRows(twoMonths, month)), [twoMonths, month]);
  const peak = Math.max(0.01, ...byDay.map((d) => d.usd));
  const modelCosts = useMemo(() => {
    const map = new Map<string, UsageRow[]>();
    for (const row of month) {
      const key = modelGroup(row);
      map.set(key, [...(map.get(key) ?? []), row]);
    }
    return [...map.entries()]
      .map(([name, list]) => ({
        name,
        cost: costOfRows(list),
        totals: periodTotals(list, ""),
      }))
      .sort((a, b) => (b.cost.usd ?? 0) - (a.cost.usd ?? 0));
  }, [month]);
  const topUsd = Math.max(0.01, modelCosts[0]?.cost.usd ?? 0.01);
  const shown = active !== null ? byDay[active] : undefined;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <StatPill label="This month" value={formatBestCost(nowCost)} />
        <StatPill
          label="Previous month"
          value={prevCost.usd === undefined ? "—" : formatBestCost(prevCost)}
        />
        <StatPill
          label="30-day tokens"
          value={formatTokens(byDay.reduce((sum, d) => sum + d.tokens, 0))}
          detail={count(
            byDay.reduce((sum, d) => sum + d.turns, 0),
            "turn",
          )}
        />
      </div>

      <div className="flex flex-col gap-2 rounded-xl bg-bg/60 p-3 ring-1 ring-border">
        <div className="flex items-center justify-between gap-2 text-caption">
          <span className="font-medium text-fg">
            {shown ? fullDay(shown.day) : "Daily spend (last 30 days)"}
          </span>
          <span className="text-fg-muted tabular">
            {shown
              ? `${formatBestCost(shown.cost)} · ${count(shown.turns, "turn")} · ${formatTokens(shown.tokens)}`
              : "Hover a bar to inspect"}
          </span>
        </div>
        <div className="flex h-28 items-end gap-1 pt-2">
          {byDay.map((point, index) => (
            <button
              key={point.day}
              type="button"
              aria-label={`${point.day}: ${formatBestCost(point.cost)}`}
              onMouseEnter={() => setActive(index)}
              onFocus={() => setActive(index)}
              onMouseLeave={() => setActive(null)}
              className="flex h-full min-w-0 flex-1 items-end"
            >
              <m.span
                initial={{ scaleY: 0 }}
                animate={{ scaleY: 1 }}
                transition={{ ...SPRING_MORPH, delay: index * 0.01 }}
                style={{
                  height: `${Math.max(4, (point.usd / peak) * 100)}%`,
                  transformOrigin: "bottom center",
                }}
                className={cx(
                  "block w-full rounded-xs",
                  active === index ? "bg-accent" : point.usd > 0 ? "bg-accent/45" : "bg-fill-subtle",
                )}
              />
            </button>
          ))}
        </div>
      </div>

      {modelCosts.length > 0 && (
        <div className="flex flex-col gap-2">
          <h4 className="font-medium text-caption text-fg-muted">Spend by model this month</h4>
          <div className="flex flex-col gap-2">
            {modelCosts.map((item, index) => (
              <div key={item.name} className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2 text-callout">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ModelIcon name={item.name} size={13} />
                    <span className="truncate text-fg">{item.name}</span>
                  </span>
                  <span className="shrink-0 text-caption text-fg-muted tabular">
                    {formatBestCost(item.cost)} · {count(item.totals.turns, "turn")} ·{" "}
                    {formatTokens(item.totals.tokens)}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-fill-subtle">
                  <m.div
                    initial={{ scaleX: 0 }}
                    animate={{ scaleX: 1 }}
                    transition={{ ...SPRING_MORPH, delay: index * 0.03 }}
                    style={{
                      width: `${Math.max(3, ((item.cost.usd ?? 0) / topUsd) * 100)}%`,
                      background: shareShade(index),
                      transformOrigin: "left center",
                    }}
                    className="h-full rounded-full"
                  />
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function ModelsInspector({ month }: { month: UsageRow[] }) {
  const shares = useMemo(() => sharesBy(month, "model"), [month]);
  const costs = useMemo(() => {
    const byModel = new Map<string, UsageRow[]>();
    for (const row of month) {
      const key = modelGroup(row);
      byModel.set(key, [...(byModel.get(key) ?? []), row]);
    }
    return new Map([...byModel].map(([key, list]) => [key, costOfRows(list)]));
  }, [month]);

  return (
    <div className="flex flex-col gap-3">
      {shares.map((share, index) => {
        const cost = costs.get(share.key);
        const priced = cost?.usd !== undefined ? ` · ${formatBestCost(cost)}` : "";
        return (
          <div key={share.key} className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2 text-callout">
              <span className="flex min-w-0 items-center gap-2">
                <ModelIcon name={share.key} size={14} />
                <span className="truncate font-medium text-fg">{share.key}</span>
              </span>
              <span className="shrink-0 text-caption text-fg-muted tabular">
                {sharePercent(share.part)} · {count(share.turns, "turn")} · {formatTokens(share.tokens)}
                {priced}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-fill-subtle">
              <m.div
                initial={{ scaleX: 0 }}
                animate={{ scaleX: 1 }}
                transition={{ ...SPRING_MORPH, delay: index * 0.03 }}
                style={{
                  width: `${Math.max(2, share.part * 100)}%`,
                  background: shareShade(index),
                  transformOrigin: "left center",
                }}
                className="h-full rounded-full"
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function HarnessesInspector({ month }: { month: UsageRow[] }) {
  const harnesses = useApp((s) => s.harnesses?.harnesses);
  const names = useMemo(
    () => new Map((harnesses ?? []).map((harness) => [harness.id, harness.name])),
    [harnesses],
  );
  const shares = useMemo(() => sharesBy(month, "harness"), [month]);
  const costs = useMemo(() => {
    const byHarness = new Map<string, UsageRow[]>();
    for (const row of month) {
      const key = row.harness || "rustcode";
      byHarness.set(key, [...(byHarness.get(key) ?? []), row]);
    }
    return new Map([...byHarness].map(([key, list]) => [key, costOfRows(list)]));
  }, [month]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex h-3 w-full gap-0.5 overflow-hidden rounded-full bg-fill-subtle">
        {shares.map((share, index) => (
          <m.div
            key={share.key}
            initial={{ scaleX: 0 }}
            animate={{ scaleX: 1 }}
            transition={{ ...SPRING_MORPH, delay: index * 0.04 }}
            style={{
              width: `${share.part * 100}%`,
              background: shareShade(index),
              transformOrigin: "left center",
            }}
            className="h-full"
          />
        ))}
      </div>
      <div className="flex flex-col gap-2">
        {shares.map((share, index) => {
          const cost = costs.get(share.key);
          const priced = cost?.usd !== undefined ? ` · ${formatBestCost(cost)}` : "";
          return (
            <div
              key={share.key}
              className="flex items-center justify-between gap-3 rounded-lg bg-fill-subtle px-3 py-2 text-callout"
            >
              <span className="flex min-w-0 items-center gap-2">
                <span className="size-2 shrink-0 rounded-full" style={{ background: shareShade(index) }} />
                <HarnessIcon id={share.key} name={names.get(share.key)} size={14} />
                <span className="truncate font-medium text-fg">{names.get(share.key) ?? share.key}</span>
              </span>
              <span className="shrink-0 text-caption text-fg-muted tabular">
                {sharePercent(share.part)} · {count(share.turns, "turn")} · {formatTokens(share.tokens)}
                {priced}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function TodayInspector({ rows }: { rows: UsageRow[] }) {
  const days = useMemo(() => Array.from({ length: 14 }, (_, i) => daysAgo(new Date(), 13 - i)), []);
  const turns = useMemo(() => turnsPerDay(rows), [rows]);
  const points = useMemo(
    () =>
      days.map((day) => ({
        day,
        turns: turns.get(day) ?? 0,
        tokens: periodTotals(rows, day, day).tokens,
      })),
    [days, rows, turns],
  );
  const [active, setActive] = useState<number | null>(points.length - 1);
  const todayStats = periodTotals(rows, localDay(), localDay());
  const yesterdayStats = periodTotals(rows, daysAgo(new Date(), 1), daysAgo(new Date(), 1));
  const avg7 = (points.slice(-7).reduce((sum, p) => sum + p.turns, 0) / 7).toFixed(1);
  const peak = Math.max(1, ...points.map((p) => p.turns));
  const shown = active !== null ? points[active] : undefined;

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-3 gap-2">
        <StatPill
          label="Today"
          value={count(todayStats.turns, "turn")}
          detail={`${formatTokens(todayStats.tokens)} tokens`}
        />
        <StatPill
          label="Yesterday"
          value={count(yesterdayStats.turns, "turn")}
          detail={`${formatTokens(yesterdayStats.tokens)} tokens`}
        />
        <StatPill label="7-day average" value={`${avg7} / day`} />
      </div>
      <div className="flex flex-col gap-2 rounded-xl bg-bg/60 p-3 ring-1 ring-border">
        <div className="flex items-center justify-between gap-2 text-caption">
          <span className="font-medium text-fg">{shown ? fullDay(shown.day) : "Last 14 days"}</span>
          <span className="text-fg-muted tabular">
            {shown ? `${count(shown.turns, "turn")} · ${formatTokens(shown.tokens)} tokens` : ""}
          </span>
        </div>
        <div className="flex h-32 items-end gap-1.5 pt-2">
          {points.map((point, index) => (
            <button
              key={point.day}
              type="button"
              aria-label={`${point.day}: ${count(point.turns, "turn")}`}
              onMouseEnter={() => setActive(index)}
              onFocus={() => setActive(index)}
              className="flex h-full min-w-0 flex-1 flex-col items-center gap-1"
            >
              <div className="flex min-h-0 w-full flex-1 items-end">
                <m.span
                  initial={{ scaleY: 0 }}
                  animate={{ scaleY: 1 }}
                  transition={{ ...SPRING_MORPH, delay: index * 0.02 }}
                  style={{
                    height: `${Math.max(4, (point.turns / peak) * 100)}%`,
                    transformOrigin: "bottom center",
                  }}
                  className={cx(
                    "block w-full rounded-xs",
                    index === points.length - 1 || active === index
                      ? "bg-accent"
                      : point.turns > 0
                        ? "bg-accent/40"
                        : "bg-fill-subtle",
                  )}
                />
              </div>
              <span className="text-caption text-fg-muted tabular">{shortDay(point.day).split(" ")[1]}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function RhythmInspector({ rows }: { rows: UsageRow[] }) {
  const values = useMemo(() => weekdayTurns(turnsPerDay(rows)), [rows]);
  const total = Math.max(
    1,
    values.reduce((sum, n) => sum + n, 0),
  );
  const peak = Math.max(1, ...values);
  const busiest = values.indexOf(Math.max(...values));

  return (
    <div className="flex flex-col gap-3">
      {values.map((value, index) => (
        <div key={WEEKDAY_NAMES[index]} className="flex items-center gap-3">
          <span
            className={cx(
              "w-24 shrink-0 text-callout",
              index === busiest ? "font-medium text-fg" : "text-fg-muted",
            )}
          >
            {WEEKDAY_NAMES[index]}
          </span>
          <div className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-fill-subtle">
            <m.div
              initial={{ scaleX: 0 }}
              animate={{ scaleX: 1 }}
              transition={{ ...SPRING_MORPH, delay: index * 0.03 }}
              style={{
                width: `${Math.max(2, (value / peak) * 100)}%`,
                transformOrigin: "left center",
              }}
              className={cx("h-full rounded-full", index === busiest ? "bg-accent" : "bg-accent/45")}
            />
          </div>
          <span className="w-28 shrink-0 text-right text-caption text-fg-muted tabular">
            {count(value, "turn")} · {Math.round((value / total) * 100)}%
          </span>
        </div>
      ))}
    </div>
  );
}

const INSPECTOR_META: Record<InspectableCard, { title: string; icon: typeof Activity }> = {
  activity: { title: "Activity breakdown", icon: Activity },
  spend: { title: "Spend breakdown", icon: Gauge },
  models: { title: "Models this month", icon: Bot },
  harnesses: { title: "Harnesses this month", icon: Layers },
  today: { title: "Daily activity", icon: Sun },
  rhythm: { title: "Weekly rhythm", icon: CalendarDays },
};

/**
 * Shared-element spring inspector overlay that morphs a dashboard card out of its grid slot
 * into a focused interactive breakdown and morphs back smoothly on close.
 */
export function DashboardInspector({
  card,
  onClose,
  rows,
  month,
  twoMonths,
}: {
  card: InspectableCard | null;
  onClose: () => void;
  rows?: UsageRow[];
  month?: UsageRow[];
  twoMonths?: UsageRow[];
}) {
  useEffect(() => {
    if (!card) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [card, onClose]);

  const meta = card ? INSPECTOR_META[card] : undefined;
  const Icon = meta?.icon;
  const streak = useMemo(
    () => (card === "activity" ? streakOf(turnsPerDay(rows ?? [])) : null),
    [card, rows],
  );
  const spendTrend = useMemo(() => {
    if (card !== "spend" || !month || !twoMonths) return undefined;
    const now = costOfRows(month);
    const before = costOfRows(previousRows(twoMonths, month));
    return trend(now.usd, before.usd);
  }, [card, month, twoMonths]);

  return (
    <AnimatePresence>
      {card && meta && Icon && (
        <m.div
          key="dashboard-inspector-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
          className="fixed inset-0 z-50 flex items-center justify-center bg-bg/75 p-6"
        >
          <m.section
            role="dialog"
            aria-modal="true"
            aria-label={meta.title}
            data-testid={`dashboard-inspector-${card}`}
            layoutId={`dash-card-${card}`}
            transition={SPRING_MORPH}
            onClick={(event) => event.stopPropagation()}
            className="flex max-h-[82vh] w-full max-w-[740px] flex-col gap-4 overflow-y-auto rounded-2xl bg-surface p-5 shadow-2 ring-1 ring-border-strong"
          >
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <Icon size={16} className="shrink-0 text-fg-muted" />
                <h2 className="truncate font-semibold text-title3 text-fg">{meta.title}</h2>
                {streak && streak.current > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-accent/15 px-2 py-0.5 font-medium text-caption text-accent tabular">
                    <Flame size={12} />
                    {streak.current}-day streak
                  </span>
                )}
                {spendTrend && <TrendPill trend={spendTrend} compare="against the month before" />}
              </div>
              <Tooltip label="Close (Esc)">
                <button
                  type="button"
                  aria-label="Close breakdown"
                  onClick={onClose}
                  className="inline-flex size-7 shrink-0 items-center justify-center rounded-full text-fg-muted hover:bg-fill hover:text-fg"
                >
                  <X size={14} />
                </button>
              </Tooltip>
            </div>
            {card === "activity" && <ActivityInspector rows={rows ?? []} />}
            {card === "spend" && (
              <SpendInspector rows={rows ?? []} month={month ?? []} twoMonths={twoMonths ?? []} />
            )}
            {card === "models" && <ModelsInspector month={month ?? []} />}
            {card === "harnesses" && <HarnessesInspector month={month ?? []} />}
            {card === "today" && <TodayInspector rows={rows ?? []} />}
            {card === "rhythm" && <RhythmInspector rows={rows ?? []} />}
          </m.section>
        </m.div>
      )}
    </AnimatePresence>
  );
}
