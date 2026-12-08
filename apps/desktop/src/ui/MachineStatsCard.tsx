/**
 * A machine's live load in a small card: CPU, memory, download, upload and disk, each with a
 * minute of history drawn as bars, under the machine's uptime and load average. It opens from a
 * thread's Machine row (ui/ThreadDetails.tsx) and a machine's row in Settings › Machines, and asks
 * that machine only while it is open (state/machineStats.ts).
 */

import { Popover } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
import {
  engineHealth,
  formatBytes,
  formatUptime,
  type MachinePressure,
  type MachineStats,
  type MachineWarning,
  type MachineWarningKind,
  STATS_HISTORY,
  useMachineStats,
} from "../state/machineStats";
import { ArrowUp, TriangleAlert } from "./icons";
import { ArrowDown, Cpu, HardDrive, MemoryStick } from "./iconsExtra";
import { Spinner, surfaceCollisionPadding, Tooltip } from "./primitives";

const BAR = 4;
const HEIGHT = 24;
/** The smallest network scale, so an idle link draws flat rather than full height. */
const NETWORK_FLOOR = 16 * 1024;

/** Bars of `values` against `max`, newest at the right, over a dotted baseline. */
export function Spark({
  values,
  max,
  tone,
  label,
}: {
  values: number[];
  max: number;
  tone: string;
  label: string;
}) {
  const width = STATS_HISTORY * BAR;
  const offset = width - values.length * BAR;
  return (
    <svg
      viewBox={`0 0 ${width} ${HEIGHT}`}
      preserveAspectRatio="none"
      className="h-6 w-full"
      role="img"
      aria-label={label}
    >
      <line
        x1={0}
        x2={width}
        y1={HEIGHT - 0.5}
        y2={HEIGHT - 0.5}
        className="text-fg-faint"
        stroke="currentColor"
        strokeDasharray="1 2"
        vectorEffect="non-scaling-stroke"
      />
      <g className={tone}>
        {values.map((value, index) => {
          const height = max > 0 ? Math.min(HEIGHT, (value / max) * HEIGHT) : 0;
          return height < 0.5 ? null : (
            <rect
              key={index}
              x={offset + index * BAR + 0.5}
              y={HEIGHT - height}
              width={BAR - 1}
              height={height}
              rx={0.5}
              fill="currentColor"
            />
          );
        })}
      </g>
    </svg>
  );
}

function Metric({
  icon,
  label,
  value,
  children,
}: {
  icon: ReactNode;
  label: string;
  value: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2 text-callout">
        <span className="shrink-0 text-fg-muted">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-fg-muted">{label}</span>
        <span className="shrink-0 text-fg tabular-nums">{value}</span>
      </div>
      {children}
    </div>
  );
}

const percent = (value: number) => (value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`);

function severityFor(warnings: MachineWarning[], kind: MachineWarningKind): "warn" | "high" | null {
  let found: "warn" | "high" | null = null;
  for (const warning of warnings) {
    if (warning.kind !== kind) continue;
    if (warning.severity === "high") return "high";
    found = "warn";
  }
  return found;
}

function toneFor(severity: "warn" | "high" | null, fallback: string): string {
  if (severity === "high") return "text-danger";
  if (severity === "warn") return "text-warning";
  return fallback;
}

function fillFor(severity: "warn" | "high" | null, fallback: string): string {
  if (severity === "high") return "bg-danger";
  if (severity === "warn") return "bg-warning";
  return fallback;
}

function PressureBadge({ pressure }: { pressure: MachinePressure }) {
  if (pressure === "ok") return null;
  const high = pressure === "high";
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-medium text-caption ${
        high ? "bg-danger/12 text-danger" : "bg-warning/14 text-warning"
      }`}
    >
      {high ? "High load" : "Elevated"}
    </span>
  );
}

function WarningBanner({ warnings }: { warnings: MachineWarning[] }) {
  if (warnings.length === 0) return null;
  const high = warnings.some((warning) => warning.severity === "high");
  return (
    <div
      role="status"
      className={`flex flex-col gap-1 rounded-md p-2 text-caption ${
        high ? "bg-danger/10 text-danger" : "bg-warning/10 text-warning"
      }`}
    >
      {warnings.map((warning) => (
        <div key={warning.kind} className="flex items-start gap-1.5">
          <TriangleAlert
            size={13}
            className={`mt-0.5 shrink-0 ${warning.severity === "high" ? "text-danger" : "text-warning"}`}
            aria-hidden
          />
          <span className="min-w-0 leading-snug">
            <span className="font-medium">{warning.summary}</span>
            {warning.detail ? <span className="text-fg-muted"> · {warning.detail}</span> : null}
          </span>
        </div>
      ))}
    </div>
  );
}

