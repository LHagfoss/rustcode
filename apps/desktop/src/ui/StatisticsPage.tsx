// Settings › Statistics: what the data stores recorded of every turn, by
// harness and model and by thread (`_rustcode/data/usage`, docs/data-store.md):
// this computer's and, under "All machines", each connected machine's added up.
// A thread's total includes the threads it started, so a parent shows the work
// it delegated without the same tokens being counted twice. A count a harness
// never reported stays blank. Every turn has a cost: the USD its harness
// reported, or what the engine worked out (ADR 0016). Pressing the Cost tile's
// value shows the parts, and ≈ marks a number that is partly or wholly worked
// out. Input is the fresh part: cached tokens are shown on their own.
//
// The page is read in one period at a time (`state/period.ts`): the totals at
// the top are one report for the period and one for the period before, the day
// read covers both so the daily chart has its days, and the
// breakdown's bar and table share the model rows.

import { Popover, Tabs } from "radix-ui";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { parseUsageReport, type UsageReport, type UsageRow, type UsageTotals } from "../acp/rustcode";
import { type Harness, Method } from "../acp/types";
import { modelTitle } from "../lib/modelNames";
import { count } from "../lib/plural";
import { coverageLine, type MachineScope, mergeUsageReports, scopeHosts } from "../state/fleetUsage";
import { useMachines } from "../state/machines";
import {
  dailyModelBreakdown,
  dailySeries,
  previousRows,
  rangeDays,
  STATS_PERIODS,
  type StatsPeriod,
  statsRange,
  sumRows,
  trend,
  utcOffsetMinutes,
} from "../state/period";
import { type CostTotals, costOfRows, formatCost, isApproximate, PRICE_DATE } from "../state/pricing";
import {
  freshInput,
  type HarnessTotal,
  harnessTotals,
  type ThreadReport,
  type ThreadTotal,
  threadReport,
  usedTokens,
} from "../state/statistics";
import { useApp } from "../state/store";
import { formatTokens as compactTokens } from "../state/thread";
import { formatDuration } from "../state/threadFormat";
import { useHiddenModels } from "../state/usagePrefs";
import { ActivityProfile } from "./ActivityProfile";
import { costExact, costNote, costParts, costValue, exact, exactUsd, tokensLabel } from "./costText";
import { useDelivery } from "./DeliveryComparison";
import { HarnessIcon } from "./HarnessIcon";
import { ChevronDown, ChevronRight, RefreshCw } from "./icons";
import { ModelEffortComparison } from "./ModelEffortComparison";
import { cx, Skeleton, Spinner, Tooltip } from "./primitives";
import { QuotaComparison, useQuotaComparison } from "./QuotaComparison";
import {
  ChartSkeleton,
  CostShare,
  DailyChart,
  type DailyMetric,
  type HarnessShare,
  TrendPill,
  trendSentence,
} from "./StatisticsCharts";
import { Action, Chip, fieldClass, Group, Loading, Row, Select, useEngineData } from "./settingsKit";
import { ThreadTurnDetails } from "./ThreadTurnDetails";
import { TITLEBAR_HEIGHT } from "./Titlebar";
import { modelName, UsageTable } from "./UsageTable";

/** How many top-level threads the page draws per page. */
const THREAD_LIMIT = 25;

const DEFAULT_PERIOD: StatsPeriod = "30d";

/** The cost of a set of rows, each row's reported number or its estimate. */
const costsOf = costOfRows;

/** A row's best known cost, or -1 so an unknown row ranks after every known one. */
const rankOf = (cost: CostTotals | undefined): number => cost?.usd ?? -1;

const hasCostToReview = (cost: CostTotals): boolean => cost.usd !== 0 || cost.unknownTurns > 0;

/** Harnesses and their models by cost, costliest first: the bar and the table share this order. */
function rankGroups(groups: HarnessTotal[], costs: Map<string, CostTotals>): HarnessTotal[] {
  return groups
    .filter((group) => hasCostToReview(group.cost))
    .map((group) => ({
      ...group,
      models: group.models
        .filter((model) => hasCostToReview(model.cost))
        .sort(
          (one, other) =>
            rankOf(other.cost) - rankOf(one.cost) ||
            usedTokens(other.totals) - usedTokens(one.totals) ||
            one.model.localeCompare(other.model),
        ),
    }))
    .sort(
      (one, other) =>
        rankOf(costs.get(other.harness)) - rankOf(costs.get(one.harness)) ||
        usedTokens(other.totals) - usedTokens(one.totals) ||
        one.harness.localeCompare(other.harness),
    );
}

/** Each machine's report as one, for "All machines" (`state/fleetUsage.ts`). */
const combineReports = (
  parts: { host: string; data: UsageReport }[],
  missing: { host: string; reason: string }[],
): UsageReport =>
  mergeUsageReports(
    parts.map(({ host, data }) => ({ host, report: data })),
    missing,
  );

