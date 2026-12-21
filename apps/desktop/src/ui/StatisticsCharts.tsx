// What Settings › Statistics draws: a tile with a change and a sparkline, the
// daily chart whose tooltip follows the pointer, the cost share bar with its
// legend, and the glide a reordered table uses. The numbers are handed in, so
// this file only draws them (the reads and the arithmetic live in
// ui/StatisticsPage.tsx and state/period.ts).
//
// Motion follows docs/design.md: digits roll once when a value changes, rows
// glide to their new place (transform only), and the global reduced-motion rule
// collapses both.

import { Popover } from "radix-ui";
import { type KeyboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { MODEL_ALIASES } from "../lib/modelNames";
import { count } from "../lib/plural";
import {
  type DailyModelBreakdown,
  type DayPoint,
  OTHER_MODEL_KEY,
  sparklinePath,
  sparklineSeries,
  type Trend,
} from "../state/period";
import { harnessMeterColor } from "./HarnessIcon";
import { ArrowUp, ChevronDown } from "./icons";
import { ArrowDown } from "./iconsExtra";
import { cardSurface, cx, Pill, Tooltip } from "./primitives";
import { RollingNumber } from "./RollingNumber";
import { Choice } from "./settingsKit";

/**
 * A value that is not a count — a cost, a compact token total — rolling up
 * once when the period changes. A whole count rolls digit by digit instead
 * (`RollingNumber`, the same one the sidebar's badges use).
 */
export function RollingText({ children, title }: { children: string; title?: string }) {
  return (
    <span key={children} title={title} className="rc-roll inline-block tabular">
      {children}
    </span>
  );
}

const shortDay = (day: string): string =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

/** The sentence a trend pill's tip reads, e.g. "Up 23% against the 30 days before". */
export function trendSentence(trend: Trend, compare: string): string {
  if (trend.direction === "level") return `No change ${compare}`;
  const way = trend.direction === "up" ? "Up" : "Down";
  if (trend.percent === undefined) return `${way} from nothing ${compare}`;
  return `${way} ${Math.abs(Math.round(trend.percent))}% ${compare}`;
}

/** How a tile moved against the period before: an arrow pill, never a coloured judgement. */
export function TrendPill({ trend, compare }: { trend: Trend; compare: string }) {
  if (trend.direction === "level") {
    return (
      <Tooltip label={trendSentence(trend, compare)}>
        <span className="shrink-0 text-caption text-fg-muted">no change</span>
      </Tooltip>
    );
  }
  const up = trend.direction === "up";
  const Icon = up ? ArrowUp : ArrowDown;
  const rounded = trend.percent === undefined ? undefined : Math.abs(Math.round(trend.percent));
  const label = rounded === undefined ? "new" : rounded > 999 ? ">999%" : `${rounded}%`;
  return (
    <Tooltip label={trendSentence(trend, compare)}>
      <span className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full bg-fill px-1.5 font-medium text-caption text-fg-muted tabular">
        <Icon size={10} strokeWidth={2.5} aria-label={up ? "up" : "down"} />
        {label}
      </span>
    </Tooltip>
  );
}

/**
 * One measure for the period: its name and change, the value (which rolls when
 * the period changes), one line of what it is made of, and the days behind it.
 */
export function Tile({
  label,
  value,
  count,
  exact,
  note,
  trend,
  compare,
  series,
  seriesLabel,
  days,
  formatPoint,
  breakdown,
}: {
  label: string;
  value: string;
  /** The number behind a count's value, so it can roll digit by digit; absent for a cost or a compact total. */
  count?: number;
  /** The exact number behind a compact value, on hover. */
  exact?: string;
  note?: string;
  /** Absent when there is no period before ("All"), or a side is unknown. */
  trend?: Trend;
  compare: string;
  /** One value per day, `undefined` for a day nothing was reported. */
  series: (number | undefined)[];
  seriesLabel: string;
  /** The day behind each value in `series`, so hovering the line can name it. */
  days?: string[];
  /** A day's value as the tile writes it ("$1.20", "12.4k"). */
  formatPoint?: (value: number | undefined) => string;
  /** What the value is made of: pressing the value opens it. */
  breakdown?: ReactNode;
}) {
  const [scrub, setScrub] = useState<number | null>(null);
  const filled = sparklineSeries(series);
  const peak = Math.max(0, ...filled);
  const scrubbed = scrub !== null && days?.[scrub] !== undefined ? scrub : null;
  const pointAt = (clientX: number, box: DOMRect) =>
    Math.min(
      Math.max(Math.round(((clientX - box.left) / box.width) * (series.length - 1)), 0),
      series.length - 1,
    );
  // A day with nothing reported is a zero here, so every tile draws the same
  // full-width line as Turns; one day is a point, not a line, and draws nothing.
  const path = series.length > 1 ? sparklinePath(filled, 100, 24) : "";
  return (
    <div className={cx("flex min-w-0 flex-col px-4 py-3", cardSurface)}>
      <div className="flex min-h-5 items-center gap-2">
        <span className="shrink-0 text-caption text-fg-muted">{label}</span>
        <span className="flex min-w-0 flex-1 justify-end">
          {trend ? (
            <TrendPill trend={trend} compare={compare} />
          ) : (
            <Tooltip label={compare}>
              <span className="truncate text-caption text-fg-muted">{compare}</span>
            </Tooltip>
          )}
        </span>
      </div>
      {breakdown ? (
        <Popover.Root>
          <Popover.Trigger asChild>
            <button
              type="button"
              aria-label={`${label}: ${value}. Show what it is made of`}
              className="-ml-2 flex w-fit items-center gap-1 rounded-full px-2 pt-0.5 font-semibold text-title2 text-fg hover:bg-fill data-[state=open]:bg-fill"
            >
              <RollingText>{value}</RollingText>
              <ChevronDown size={14} className="text-fg-muted" aria-hidden />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              align="start"
              sideOffset={6}
              collisionPadding={12}
              aria-label={`What ${label.toLowerCase()} is made of`}
              className="elevated z-50 w-[min(340px,90vw)] p-3 outline-none rc-in"
            >
              {breakdown}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      ) : (
        <Tooltip label={exact}>
          <div className="w-fit pt-0.5 font-semibold text-title2 text-fg">
            {count === undefined ? (
              <RollingText>{value}</RollingText>
            ) : (
              <RollingNumber value={count} className="font-semibold text-title2 text-fg" />
            )}
          </div>
        </Tooltip>
      )}
      {scrubbed !== null ? (
        <div className="min-h-8 text-caption text-fg-muted leading-4 tabular">
          <span className="font-medium text-fg-muted">{shortDay(days![scrubbed]!)}</span> ·{" "}
          {formatPoint ? formatPoint(series[scrubbed]) : String(series[scrubbed] ?? "—")}
        </div>
      ) : (
        <Tooltip label={note}>
          <div className="line-clamp-2 min-h-8 text-balance text-caption text-fg-muted leading-4">
            {note ?? "\u00a0"}
          </div>
        </Tooltip>
      )}
      <div
        role="img"
        aria-label={seriesLabel}
        className="relative mt-2 h-6 w-full"
        onPointerMove={
          days && series.length > 1
            ? (event) => setScrub(pointAt(event.clientX, event.currentTarget.getBoundingClientRect()))
            : undefined
        }
        onPointerLeave={() => setScrub(null)}
      >
        <svg
          viewBox="0 0 100 24"
          preserveAspectRatio="none"
          aria-hidden
          className="h-6 w-full text-accent/75"
        >
          {path && (
            <path
              d={path}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {scrubbed !== null && (
          <>
            <span
              aria-hidden
              className="pointer-events-none absolute top-0 bottom-0 w-px bg-border-strong"
              style={{ left: `${(scrubbed / (series.length - 1)) * 100}%` }}
            />
            <span
              aria-hidden
              className="pointer-events-none absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent"
              style={{
                left: `${(scrubbed / (series.length - 1)) * 100}%`,
                top: `${peak > 0 ? (1 - (filled[scrubbed] ?? 0) / peak) * 100 : 100}%`,
              }}
            />
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the daily chart

export type DailyMetric = "turns" | "tokens" | "cost";

/** What the daily chart can plot. A day's cost holds that day's estimates too. */
export const DAILY_METRICS: { value: DailyMetric; label: string }[] = [
  { value: "turns", label: "Turns" },
  { value: "tokens", label: "Tokens" },
  { value: "cost", label: "Cost" },
];

function modelColor(key: string) {
  if (key === OTHER_MODEL_KEY) return "var(--rc-text-muted)";
  const id = (Object.hasOwn(MODEL_ALIASES, key) ? MODEL_ALIASES[key]! : key).toLowerCase();
  let base = "var(--rc-accent)";
  if (id.startsWith("gpt") || id.includes("codex")) {
    base = "color-mix(in oklab, var(--rc-success) 70%, var(--rc-accent))";
  } else if (id.startsWith("claude")) {
    base = harnessMeterColor("claude-code", "Claude");
  } else if (id.includes("deepseek")) {
    base = "var(--rc-chart-violet)";
  }
  const shade = id.includes("sonnet-6")
    ? 54
    : /astra|opus|neon|flash/.test(id)
      ? 92
      : /terra|sonnet|argon|pro/.test(id)
        ? 70
        : /sol|haiku/.test(id)
          ? 52
          : 62;
  return `color-mix(in oklab, ${base} ${shade}%, var(--rc-surface))`;
}

/**
 * One bar per day, one measure at a time. The tooltip follows the pointer and
 * the bar under it lights; the plot is one tab stop, and ↑ ↓ ← → walk the days
 * so the same numbers are reachable from the keyboard.
 */
export function DailyChart({
  points,
  metric,
  onMetric,
  format,
  breakdown,
}: {
  points: DayPoint[];
  metric: DailyMetric;
  onMetric: (metric: DailyMetric) => void;
  /** A measure's exact text ("1,204", "12.4k", "$1.20"). */
  format: (value: number | undefined) => string;
  /** Optional per-day model breakdown for stacked bars and legend. */
  breakdown?: DailyModelBreakdown;
}) {
  const plot = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<{ index: number; x: number } | null>(null);
  const [hiddenModels, setHiddenModels] = useState<ReadonlySet<string>>(() => new Set());
  const [hoveredModel, setHoveredModel] = useState<string | null>(null);

  const models = breakdown?.models ?? [];
  const hasModels = models.length > 0;
  const visibleModels = models.filter((model) => !hiddenModels.has(model.key));
  const totalOfVisible = visibleModels.reduce((sum, model) => sum + model.total, 0);

  const dayValue = (point: DayPoint): number | undefined => {
    if (hasModels && hiddenModels.size > 0) {
      const map = breakdown?.byDay.get(point.day);
      if (!map) return 0;
      let sum = 0;
      for (const model of visibleModels) sum += map.get(model.key) ?? 0;
      return sum;
    }
    return metric === "turns" ? point.turns : metric === "tokens" ? point.tokens : point.cost;
  };
  const values = points.map(dayValue);
  const peak = Math.max(0, ...values.map((one) => one ?? 0));
  const shown = active ? points[active.index] : undefined;
  const shownSegments = (() => {
    if (!shown || !hasModels) return [];
    const map = breakdown?.rawByDay.get(shown.day);
    if (!map) return [];
    const contributors = visibleModels.flatMap((model) =>
      model.key === OTHER_MODEL_KEY ? (breakdown?.overflow ?? []) : [model],
    );
    return contributors
      .flatMap((model) => {
        const amount = map.get(model.key) ?? 0;
        return amount > 0 ? [{ model, amount }] : [];
      })
      .sort((a, b) => b.amount - a.amount);
  })();

  const tipRows = shownSegments.length > 7 ? shownSegments.slice(0, 6) : shownSegments;
  const remaining = shownSegments.slice(tipRows.length);
  const tip = useRef<HTMLDivElement>(null);
  const [tipWidth, setTipWidth] = useState(96);
  const [plotWidth, setPlotWidth] = useState(0);

  const pick = (index: number, width?: number) => {
    const measured = width ?? plot.current?.getBoundingClientRect().width ?? 0;
    const centre = measured ? ((index + 0.5) / points.length) * measured : 0;
    setPlotWidth((prev) => (prev === measured ? prev : measured));
    setActive((prev) => (prev?.index === index && prev.x === centre ? prev : { index, x: centre }));
  };

  useLayoutEffect(() => {
    const width = tip.current?.offsetWidth;
    if (width && width !== tipWidth) setTipWidth(width);
  });
  // The tip sits inside the plot beside the line, on whichever side has room,
  // so it never covers the hovered bar, the measure switch above, or the edges.
  const tipLeft = active
    ? active.x + 8 + tipWidth <= plotWidth
      ? active.x + 8
      : Math.max(active.x - 8 - tipWidth, 0)
    : 0;

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!points.length) return;
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (step === undefined && event.key !== "Home" && event.key !== "End" && event.key !== "Escape") return;
    event.preventDefault();
    if (event.key === "Escape") {
      setActive(null);
      return;
    }
    const from = active?.index ?? (step && step > 0 ? -1 : points.length);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? points.length - 1
          : Math.min(Math.max(from + (step ?? 0), 0), points.length - 1);
    pick(next);
  };

  const toggleModel = (key: string) =>
    setHiddenModels((was) => {
      const next = new Set(was);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <div className="flex flex-col gap-3 px-4 py-4">
      <div className="flex min-h-8 flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 text-callout text-fg-muted">
          {shown ? (
            <span className="tabular">
              <span className="font-medium text-fg">{shortDay(shown.day)}</span> ·{" "}
              {metric === "cost" ? "cost" : metric === "tokens" ? "tokens" : "turns"}{" "}
              {values[active!.index] === undefined ? "unknown" : format(values[active!.index])}
            </span>
          ) : (
            <span>
              {count(points.length, "day")} · peak {format(peak)}
              {metric === "cost" ? "" : ` ${metric}`}
            </span>
          )}
          {metric === "tokens" && <span className="text-caption"> · Fresh input + output</span>}
        </span>
        <Choice<DailyMetric>
          label="Daily measure"
          value={metric}
          options={DAILY_METRICS}
          onChange={onMetric}
        />
      </div>
      <div
        ref={plot}
        role="group"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: one tab stop for the whole plot, walked with the arrow keys
        tabIndex={0}
        aria-label={`Daily ${metric}, ${points.length} days; use the arrow keys for a day`}
        onKeyDown={onKey}
        onPointerMove={(event) => {
          if (!points.length) return;
          const box = event.currentTarget.getBoundingClientRect();
          const share = (event.clientX - box.left) / box.width;
          const index = Math.min(Math.max(Math.floor(share * points.length), 0), points.length - 1);
          pick(index, box.width);
        }}
        onPointerLeave={() => setActive(null)}
        onBlur={() => setActive(null)}
        className="relative flex h-44 items-end gap-px rounded-sm outline-none"
      >
        {active && shown && (
          <div
            aria-hidden
            className="pointer-events-none absolute top-0 bottom-0 z-10 w-px bg-border-strong"
            style={{ left: active.x }}
          />
        )}
        {points.map((point, index) => {
          const one = values[index];
          const height = peak > 0 && one !== undefined ? Math.max(one > 0 ? 2 : 0, (one / peak) * 100) : 0;
          const dayModels = hasModels ? breakdown?.byDay.get(point.day) : undefined;
          const parts =
            height > 0 && dayModels
              ? visibleModels.flatMap((model) => {
                  const amount = dayModels.get(model.key) ?? 0;
                  return amount > 0 ? [{ key: model.key, amount }] : [];
                })
              : [];
          const isLit = active?.index === index;
          return (
            <div key={point.day} className="flex h-full min-w-0 flex-1 items-end justify-center">
              {height > 0 && parts.length > 0 ? (
                <div
                  className="flex w-full flex-col-reverse gap-px overflow-hidden rounded-xs"
                  style={{ height: `${height}%` }}
                >
                  {parts.map((part) => {
                    const dimmed =
                      (hoveredModel !== null && hoveredModel !== part.key) || (active !== null && !isLit);
                    return (
                      <span
                        key={part.key}
                        className="block min-h-[2px] w-full"
                        style={{
                          flexGrow: part.amount,
                          background: modelColor(part.key),
                          opacity: dimmed ? 0.35 : 1,
                        }}
                      />
                    );
                  })}
                </div>
              ) : (
                <span
                  className={cx(
                    "block w-full rounded-xs",
                    // A day with nothing recorded keeps a 1px foot, so the gap reads as a day.
                    height > 0
                      ? isLit
                        ? "bg-accent"
                        : "bg-accent/65"
                      : isLit
                        ? "bg-fg-muted/40"
                        : "bg-fg-muted/15",
                  )}
                  style={{ height: height > 0 ? `${height}%` : 2 }}
                />
              )}
            </div>
          );
        })}
        {active && shown && (
          <div
            ref={tip}
            className="pointer-events-none absolute top-0 z-20 max-w-full rounded-lg bg-surface-3 px-2 py-1 whitespace-nowrap text-caption shadow-2"
            style={{ left: tipLeft }}
          >
            <div className="flex items-baseline justify-between gap-3">
              <span className="font-medium text-fg tabular">{shortDay(shown.day)}</span>
              <span className="text-fg-muted tabular">
                {values[active.index] === undefined ? "unknown" : format(values[active.index])}
              </span>
            </div>
            {shownSegments.length > 0 ? (
              <div className="mt-1 flex flex-col gap-0.5">
                {tipRows.map((segment) => (
                  <div key={segment.model.key} className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-1.5 text-fg-muted">
                      <span
                        aria-hidden
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ background: modelColor(segment.model.key) }}
                      />
                      <span className="truncate">{segment.model.label}</span>
                    </span>
                    <span className="text-fg tabular">{format(segment.amount)}</span>
                  </div>
                ))}
                {remaining.length > 0 && (
                  <div className="flex justify-between gap-3 text-fg-muted">
                    <span>{remaining.length} more</span>
                    <span className="tabular">
                      {format(remaining.reduce((sum, item) => sum + item.amount, 0))}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <span className="block text-fg-muted">{count(shown.turns, "turn")}</span>
            )}
          </div>
        )}
      </div>
      <div className="flex items-center justify-between text-caption text-fg-muted tabular">
        <span>{points[0] ? shortDay(points[0].day) : ""}</span>
        <span>{points.length ? shortDay(points[Math.floor((points.length - 1) / 2)]!.day) : ""}</span>
        <span>{points.length ? shortDay(points[points.length - 1]!.day) : ""}</span>
      </div>
      {models.length > 0 && (
        <div className="flex flex-wrap gap-2 border-border border-t pt-3">
          {hiddenModels.size > 0 && (
            <button
              type="button"
              className="text-caption text-accent"
              onClick={() => setHiddenModels(new Set())}
            >
              Show all
            </button>
          )}
          {models.map((model) => {
            const off = hiddenModels.has(model.key);
            return (
              <Tooltip
                key={model.key}
                label={
                  off
                    ? `Show ${model.label} again`
                    : `${model.label}: ${format(model.total)} (${percentLabel(model.total, totalOfVisible)}). Click to toggle`
                }
              >
                <Pill
                  size="sm"
                  type="button"
                  aria-pressed={!off}
                  onClick={() => toggleModel(model.key)}
                  onPointerEnter={() => setHoveredModel(model.key)}
                  onPointerLeave={() => setHoveredModel(null)}
                  onFocus={() => setHoveredModel(model.key)}
                  onBlur={() => setHoveredModel(null)}
                  className={cx(
                    "min-w-0 max-w-full text-caption",
                    off ? "text-fg-faint line-through" : "text-fg-muted hover:text-fg",
                  )}
                >
                  <span
                    aria-hidden
                    className="size-2 shrink-0 rounded-xs"
                    style={{ background: modelColor(model.key), opacity: off ? 0.35 : 1 }}
                  />
                  <span className="truncate">{model.label}</span>
                  <span className="tabular text-fg">{format(model.total)}</span>
                  {!off && <span className="tabular">{percentLabel(model.total, totalOfVisible)}</span>}
                </Pill>
              </Tooltip>
            );
          })}
          {!!breakdown?.overflow.length && (
            <details className="basis-full text-caption text-fg-muted">
              <summary className="w-fit cursor-pointer hover:text-fg">
                {count(breakdown.overflow.length, "model")} in Other
              </summary>
              <div className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1">
                {breakdown.overflow.map((model) => (
                  <div key={model.key} className="flex justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-xs"
                        style={{ background: modelColor(model.key) }}
                      />
                      <span className="truncate">{model.label}</span>
                    </span>
                    <span className="tabular text-fg">{format(model.total)}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- cost share

/** One harness's part of the period's cost, for the stacked bar and its legend. */
export interface HarnessShare {
  key: string;
  /** The harness's display name. */
  label: string;
  usd: number;
  /** Part of it is a list-price estimate, not a reported number. */
  estimated: boolean;
}

/** Shades of the one accent, as the composer's context bar does: rank, not a new palette. */
export function shareShade(index: number): string {
  if (index === 0) return "var(--rc-accent)";
  if (index === 1) return "color-mix(in srgb, var(--rc-accent) 72%, transparent)";
  if (index === 2) return "color-mix(in srgb, var(--rc-accent) 50%, transparent)";
  if (index === 3) return "color-mix(in srgb, var(--rc-accent) 34%, transparent)";
  if (index === 4) return "var(--rc-text-muted)";
  return "color-mix(in srgb, var(--rc-text-muted) 55%, transparent)";
}

const percentLabel = (part: number, whole: number): string =>
  whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—";

const shareSentence = (share: HarnessShare, total: number, formatCost: (usd: number) => string) =>
  `${share.label}: ${share.estimated ? "≈" : ""}${formatCost(share.usd)}, ${percentLabel(share.usd, total)} of the period${
    share.estimated ? ", partly a list-price estimate" : ""
  }`;

/**
 * One bar split by harness, and a legend that both names the parts and picks
 * which of them the bar and the table show. A hidden harness leaves the bar and
 * its rows step back, so a comparison can be made by elimination.
 */
export function CostShare({
  shares,
  hidden,
  onToggle,
  hovered,
  onHover,
  formatCost,
}: {
  shares: HarnessShare[];
  hidden: ReadonlySet<string>;
  onToggle: (key: string) => void;
  hovered: string | null;
  onHover: (key: string | null) => void;
  formatCost: (usd: number) => string;
}) {
  const rank = new Map(shares.map((share, index) => [share.key, index]));
  const shown = shares.filter((share) => !hidden.has(share.key));
  const total = shown.reduce((sum, share) => sum + share.usd, 0);
  return (
    <div className="flex flex-col gap-3 px-4 py-4">
      <div
        role="img"
        aria-label={shown
          .map((share) => `${share.label} ${formatCost(share.usd)}, ${percentLabel(share.usd, total)}`)
          .join("; ")}
        className="flex h-2.5 gap-px overflow-hidden rounded-full bg-fill-subtle"
      >
        {shown.map((share) => (
          <Tooltip key={share.key} label={shareSentence(share, total, formatCost)}>
            <span
              onPointerEnter={() => onHover(share.key)}
              onPointerLeave={() => onHover(null)}
              className="h-full first:rounded-l-full last:rounded-r-full"
              style={{
                width: `${total > 0 ? (share.usd / total) * 100 : 0}%`,
                background: shareShade(rank.get(share.key) ?? 0),
                opacity: hovered && hovered !== share.key ? 0.45 : 1,
              }}
            />
          </Tooltip>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {shares.map((share) => {
          const off = hidden.has(share.key);
          return (
            <Tooltip
              key={share.key}
              label={
                off
                  ? `Show ${share.label} again`
                  : `${shareSentence(share, total, formatCost)}. Click to hide it from the bar`
              }
            >
              <button
                type="button"
                aria-pressed={!off}
                onClick={() => onToggle(share.key)}
                onPointerEnter={() => onHover(share.key)}
                onPointerLeave={() => onHover(null)}
                onFocus={() => onHover(share.key)}
                onBlur={() => onHover(null)}
                className={cx(
                  "flex min-w-0 items-center gap-1.5 rounded-sm text-caption",
                  off ? "text-fg-faint line-through" : "text-fg-muted hover:text-fg",
                )}
              >
                <span
                  aria-hidden
                  className="size-2 shrink-0 rounded-xs"
                  style={{ background: shareShade(rank.get(share.key) ?? 0), opacity: off ? 0.4 : 1 }}
                />
                <span className="truncate">{share.label}</span>
                <span className="tabular">{formatCost(share.usd)}</span>
                <span className="text-fg-muted tabular">{percentLabel(share.usd, total)}</span>
              </button>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- the glide

/**
 * A container whose direct `[data-glide]` rows glide to their new place when
 * `key` changes (the period switch reorders the table). A row's first position
 * is its own, so opening the page never animates; only `transform` moves.
 */
export function useGlide<T extends HTMLElement>(key: string) {
  const box = useRef<T>(null);
  const last = useRef(new Map<string, number>());
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is the reorder that moves the rows
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const seen = new Set<string>();
    const rows = [...element.querySelectorAll<HTMLElement>("[data-glide]")];
    for (const row of rows) {
      const id = row.dataset.glide ?? "";
      seen.add(id);
      const top = row.getBoundingClientRect().top;
      const was = last.current.get(id);
      last.current.set(id, top);
      if (was === undefined || Math.abs(was - top) < 1) continue;
      row.style.transition = "none";
      row.style.transform = `translateY(${was - top}px)`;
      requestAnimationFrame(() => {
        row.style.transition = "transform 240ms var(--ease-snappy)";
        row.style.transform = "";
      });
    }
    for (const id of [...last.current.keys()]) {
      if (!seen.has(id)) last.current.delete(id);
    }
  }, [key]);
  return box;
}

/** A one-line placeholder where a chart will be, at the size the chart takes. */
export function ChartSkeleton({ children }: { children?: ReactNode }) {
  return (
    <div role="status" aria-label="Loading" className="flex flex-col gap-3 px-4 py-4">
      {children ?? <div className="rc-skeleton h-32 w-full" />}
    </div>
  );
}
