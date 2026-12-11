/** One machine's live numbers on the Machines page: a card's rows (grid) or a row's cells (list). */

import type { ReactNode } from "react";
import {
  engineHealth,
  formatBytes,
  formatUptime,
  type MachineStats,
  useMachineStats,
} from "../state/machineStats";
import {
  diskPercent,
  type MachineMeter,
  type MachineMetric,
  type MeterLevel,
  memoryPercent,
  meterLevel,
} from "../state/machinesDisplay";
import { ArrowDownUp, Box, Clock, Gauge } from "./icons";
import { Activity, Cpu, HardDrive, MemoryStick } from "./iconsExtra";
import { Spark } from "./MachineStatsCard";
import { Tooltip } from "./primitives";
import { Chip } from "./settingsKit";

const NETWORK_FLOOR = 16 * 1024;
const FILL: Record<MeterLevel, string> = { ok: "bg-success", warn: "bg-warning", high: "bg-danger" };
const TONE: Record<MeterLevel, string> = { ok: "text-fg-muted", warn: "text-warning", high: "text-danger" };

const percent = (value: number) => (value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`);

interface Shown {
  stats: MachineStats;
  version: string | null;
  meter: MachineMeter;
}

interface Meter {
  label: string;
  icon: ReactNode;
  value: string;
  detail: string;
  percent: number;
  level: MeterLevel;
  /** The last minute, for a metric that moves. */
  history?: number[];
}

type MeterMetric = "cpu" | "memory" | "disk";
const METERS: MeterMetric[] = ["cpu", "memory", "disk"];

function meterOf(metric: MeterMetric, { latest, cpu, memory }: MachineStats): Meter {
  if (metric === "cpu") {
    return {
      label: "CPU",
      icon: <Cpu size={14} />,
      value: percent(latest.cpuPercent),
      detail: `${latest.cores} ${latest.cores === 1 ? "core" : "cores"}`,
      percent: latest.cpuPercent,
      level: meterLevel(latest.cpuPercent, latest, "cpu"),
      history: cpu,
    };
  }
  const isMemory = metric === "memory";
  const used = isMemory ? memoryPercent(latest) : diskPercent(latest);
  const total = isMemory ? latest.memoryTotalBytes : latest.diskTotalBytes;
  return {
    label: isMemory ? "Memory" : "Disk",
    icon: isMemory ? <MemoryStick size={14} /> : <HardDrive size={14} />,
    value: total ? percent(used) : "—",
    detail: total ? formatBytes(total) : "",
    percent: used,
    level: meterLevel(used, latest, metric),
    history: isMemory ? memory : undefined,
  };
}

function Bar({ meter }: { meter: Meter }) {
  return (
    <div
      className="h-1.5 w-full overflow-hidden rounded-full bg-fill"
      role="meter"
      aria-label={meter.label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(meter.percent)}
    >
      <div
        className={`h-full rounded-full ${FILL[meter.level]}`}
        style={{ width: `${Math.min(100, meter.percent)}%` }}
      />
    </div>
  );
}

function MeterMark({ meter, as }: { meter: Meter; as: MachineMeter }) {
  if (as === "bar" || !meter.history) return <Bar meter={meter} />;
  return (
    <Spark
      values={meter.history}
      max={100}
      tone={TONE[meter.level]}
      label={`${meter.label} use over the last minute`}
    />
  );
}

function NetworkSpark({ stats }: { stats: MachineStats }) {
  return (
    <Spark
      values={stats.down}
      max={Math.max(NETWORK_FLOOR, ...stats.down)}
      tone="text-accent"
      label="Download rate over the last minute"
    />
  );
}

const downRate = (stats: MachineStats) => `↓ ${formatBytes(stats.down.at(-1) ?? 0)}/s`;
const upRate = (stats: MachineStats) => `↑ ${formatBytes(stats.up.at(-1) ?? 0)}/s`;
const loads = (stats: MachineStats) => stats.latest.load.map((value) => value.toFixed(2)).join("  ");

/** What the machine warns of right now, as one chip with the details on hover. */
export function MachineWarningChip({ host }: { host: string }) {
  const warnings = useMachineStats(host).stats?.latest.warnings ?? [];
  if (!warnings.length) return null;
  return (
    <Chip
      tone={warnings.some((warning) => warning.severity === "high") ? "bad" : "warn"}
      title={warnings.map((w) => [w.summary, w.detail].filter(Boolean).join(": ")).join("\n")}
    >
      {warnings.length === 1 ? warnings[0]?.summary : `${warnings.length} warnings`}
    </Chip>
  );
}

function FactRow({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="grid min-h-6 grid-cols-[14px_4.25rem_minmax(0,1fr)] items-center gap-2 text-callout">
      <span className="text-fg-muted">{icon}</span>
      <span className="text-fg-muted">{label}</span>
      <div className="flex min-w-0 items-center gap-3 text-fg tabular-nums">{children}</div>
    </div>
  );
}

function CardRow({ metric, stats, version, meter }: Shown & { metric: MachineMetric }) {
  switch (metric) {
    case "cpu":
    case "memory":
    case "disk": {
      const shown = meterOf(metric, stats);
      return (
        <FactRow icon={shown.icon} label={shown.label}>
          <span className="w-10 shrink-0">{shown.value}</span>
          <div className="min-w-0 flex-1">
            <MeterMark meter={shown} as={meter} />
          </div>
          <span className="w-16 shrink-0 text-right text-caption text-fg-muted">{shown.detail}</span>
        </FactRow>
      );
    }
    case "network":
      return (
        <FactRow icon={<ArrowDownUp size={14} />} label="Network">
          <span className="min-w-0 truncate">
            {downRate(stats)} <span className="text-fg-muted">{upRate(stats)}</span>
          </span>
        </FactRow>
      );
    case "load":
      return (
        <FactRow icon={<Gauge size={14} />} label="Load">
          <Tooltip label="Load average over 1, 5 and 15 minutes">
            <span className="whitespace-pre">{loads(stats)}</span>
          </Tooltip>
        </FactRow>
      );
    case "uptime":
      return (
        <FactRow icon={<Clock size={14} />} label="Uptime">
          {formatUptime(stats.latest.uptimeSecs)}
        </FactRow>
      );
    case "version":
      return (
        <FactRow icon={<Box size={14} />} label="Version">
          {version ?? "—"}
        </FactRow>
      );
    case "engine":
      return (
        <FactRow icon={<Activity size={14} />} label="Engine">
          <span className="truncate">{engineHealth(stats.latest)?.replace(/^Engine /, "") ?? "—"}</span>
        </FactRow>
      );
  }
}

interface LiveProps {
  host: string;
  version: string | null;
  meter: MachineMeter;
}

export function CardMetrics({ host, version, meter, metrics }: LiveProps & { metrics: MachineMetric[] }) {
  const { stats, error } = useMachineStats(host);
  if (!stats) return <div className="text-caption text-fg-muted">{error ?? "Measuring…"}</div>;
  return (
    <div className="flex flex-col gap-1">
      {metrics.map((metric) => (
        <CardRow key={metric} metric={metric} stats={stats} version={version} meter={meter} />
      ))}
    </div>
  );
}

/** A list column holds one metric, or two short ones stacked. */
export interface MachineColumn {
  label: string;
  width: string;
  metrics: MachineMetric[];
}

export function machineColumns(shown: ReadonlySet<MachineMetric>): MachineColumn[] {
  const columns: MachineColumn[] = [
    { label: "CPU", width: "minmax(0,0.85fr)", metrics: ["cpu"] },
    { label: "Memory", width: "minmax(0,0.85fr)", metrics: ["memory"] },
    { label: "Disk", width: "minmax(0,0.85fr)", metrics: ["disk"] },
    { label: "Network", width: "minmax(0,1.5fr)", metrics: ["network"] },
    { label: "Uptime", width: "minmax(0,0.7fr)", metrics: ["uptime", "load"] },
    { label: "Version", width: "minmax(0,0.7fr)", metrics: ["version", "engine"] },
  ];
  return columns
    .map((column) => ({ ...column, metrics: column.metrics.filter((metric) => shown.has(metric)) }))
    .filter((column) => column.metrics.length > 0)
    .map((column) => {
      if (column.metrics[0] === "load") return { ...column, label: "Load" };
      return column.metrics[0] === "engine" ? { ...column, label: "Engine" } : column;
    });
}

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 tabular-nums">
      <span className="font-medium text-caption text-fg-muted @min-[56rem]:sr-only">{label}</span>
      {children}
    </div>
  );
}

function ListCell({ column, stats, version, meter }: Shown & { column: MachineColumn }) {
  const [metric, second] = column.metrics;
  const meterMetric = METERS.find((name) => name === metric);
  if (meterMetric) {
    const shown = meterOf(meterMetric, stats);
    return (
      <Cell label={column.label}>
        <span className="truncate text-callout text-fg">
          {shown.value} <span className="text-fg-muted">{shown.detail}</span>
        </span>
        <div className="flex h-6 items-center">
          <MeterMark meter={shown} as={meter} />
        </div>
      </Cell>
    );
  }
  if (metric === "network") {
    return (
      <Cell label={column.label}>
        <span className="truncate text-callout text-fg">
          {downRate(stats)} <span className="text-fg-muted">{upRate(stats)}</span>
        </span>
        <NetworkSpark stats={stats} />
      </Cell>
    );
  }
  const text = (of: MachineMetric) => {
    if (of === "uptime") return formatUptime(stats.latest.uptimeSecs);
    if (of === "load") return second ? `load ${stats.latest.load[0].toFixed(2)}` : loads(stats);
    if (of === "version") return version ?? "—";
    return engineHealth(stats.latest)?.replace(/^Engine /, second ? "engine " : "") ?? "—";
  };
  return (
    <Cell label={column.label}>
      <span className="truncate text-callout text-fg">{metric && text(metric)}</span>
      {second && <span className="truncate text-caption text-fg-muted">{text(second)}</span>}
    </Cell>
  );
}

export function ListMetrics({ host, version, meter, columns }: LiveProps & { columns: MachineColumn[] }) {
  const { stats, error } = useMachineStats(host);
  if (!columns.length) return null;
  if (!stats) {
    return (
      <div className="col-span-full text-caption text-fg-muted @min-[56rem]:col-[2/-2]">
        {error ?? "Measuring…"}
      </div>
    );
  }
  return columns.map((column) => (
    <ListCell key={column.label} column={column} stats={stats} version={version} meter={meter} />
  ));
}