/** The period's models by harness, the cost of each harness, and its models ordered by cost. */
function useUsage(rows: UsageRow[] | undefined) {
  return useMemo(() => {
    const groups = harnessTotals(rows ?? []);
    const costs = new Map<string, CostTotals>();
    for (const group of groups) {
      costs.set(group.harness, group.cost);
    }
    return { groups, costs, total: costsOf(rows ?? []), ranked: rankGroups(groups, costs) };
  }, [rows]);
}

export function StatisticsPage() {
  const [period, setPeriod] = useState<StatsPeriod>(DEFAULT_PERIOD);
  const [metric, setMetric] = useState<DailyMetric>("turns");
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [hiddenModels, setHiddenModels] = useHiddenModels();
  const [hovered, setHovered] = useState<string | null>(null);
  const landing = useApp((s) => s.settingsLanding);
  const [tab, setTab] = useState("Overview");
  useEffect(() => {
    if (landing?.section === "statistics") {
      setTab(
        landing.title === "Threads"
          ? "Threads"
          : landing.title === "Lifetime activity"
            ? "Activity"
            : "Overview",
      );
    }
  }, [landing]);
  const [refreshing, setRefreshing] = useState(false);
  const range = useMemo(() => statsRange(period, new Date()), [period]);
  // Every connected machine's store by default: a thread run on a server
  // records its turns there, not here.
  const [scope, setScope] = useState<MachineScope>("all");
  const connected = useApp((s) => s.connectedHosts);
  const machineNames = useApp((s) => s.machineNames);
  const paired = useMachines((s) => s.machines);
  const hosts = useMemo(() => scopeHosts(scope, connected), [scope, connected]);
  const fleet = { hosts, combine: combineReports };
  const offset = utcOffsetMinutes();

  // The period, and the same-length period before it, each read on its own so
  // their totals are the store's own sums rather than a page slicing.
  const current = useEngineData(
    Method.dataUsage,
    parseUsageReport,
    { groupBy: "model", utcOffsetMinutes: offset, ...(range.since ? { since: range.since } : {}) },
    fleet,
  );
  const before = useEngineData(
    Method.dataUsage,
    parseUsageReport,
    {
      groupBy: "model",
      utcOffsetMinutes: offset,
      ...(range.previousSince ? { since: range.previousSince } : {}),
    },
    { skip: period === "all", ...fleet },
  );
  // One day read covers both periods: the daily chart draws
  // the current period's days, and the previous period's days count for its
  // change. "All" asks for every day the store recorded.
  const days = useEngineData(
    Method.dataUsage,
    parseUsageReport,
    {
      groupBy: "day",
      utcOffsetMinutes: offset,
      ...(range.previousSince ? { since: range.previousSince } : {}),
    },
    fleet,
  );
  const dayModels = useEngineData(
    Method.dataUsage,
    parseUsageReport,
    {
      groupBy: "day_model",
      utcOffsetMinutes: offset,
      ...(range.since ? { since: range.since } : {}),
    },
    fleet,
  );
  const models = useEngineData(
    Method.dataUsage,
    parseUsageReport,
    { groupBy: "model" },
    { ...fleet, skip: tab !== "Activity" },
  );
  const [showQuota, setShowQuota] = useState(false);
  const quota = useQuotaComparison(hosts, range.since, offset, tab !== "Compare" || !showQuota);
  const [grouping, setGrouping] = useState("model_effort");
  const comparison = useEngineData<UsageReport>(
    Method.dataUsage,
    (value) => ({ ...parseUsageReport(value), received: [{ host: "", at: Date.now() }] }),
    {
      groupBy: grouping,
      sections: ["tokens"],
      utcOffsetMinutes: offset,
      ...(range.since ? { since: range.since } : {}),
    },
    { ...fleet, skip: tab !== "Compare" },
  );
  const modelRows = useMemo(
    () =>
      harnessTotals(models.data?.rows ?? []).flatMap((group) =>
        group.models.map((m) => ({
          id: JSON.stringify([group.harness, m.model]),
          title: m.model ? modelName(m.model) : "Unknown model",
          model: m.model,
          harness: group.harness,
          total: m.totals,
          cost: m.cost,
        })),
      ),
    [models.data],
  );
  const threads = useEngineData(Method.dataUsage, parseUsageReport, { groupBy: "thread" }, fleet);
  const lifetime = useEngineData(
    Method.dataUsage,
    parseUsageReport,
    { groupBy: "day", utcOffsetMinutes: offset },
    fleet,
  );

  const scopeMachines = useMemo(
    () =>
      (scope === "all" ? paired.map((machine) => machine.id) : [scope]).filter(
        (host): host is string => !!host,
      ),
    [scope, paired],
  );
  const [metrics, setMetrics] = useState<"Summary" | "Tokens" | "Delivery">("Summary");
  const delivery = useDelivery(
    hosts,
    scopeMachines,
    machineNames,
    range.since,
    offset,
    tab !== "Compare" || metrics !== "Delivery",
  );
  const report =
    tab === "Activity"
      ? lifetime.data
      : tab === "Threads"
        ? threads.data
        : tab === "Compare"
          ? comparison.data
          : current.data;
  const coverage =
    tab === "Compare" && metrics === "Delivery"
      ? delivery.coverage
      : coverageLine({
          covered: report?.coverage?.covered ?? hosts,
          missing: report?.coverage?.missing ?? [],
          paired: scopeMachines,
          name: (host) => machineNames[host] ?? host,
        });

  const sessions = useApp((s) => s.sessions);
  const sessionsCapped = useApp((s) => s.sessionsCapped);
  const links = useApp((s) => s.links.links);
  const harnesses = useApp((s) => s.harnesses?.harnesses);
  const names = useMemo(() => harnessNames(harnesses), [harnesses]);

  const usage = useUsage(current.data?.rows);
  const beforeRows = useMemo(() => {
    if (period === "all" || !before.data) return undefined;
    return previousRows(before.data.rows, current.data?.rows ?? []);
  }, [period, before.data, current.data?.rows]);
  // The comparison period's cost is priced from the rows it had on its own.
  const beforeCostTotals = useMemo(() => (beforeRows ? costsOf(beforeRows) : undefined), [beforeRows]);

  const rolled = useMemo(
    () => (threads.data ? threadReport(threads.data, sessions, links, sessionsCapped) : null),
    [threads.data, sessions, links, sessionsCapped],
  );
  const currentDays = useMemo(
    () => (range.days ? rangeDays(range.since, range.days) : []),
    [range.since, range.days],
  );
  const points = useMemo(() => {
    const rows = days.data?.rows ?? [];
    return dailySeries(rows, currentDays);
  }, [days.data?.rows, currentDays]);
  const modelBreakdown = useMemo(() => {
    const rows = dayModels.data?.rows;
    if (!rows?.length || dayModels.data?.truncated) return undefined;
    return dailyModelBreakdown(rows, currentDays, metric, modelTitle);
  }, [dayModels.data, currentDays, metric]);
  const beforePoints = useMemo(() => {
    if (!range.days || !range.previousSince) return [];
    const rows = (days.data?.rows ?? []).filter(
      (row) => row.day !== undefined && row.day < range.since! && row.day >= range.previousSince!,
    );
    return dailySeries(rows, rangeDays(range.previousSince, range.days));
  }, [days.data?.rows, range.days, range.since, range.previousSince]);

  const error = current.error ?? days.error ?? threads.error;
  const compare =
    period === "all"
      ? "all time"
      : period === "today"
        ? "against yesterday"
        : `against the ${range.days} days before`;

  const refresh = async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        current.reload(),
        before.reload(),
        days.reload(),
        dayModels.reload(),
        threads.reload(),
        lifetime.reload(),
        models.reload(),
        comparison.reload(),
        quota.reload(),
        delivery.reload(),
      ]);
    } finally {
      setRefreshing(false);
    }
  };

  const blocked = current.error;
  if (!current.data && blocked) return <Loading error={blocked} onRetry={() => void refresh()} />;
  if (!current.data) return <StatisticsSkeleton />;

  // Only a store with neither turns nor threads is empty: a period with nothing
  // in it still shows its tiles at zero, with the daily card saying so.
  if (threads.data && !usage.groups.length && !rolled?.threads.length) {
    return <NothingRecorded refresh={refresh} refreshing={refreshing} error={error} />;
  }

  const totals = sumRows(current.data.rows);
  const previousTotals = beforeRows ? sumRows(beforeRows) : undefined;
  // A period that recorded no turns spent nothing: its zero is a number, not a
  // blank, so the tile can say "up" instead of falling back to the comparison.
  const previousEmpty = previousTotals?.turns === 0;
  const beforeCost = previousEmpty ? 0 : beforeCostTotals?.usd;
  const beforeTokens = previousEmpty ? 0 : previousTotals ? used(previousTotals) : undefined;

  const activeDays = points.filter((point) => point.turns > 0).length;
  const beforeActiveDays = beforePoints.filter((point) => point.turns > 0).length;
  const change = (now?: number, was?: number) => (period === "all" ? undefined : trend(now, was));
  return (
    <Tabs.Root value={tab} onValueChange={setTab}>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-border border-b">
        <Tabs.List aria-label="Statistics views" className="flex items-center gap-5">
          {["Overview", "Compare", "Activity", "Threads"].map((name) => (
            <Tabs.Trigger
              key={name}
              value={name}
              className={cx(
                "border-b py-3 font-medium text-body",
                tab === name ? "border-accent text-fg" : "border-transparent text-fg-muted hover:text-fg",
              )}
            >
              {name}
            </Tabs.Trigger>
          ))}
        </Tabs.List>
        <div className="flex min-w-0 flex-wrap items-center gap-2 py-1">
          {(connected.length > 0 || paired.length > 0) && (
            <Select
              label="Machines"
              value={connected.includes(scope) || scope === "" ? scope : "all"}
              options={[
                { value: "all", label: "All machines" },
                { value: "", label: "This computer" },
                ...connected.map((host) => ({ value: host, label: machineNames[host] ?? host })),
              ]}
              onChange={setScope}
            />
          )}
          {(tab === "Overview" || tab === "Compare") && (
            <Select
              label="Period"
              value={period}
              options={STATS_PERIODS.map(({ value, label }) => ({
                value,
                label: value === "all" ? "All time" : label,
              }))}
              onChange={(value) => setPeriod(value as StatsPeriod)}
            />
          )}
          <Tooltip label="Refresh statistics">
            <button
              type="button"
              aria-label="Refresh statistics"
              disabled={refreshing}
              onClick={() => void refresh()}
              className="grid size-7 place-items-center rounded-full text-fg-muted hover:bg-fill hover:text-fg"
            >
              {refreshing ? <Spinner size={14} /> : <RefreshCw size={14} />}
            </button>
          </Tooltip>
        </div>
      </div>
      {coverage && <p className="mb-4 text-caption text-fg-muted">{coverage}</p>}
      <Tabs.Content value="Overview">
        <section className="@container mb-5 scroll-mt-5" data-setting="Totals">
          <div className="grid grid-cols-2 gap-4 rounded-xl bg-surface px-5 py-4 @min-[560px]:grid-cols-4">
            <Measure
              label="Cost"
              value={costValue(usage.total)}
              detail={costExact(usage.total)}
              trend={change(usage.total.usd, beforeCost)}
              compare={compare}
              breakdown={<CostBreakdown cost={usage.total} />}
            />
            <Measure
              label="Tokens"
              value={tokensLabel(used(totals))}
              detail={`${exact(used(totals)) ?? "Unknown"} · ${tokensLabel(freshInput(totals))} fresh · ${tokensLabel(totals.output)} out · ${tokensLabel(totals.cached)} cached`}
              trend={change(used(totals), beforeTokens)}
              compare={compare}
            />
            <Measure
              label="Turns"
              value={totals.turns.toLocaleString()}
              detail={
                totals.turnsWithoutAnyTokens
                  ? `${count(totals.turnsWithoutAnyTokens, "turn")} with missing counts`
                  : "Total turns"
              }
              trend={change(totals.turns, previousTotals?.turns)}
              compare={compare}
            />
            <Measure
              label="Active days"
              value={String(activeDays)}
              detail={
                period === "all"
                  ? `${count(points.length, "day")} recorded`
                  : `Of ${count(range.days, "day")}`
              }
              trend={change(activeDays, period === "all" ? undefined : beforeActiveDays)}
              compare={compare}
            />
          </div>
          {(current.data.truncated || error || days.error) && (
            <div className="mt-2 space-y-1 px-1 text-caption text-warning">
              {current.data.truncated && (
                <span className="block">
                  The harness and model read stopped at 1,000 groups; these totals cover only what it
                  returned.
                </span>
              )}
              {error && <span className="block">Could not refresh: {error}</span>}
              {days.error && <span className="block">Could not read turns per day: {days.error}</span>}
            </div>
          )}
        </section>

        <Group
          title="Daily activity"
          action={
            days.data?.truncated ? (
              <Tooltip label="The day read stopped at its row cap, so the earliest days may be missing">
                <span>
                  <Chip tone="warn">Day read capped</Chip>
                </span>
              </Tooltip>
            ) : dayModels.data?.truncated || dayModels.error ? (
              <Chip tone="warn">Model breakdown unavailable</Chip>
            ) : undefined
          }
        >
          {!days.data ? (
            <ChartSkeleton />
          ) : points.some((point) => point.turns > 0) ? (
            <DailyChart
              key={JSON.stringify([scope, period, metric])}
              points={points}
              metric={metric}
              onMetric={setMetric}
              breakdown={modelBreakdown}
              format={(value) =>
                metric === "cost"
                  ? value === undefined
                    ? "unknown"
                    : formatCost(value)
                  : value === undefined
                    ? "—"
                    : metric === "tokens"
                      ? compactTokens(value)
                      : String(value)
              }
            />
          ) : (
            <Row
              title="Nothing recorded in this period"
              subtitle="Pick a longer period, or run a turn and it lands here."
            >
              {period !== "all" && <Action onClick={() => setPeriod("all")}>Show all time</Action>}
            </Row>
          )}
        </Group>

        {usage.groups.length > 0 && (
          <Group title="Cost by harness and model">
            {usage.ranked.some((group) => rankOf(usage.costs.get(group.harness)) > 0) ? (
              <div className="border-border border-b">
                <CostShare
                  shares={sharesOf(usage.ranked, usage.costs, names)}
                  hidden={hidden}
                  onToggle={(key) =>
                    setHidden((was) => {
                      const next = new Set(was);
                      if (next.has(key)) next.delete(key);
                      else next.add(key);
                      return next;
                    })
                  }
                  hovered={hovered}
                  onHover={setHovered}
                  formatCost={formatCost}
                />
              </div>
            ) : null}
            {usage.ranked.length > 0 ? (
              <UsageTable
                groups={usage.ranked}
                names={names}
                costs={usage.costs}
                hovered={hovered}
                onHover={setHovered}
                hidden={hiddenModels}
                onHidden={setHiddenModels}
              />
            ) : (
              <Row title="No spend in this period" />
            )}
          </Group>
        )}

        <div className="mt-2 max-w-[70ch] px-1 text-caption text-fg-muted">
          <UsageFootnote totals={totals} cost={usage.total} period={period === "all" ? undefined : compare} />
        </div>
      </Tabs.Content>
      <Tabs.Content value="Compare">
        <div className="mb-4 flex items-center gap-2 text-caption text-fg-muted">
          Group by
          <Select
            label="Comparison grouping"
            value={grouping}
            options={[
              { value: "model_effort", label: "Model and effort" },
              { value: "account", label: "Account" },
              { value: "project", label: "Project" },
              { value: "machine", label: "Recorded machine" },
            ]}
            onChange={(value) => {
              setGrouping(value);
              if (metrics === "Delivery") setMetrics("Summary");
            }}
          />
          <Action quiet size="sm" onClick={() => setShowQuota(!showQuota)}>
            {showQuota ? "Hide quota" : "Show quota"}
          </Action>
        </div>
        {showQuota && (
          <div className="mb-4">
            <QuotaComparison
              result={quota}
              names={machineNames}
              paired={scopeMachines}
              since={range.since}
              offset={offset}
            />
          </div>
        )}
        {comparison.data ? (
          <ModelEffortComparison
            delivery={delivery}
            view={metrics}
            setView={setMetrics}
            report={comparison.data}
            names={names}
            machineNames={machineNames}
            exportContext={{
              period,
              since: range.since,
              utcOffsetMinutes: offset,
              scope:
                scope === "all"
                  ? "All machines"
                  : hosts[0]
                    ? (machineNames[hosts[0]] ?? hosts[0])
                    : "This computer",
              coverage,
            }}
          />
        ) : (
          <Loading error={comparison.error} onRetry={() => void comparison.reload()} />
        )}
        {comparison.data && comparison.error && (
          <p className="text-caption text-warning">Could not refresh comparison: {comparison.error}</p>
        )}
      </Tabs.Content>
      <Tabs.Content value="Activity">
        {models.data ? (
          <UsageRanking entries={modelRows} names={names} />
        ) : (
          <Loading error={models.error} onRetry={() => void models.reload()} />
        )}
        {models.data?.truncated && (
          <p className="text-caption text-warning">Only the first 1,000 model groups are included.</p>
        )}
        {models.data?.coverage?.missing.some(
          (gap) => !lifetime.data?.coverage?.missing.some((other) => other.host === gap.host),
        ) ? (
          <p className="text-caption text-warning">Some machines could not report model usage.</p>
        ) : null}
        <ActivityProfile report={lifetime.data} error={lifetime.error} />
      </Tabs.Content>
      <Tabs.Content value="Threads">
        {rolled ? (
          <UsageRanking entries={rolled.threads} report={rolled} names={names} />
        ) : (
          <Loading error={threads.error} onRetry={() => void threads.reload()} />
        )}
      </Tabs.Content>
    </Tabs.Root>
  );
}