function Body({ stats }: { stats: MachineStats }) {
  const { latest } = stats;
  const memory = latest.memoryTotalBytes ? (100 * latest.memoryUsedBytes) / latest.memoryTotalBytes : 0;
  const disk = latest.diskTotalBytes ? (100 * latest.diskUsedBytes) / latest.diskTotalBytes : 0;
  const network = Math.max(NETWORK_FLOOR, ...stats.down, ...stats.up);
  const down = stats.down.at(-1) ?? 0;
  const up = stats.up.at(-1) ?? 0;
  const cpuSeverity = severityFor(latest.warnings, "cpu");
  const memorySeverity = severityFor(latest.warnings, "memory");
  const diskSeverity = severityFor(latest.warnings, "disk");
  return (
    <>
      <WarningBanner warnings={latest.warnings} />
      <Metric
        icon={<Cpu size={14} />}
        label={`CPU · ${latest.cores} core${latest.cores === 1 ? "" : "s"}`}
        value={percent(latest.cpuPercent)}
      >
        <Spark
          values={stats.cpu}
          max={100}
          tone={toneFor(cpuSeverity, "text-fg-muted")}
          label="CPU use over the last minute"
        />
      </Metric>
      <Metric
        icon={<MemoryStick size={14} />}
        label={`Memory · ${formatBytes(latest.memoryUsedBytes)} / ${formatBytes(latest.memoryTotalBytes)}`}
        value={percent(memory)}
      >
        <Spark
          values={stats.memory}
          max={100}
          tone={toneFor(memorySeverity, "text-fg-muted")}
          label="Memory use over the last minute"
        />
      </Metric>
      <Metric icon={<ArrowDown size={14} />} label="Download" value={`${formatBytes(down)}/s`}>
        <Spark
          values={stats.down}
          max={network}
          tone="text-accent"
          label="Download rate over the last minute"
        />
      </Metric>
      <Metric icon={<ArrowUp size={14} />} label="Upload" value={`${formatBytes(up)}/s`}>
        <Spark values={stats.up} max={network} tone="text-accent" label="Upload rate over the last minute" />
      </Metric>
      {latest.diskTotalBytes > 0 && (
        <Metric
          icon={<HardDrive size={14} />}
          label={`Disk · ${formatBytes(latest.diskUsedBytes)} / ${formatBytes(latest.diskTotalBytes)}`}
          value={percent(disk)}
        >
          <div
            className="h-1 overflow-hidden rounded-full bg-fill"
            role="meter"
            aria-label="Disk used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(disk)}
          >
            <div
              className={`h-full rounded-full ${fillFor(diskSeverity, "bg-fg-muted")}`}
              style={{ width: `${Math.min(100, disk)}%` }}
            />
          </div>
        </Metric>
      )}
    </>
  );
}

/** The card's contents for the machine on `host` (`""` is this computer). */
export function MachineStatsCard({ host, name }: { host: string; name: string }) {
  const { stats, error } = useMachineStats(host);
  const load = stats?.latest.load.map((value) => value.toFixed(2)).join(" ");
  const engine = stats ? engineHealth(stats.latest) : null;
  const lagSeverity = stats ? severityFor(stats.latest.warnings, "engine_lag") : null;
  return (
    <div className="flex flex-col gap-3" aria-live="off">
      <div className="flex min-w-0 flex-col">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-medium text-fg">{name}</span>
          {stats && <PressureBadge pressure={stats.latest.pressure} />}
        </div>
        <span className="truncate text-caption text-fg-muted">
          {stats
            ? `up ${formatUptime(stats.latest.uptimeSecs)} · load ${load}`
            : error
              ? "No live stats"
              : "Measuring…"}
        </span>
        {engine && (
          <span className={`truncate text-caption tabular-nums ${toneFor(lagSeverity, "text-fg-muted")}`}>
            {engine}
          </span>
        )}
      </div>
      {stats ? (
        <Body stats={stats} />
      ) : (
        !error && (
          <div className="flex justify-center py-4">
            <Spinner />
          </div>
        )
      )}
      {error && <span className="text-caption text-fg-muted">{error}</span>}
    </div>
  );
}

/** `trigger` opens the machine's stats card beside it. */
export function MachineStatsPopover({
  host,
  name,
  trigger,
  tip,
  align = "start",
}: {
  host: string;
  name: string;
  trigger: ReactElement;
  /** A tip for a trigger that has none of its own. */
  tip?: string;
  align?: "start" | "end";
}) {
  return (
    <Popover.Root>
      <Tooltip label={tip}>
        <Popover.Trigger asChild>{trigger}</Popover.Trigger>
      </Tooltip>
      <Popover.Portal>
        <Popover.Content
          align={align}
          sideOffset={6}
          collisionPadding={surfaceCollisionPadding}
          aria-label={`${name} live stats`}
          className="elevated z-[60] w-[300px] p-4 rc-in"
          onClick={(event) => event.stopPropagation()}
        >
          <MachineStatsCard host={host} name={name} />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
