/** How the Machines page lists its machines: kept in localStorage, so it outlasts a restart. */

import type { MachineSample, MachineStats } from "./machineStats";
import { usePref } from "./sidebarPrefs";

export const MACHINES_PREF_PREFIX = "rustcode.machines.";
export const MACHINES_PREF = {
  layout: `${MACHINES_PREF_PREFIX}layout`,
  meter: `${MACHINES_PREF_PREFIX}meter`,
  sort: `${MACHINES_PREF_PREFIX}sort`,
  hiddenMetrics: `${MACHINES_PREF_PREFIX}hiddenMetrics`,
  hideOffline: `${MACHINES_PREF_PREFIX}hideOffline`,
} as const;

export const MACHINE_LAYOUTS = [
  { value: "list", label: "List" },
  { value: "grid", label: "Grid" },
] as const;
export type MachineLayout = (typeof MACHINE_LAYOUTS)[number]["value"];

/** `bar` draws a metric as it is now, `history` its last minute. */
export const MACHINE_METERS = [
  { value: "bar", label: "Now" },
  { value: "history", label: "Last minute" },
] as const;
export type MachineMeter = (typeof MACHINE_METERS)[number]["value"];

export const MACHINE_SORTS = [
  { value: "default", label: "This computer first" },
  { value: "name", label: "Name" },
  { value: "cpu", label: "CPU use" },
  { value: "memory", label: "Memory use" },
  { value: "disk", label: "Disk use" },
] as const;
export type MachineSort = (typeof MACHINE_SORTS)[number]["value"];

export const MACHINE_METRICS = [
  { value: "cpu", label: "CPU" },
  { value: "memory", label: "Memory" },
  { value: "disk", label: "Disk" },
  { value: "network", label: "Network" },
  { value: "load", label: "Load average" },
  { value: "uptime", label: "Uptime" },
  { value: "version", label: "Version" },
  { value: "engine", label: "Engine" },
] as const;
export type MachineMetric = (typeof MACHINE_METRICS)[number]["value"];

const HIDDEN_BY_DEFAULT: MachineMetric[] = MACHINE_METRICS.map(({ value }) => value);

/** A stored choice, read leniently: anything that is not one of `options` is the first. */
export function pickOption<T extends string>(
  raw: unknown,
  options: readonly [{ value: T }, ...{ value: T }[]],
): T {
  return (options.find((option) => option.value === raw) ?? options[0]).value;
}

export function shownMetrics(hidden: unknown): Set<MachineMetric> {
  const off: unknown[] = Array.isArray(hidden) ? hidden : HIDDEN_BY_DEFAULT;
  return new Set(MACHINE_METRICS.map((metric) => metric.value).filter((metric) => !off.includes(metric)));
}

export function useMachinesDisplay() {
  const [layout, setLayout] = usePref<string | null>(MACHINES_PREF.layout, null);
  const [meter, setMeter] = usePref<string | null>(MACHINES_PREF.meter, null);
  const [sort, setSort] = usePref<string | null>(MACHINES_PREF.sort, null);
  const [hidden, setHidden] = usePref<unknown>(MACHINES_PREF.hiddenMetrics, null);
  const [hideOffline, setHideOffline] = usePref<boolean>(MACHINES_PREF.hideOffline, false);
  const shown = shownMetrics(hidden);
  return {
    layout: pickOption(layout, MACHINE_LAYOUTS),
    setLayout: setLayout as (next: MachineLayout) => void,
    meter: pickOption(meter, MACHINE_METERS),
    setMeter: setMeter as (next: MachineMeter) => void,
    sort: pickOption(sort, MACHINE_SORTS),
    setSort: setSort as (next: MachineSort) => void,
    shown,
    setShown: (metric: MachineMetric, on: boolean) =>
      setHidden(MACHINE_METRICS.map((m) => m.value).filter((m) => (m === metric ? !on : !shown.has(m)))),
    hideOffline: hideOffline === true,
    setHideOffline,
  };
}

const share = (used: number, total: number) => (total > 0 ? (100 * used) / total : 0);

export const memoryPercent = (sample: MachineSample) =>
  share(sample.memoryUsedBytes, sample.memoryTotalBytes);
export const diskPercent = (sample: MachineSample) => share(sample.diskUsedBytes, sample.diskTotalBytes);

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);

export interface SortableMachine {
  local: boolean;
  online: boolean;
  name: string;
  stats: MachineStats | null;
}

/** The busiest first for a use, by its average over the last minute, so rows do not trade places at every sample. */
export function sortMachines<T extends SortableMachine>(machines: T[], sort: MachineSort): T[] {
  const use = ({ stats }: T) => {
    if (!stats) return -1;
    if (sort === "cpu") return mean(stats.cpu);
    return sort === "memory" ? mean(stats.memory) : diskPercent(stats.latest);
  };
  return [...machines].sort((a, b) => {
    if (sort === "default" && a.local !== b.local) return a.local ? -1 : 1;
    if (a.online !== b.online) return a.online ? -1 : 1;
    const byUse = sort === "default" || sort === "name" ? 0 : use(b) - use(a);
    return byUse || a.name.localeCompare(b.name);
  });
}

export type MeterLevel = "ok" | "warn" | "high";

/** How full a meter reads: from its share, raised by what the machine itself warns of. */
export function meterLevel(
  percent: number,
  sample: MachineSample,
  kind: "cpu" | "memory" | "disk",
): MeterLevel {
  const warnings = sample.warnings.filter((warning) => warning.kind === kind);
  if (percent >= 90 || warnings.some((warning) => warning.severity === "high")) return "high";
  return percent >= 75 || warnings.length > 0 ? "warn" : "ok";
}