function Measure({
  label,
  value,
  detail,
  trend: delta,
  compare,
  breakdown,
}: {
  label: string;
  value: string;
  detail: string;
  trend: ReturnType<typeof trend>;
  compare: string;
  breakdown?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className="mb-1 flex flex-wrap items-center gap-2 text-callout text-fg-muted">
        {label}
        {delta && delta.percent !== undefined && <TrendPill trend={delta} compare={compare} />}
      </div>
      <Tooltip
        label={delta && delta.percent === undefined ? `${detail} · ${trendSentence(delta, compare)}` : detail}
      >
        <div className="w-fit font-semibold text-title text-fg tabular">
          {breakdown ? (
            <Popover.Root>
              <Popover.Trigger
                aria-label={`Show cost breakdown for ${value}`}
                className="flex items-center gap-1"
              >
                {value}
                <ChevronDown size={14} className="text-fg-muted" />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  align="start"
                  sideOffset={6}
                  collisionPadding={12}
                  aria-label="Cost breakdown"
                  className="elevated z-50 w-[min(340px,90vw)] p-3 outline-none"
                >
                  {breakdown}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          ) : (
            value
          )}
        </div>
      </Tooltip>
    </div>
  );
}

function harnessNames(harnesses: Harness[] | undefined): Map<string, string> {
  return new Map((harnesses ?? []).map((harness) => [harness.id, harness.name]));
}

/** Where a cost came from, part by part: what pressing the Cost tile's value shows. */
function CostBreakdown({ cost }: { cost: CostTotals }) {
  const parts = costParts(cost);
  return (
    <div className="flex flex-col gap-3">
      <span className="font-medium text-callout text-fg">Where this cost comes from</span>
      {parts.map((part) => (
        <div key={part.name} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-3 text-callout">
            <span className="text-fg capitalize">{part.name}</span>
            <Tooltip label={exactUsd(part.usd)}>
              <span className="text-fg tabular">{formatCost(part.usd)}</span>
            </Tooltip>
          </div>
          <span className="text-caption text-fg-muted">{part.how}</span>
        </div>
      ))}
      {!parts.length && <span className="text-caption text-fg-muted">{costNote(cost)}</span>}
      {parts.length > 0 && cost.unknownTurns > 0 && (
        <span className="text-caption text-fg-muted">
          {count(cost.unknownTurns, "turn")} could not be priced and {cost.unknownTurns === 1 ? "is" : "are"}{" "}
          not counted.
        </span>
      )}
    </div>
  );
}

/** Each harness's part of the cost, costliest first, for the bar and its legend. */
function sharesOf(
  groups: HarnessTotal[],
  costs: Map<string, CostTotals>,
  names: Map<string, string>,
): HarnessShare[] {
  return groups.flatMap((group) => {
    const cost = costs.get(group.harness);
    if (!cost?.usd || cost.usd <= 0) return [];
    return [
      {
        key: group.harness,
        label: names.get(group.harness) ?? group.harness,
        usd: cost.usd,
        estimated: isApproximate(cost),
      },
    ];
  });
}

/** A thread's fresh input + output, or absent when neither was reported. */
function used(totals: UsageTotals): number | undefined {
  return totals.input === undefined && totals.output === undefined ? undefined : usedTokens(totals);
}

type SortKey = "Thread" | "Model" | "Turns" | "Tokens" | "Time" | "Cost";
type UsageEntry = Pick<ThreadTotal, "id" | "title" | "model" | "harness" | "project" | "total" | "cost"> &
  Partial<Pick<ThreadTotal, "own" | "delegateCount" | "unlinked">>;
function UsageRanking({
  entries,
  report,
  names,
}: {
  entries: UsageEntry[];
  report?: ThreadReport;
  names: Map<string, string>;
}) {
  const title = report ? "Thread" : "Model";
  const [expanded, setExpanded] = useState<string>();
  const initialLimit = report ? THREAD_LIMIT : 5;
  const noun = title.toLowerCase();
  const [provider, setProvider] = useState("");
  const [delegates, setDelegates] = useState("");
  const providers = [...new Set(entries.map((t) => t.harness))].sort();
  const selected = providers.includes(provider) ? provider : "";
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("Tokens");
  const [ascending, setAscending] = useState(false);
  const [limit, setLimit] = useState(initialLimit);
  const harness = (thread: UsageEntry) => names.get(thread.harness) ?? thread.harness;
  const filter = query.trim().toLowerCase();
  const rows = entries.filter(
    (t) =>
      (!selected || t.harness === selected) &&
      (!delegates || Boolean(t.delegateCount) === (delegates === "with")) &&
      [t.title, t.project, harness(t), t.model, t.model && modelName(t.model)].some((v) =>
        v?.toLowerCase().includes(filter),
      ),
  );
  const number = (t: UsageEntry) =>
    sort === "Time"
      ? t.total.totalTurnMs
      : sort === "Turns"
        ? t.total.turns
        : sort === "Cost"
          ? t.cost.usd
          : used(t.total);
  rows.sort((a, b) => {
    const direction = ascending ? 1 : -1;
    if (sort === title) return direction * a.title.localeCompare(b.title);
    const x = number(a),
      y = number(b);
    if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
    return direction * (x - y);
  });
  return (
    <section className="mb-6" data-setting={report ? "Threads" : "Models"}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium text-body">
          {count(rows.length, noun)} <span className="text-fg-muted">· All time</span>
        </h2>
        <div className="flex flex-wrap gap-2">
          {providers.length > 1 && (
            <Select
              label="Harness"
              value={selected}
              options={[
                { value: "", label: "All harnesses" },
                ...providers.map((value) => ({ value, label: names.get(value) ?? value })),
              ]}
              onChange={(value) => {
                setProvider(value);
                setLimit(initialLimit);
              }}
            />
          )}
          {report && (
            <Select
              label="Delegates"
              value={delegates}
              options={[
                { value: "", label: "All threads" },
                { value: "with", label: "With delegates" },
                { value: "without", label: "Without delegates" },
              ]}
              onChange={(value) => {
                setDelegates(value);
                setLimit(initialLimit);
              }}
            />
          )}
          <input
            type="search"
            aria-label={`Filter ${noun} usage`}
            placeholder={`Search ${noun}s`}
            className={fieldClass}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(initialLimit);
            }}
          />
        </div>
      </div>
      <div className="@container">
        <p
          style={{ top: TITLEBAR_HEIGHT }}
          className="sticky bg-main px-3 py-1 text-caption text-fg-muted rc-stats-scroll-hint"
        >
          Scroll horizontally for more columns
        </p>
        <div className="overflow-x-auto rounded-xl bg-surface">
          <table className="w-full min-w-[560px] table-fixed text-right text-callout tabular">
            <thead>
              <tr>
                {([title, "Turns", "Tokens", "Time", "Cost"] as const).map((key) => (
                  <th
                    key={key}
                    aria-sort={sort === key ? (ascending ? "ascending" : "descending") : "none"}
                    className={cx(
                      "px-3 py-3 font-medium text-caption text-fg-muted",
                      key === title ? "text-left" : key === "Cost" || key === "Time" ? "w-24" : "w-20",
                    )}
                  >
                    <button
                      type="button"
                      className={cx("hover:text-fg", sort === key && "text-fg")}
                      onClick={() => {
                        setAscending(sort === key ? !ascending : key === title);
                        setSort(key);
                      }}
                    >
                      {key}
                      {sort === key ? (
                        ascending ? (
                          " ↑"
                        ) : (
                          " ↓"
                        )
                      ) : (
                        <span aria-hidden className="text-fg-faint">
                          {" "}
                          ↕
                        </span>
                      )}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, limit).map((t) => [
                <tr key={t.id} className="border-border border-t hover:bg-fill">
                  <td className="px-3 py-3 text-left">
                    <div className="flex items-center gap-2">
                      <HarnessIcon id={t.harness} name={harness(t)} size={16} />
                      <div className="min-w-0">
                        <Tooltip label={t.title}>
                          <div className="truncate font-medium text-body">{t.title}</div>
                        </Tooltip>
                        <div className="truncate text-caption text-fg-muted">
                          {harness(t)}
                          {report && t.model && ` · ${modelName(t.model)}`}
                          {t.delegateCount && t.delegateCount > 0
                            ? ` · ${count(t.delegateCount, "delegate")}`
                            : null}
                          {t.unlinked && " · Unlinked"}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="px-3">
                    {report ? (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 hover:text-accent"
                        aria-expanded={expanded === t.id}
                        aria-label={`Turns for ${t.title}`}
                        onClick={() => setExpanded(expanded === t.id ? undefined : t.id)}
                      >
                        {t.total.turns}
                        {expanded === t.id ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      </button>
                    ) : (
                      t.total.turns
                    )}
                  </td>
                  <td className="px-3">
                    <Tooltip
                      label={`${exact(used(t.total)) ?? "Unknown"} · ${t.own ? `${tokensLabel(used(t.own))} own · ` : ""}${count(t.total.turnsWithoutAnyTokens, "turn")} with missing counts`}
                    >
                      <span>
                        {tokensLabel(used(t.total))}
                        {t.total.turnsWithoutAnyTokens > 0 && "*"}
                      </span>
                    </Tooltip>
                  </td>
                  <td className="px-3">
                    <Tooltip
                      label={`${count(t.total.timedTurns ?? 0, "timed turn")} of ${t.total.turns} · Parallel turns count separately`}
                    >
                      <span>
                        {t.total.totalTurnMs === undefined
                          ? "—"
                          : formatDuration(t.total.totalTurnMs) +
                            ((t.total.timedTurns ?? 0) < t.total.turns ? "*" : "")}
                      </span>
                    </Tooltip>
                  </td>
                  <td className="px-3">
                    <Tooltip label={costExact(t.cost)}>
                      <span>{costValue(t.cost)}</span>
                    </Tooltip>
                  </td>
                </tr>,
                report && expanded === t.id && (
                  <tr key={`details:${t.id}`}>
                    <td colSpan={5}>
                      <ThreadTurnDetails thread={t.id} />
                    </td>
                  </tr>
                ),
              ])}
            </tbody>
          </table>
        </div>
        {!rows.length && (
          <p className="p-6 text-center text-callout text-fg-muted">
            {entries.length ? `No matching ${noun}s` : `No ${noun}s recorded`}
          </p>
        )}
      </div>
      <div className="mt-2 flex items-start justify-between gap-2 px-3 text-caption text-fg-muted">
        <div>
          Time includes overlapping turns. An asterisk marks incomplete data.
          {report && <ThreadFootnote report={report} />}
        </div>
        {rows.length > limit ? (
          <Action onClick={() => setLimit(limit + THREAD_LIMIT)}>Show more</Action>
        ) : (
          limit > initialLimit && <Action onClick={() => setLimit(initialLimit)}>Show fewer</Action>
        )}
      </div>
    </section>
  );
}

function ThreadFootnote({ report }: { report: ThreadReport }) {
  return (
    <div className="space-y-1">
      <HowThisIsCounted label="How threads are counted">
        <p>
          <strong>Tokens.</strong> Each parent includes fresh input and output tokens from its entire delegate
          tree. Cached tokens are excluded. An asterisk marks incomplete token counts.
        </p>
        <p>
          <strong>Cost.</strong> Each parent includes its delegates’ reported costs and estimates.
        </p>
        {report.unlinked > 0 && (
          <span className="block">
            {report.unlinked} {report.unlinked === 1 ? "thread records its" : "threads record their"} parent
            by title only, so {report.unlinked === 1 ? "it is" : "they are"} counted on{" "}
            {report.unlinked === 1 ? "its" : "their"} own.
          </span>
        )}
        {report.brokenParents > 0 && (
          <span className="block">
            {report.brokenParents} parent {report.brokenParents === 1 ? "record forms" : "records form"} a
            loop; one edge was ignored so every thread is counted once.
          </span>
        )}
      </HowThisIsCounted>
      {report.hierarchyIncomplete && (
        <span className="block text-warning">
          The thread list {report.sessionsCapped ? "stopped at its page cap" : "is missing threads"}, so some
          delegated threads may be counted on their own.
        </span>
      )}
      {report.truncated && (
        <span className="block text-warning">
          The thread read stopped at 1,000 groups; these totals cover only the threads it returned.
        </span>
      )}
    </div>
  );
}

/** Which token columns are missing on some turns, with how many turns each. */
function missingColumns(totals: UsageTotals): string {
  const missing = [
    [totals.turnsWithoutInputTokens, "input"],
    [totals.turnsWithoutOutputTokens, "output"],
    [totals.turnsWithoutCachedTokens, "cached"],
    [totals.turnsWithoutCacheWriteTokens, "cache write"],
  ].flatMap(([count, name]) => (Number(count) > 0 ? [`${name} on ${Number(count)}`] : []));
  return missing.length ? `: ${missing.join(", ")} turns` : "";
}

function HowThisIsCounted({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm py-1 text-caption text-fg-muted hover:text-fg">
        <ChevronRight size={12} className="shrink-0" aria-hidden />
        {label}
      </summary>
      <div className="mt-1 space-y-2 pb-2 pl-4 text-fg-muted">{children}</div>
    </details>
  );
}

function UsageFootnote({
  totals,
  cost,
  period,
}: {
  totals: UsageTotals;
  cost: CostTotals;
  /** What the tiles' change is compared with, when there is one. */
  period?: string;
}) {
  return (
    <div className="space-y-1">
      <HowThisIsCounted label="How totals are calculated">
        {period && (
          <p>
            <strong>Comparison.</strong> Changes are measured {period}.
          </p>
        )}
        <p>
          <strong>Tokens.</strong> Fresh input and output. Cached input is counted separately, because a
          harness reads the same context again on every step. A blank means no counts were reported; an
          asterisk means some turns are missing that count.
        </p>
        <p>
          <strong>Cost.</strong> What each harness reported, plus an estimate for every turn that reported
          none. Press the cost to see the parts. Estimates use API list prices on {PRICE_DATE}, so a
          subscription’s bill differs. A hidden model still counts in the totals. Dates follow the machine’s
          local clock. <code>rc usage</code> shows the same figures.
        </p>
        {totals.turnsWithoutAnyTokens > 0 && (
          <span className="block">
            {count(totals.turnsWithoutAnyTokens, "turn")} of {count(totals.turns, "turn")}{" "}
            {totals.turnsWithoutAnyTokens === 1 ? "is" : "are"} missing at least one token count
            {missingColumns(totals)}.
          </span>
        )}
        {totals.turnsWithoutCost > 0 && (
          <span className="block">
            {count(totals.turnsWithoutCost, "turn")} of {count(totals.turns, "turn")} reported no cost
            {cost.unknownTurns > 0
              ? `; ${cost.unknownTurns} could not be estimated either`
              : ", so they are estimated"}
            .
          </span>
        )}
      </HowThisIsCounted>
    </div>
  );
}

/** Where the tiles and the two charts will be, at the shape they take. */
function StatisticsSkeleton() {
  return (
    <div role="status" aria-label="Loading statistics" className="flex flex-col gap-4">
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-24 w-full" />
      <ChartSkeleton />
    </div>
  );
}

function NothingRecorded({
  refresh,
  refreshing,
  error,
}: {
  refresh: () => void;
  refreshing: boolean;
  error: string | null;
}) {
  return (
    <Group
      title="Recorded usage"
      action={
        <Action onClick={() => void refresh()} disabled={refreshing}>
          {refreshing ? <Spinner size={12} /> : null} Refresh
        </Action>
      }
      footer={error ? <span className="block text-warning">Could not refresh: {error}</span> : undefined}
    >
      <Row
        title="Nothing recorded yet"
        subtitle="Run a turn, or open the app once to collect existing threads."
      />
    </Group>
  );
}
