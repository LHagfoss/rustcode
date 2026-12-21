/**
 * Live load of one machine for the machine stats card (`ui/MachineStatsCard.tsx`): the engine's
 * `_rustcode/machine/stats` (`engine/src/acp/machine_stats.rs`) asked every couple of seconds while
 * a card is open, on this computer or a paired one. Network counters arrive as totals; two answers
 * make a rate. Each machine keeps its recent history here, so reopening a card shows the last
 * minute rather than an empty chart.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { type Json, num, obj, RpcError, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { requestOn } from "./hostMachines";
import { errorText } from "./store";

/** How often an open card asks. */
export const STATS_POLL_MS = 2000;
/** How many samples each chart keeps: a minute at the poll rate. */
export const STATS_HISTORY = 30;
const STATS_TIMEOUT_MS = 8000;
const METHOD_NOT_FOUND = -32601;

export type MachinePressure = "ok" | "warn" | "high";
export type MachineWarningKind = "memory" | "disk" | "cpu" | "engine_lag";

export interface MachineWarning {
  kind: MachineWarningKind;
  severity: "warn" | "high";
  summary: string;
  detail: string;
}

export interface MachineSample {
  hostName: string;
  uptimeSecs: number;
  load: [number, number, number];
  cores: number;
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  diskUsedBytes: number;
  diskTotalBytes: number;
  networkReceivedBytes: number;
  networkSentBytes: number;
  /** The engine's resident memory; 0 from an engine that does not report it. */
  engineMemoryBytes: number;
  /** How long the request waited for the engine's async runtime; null from an older engine. */
  engineLagMs: number | null;
  sampledAtMs: number;
  pressure: MachinePressure;
  warnings: MachineWarning[];
}

export interface MachineStats {
  latest: MachineSample;
  /** CPU use in percent, oldest first. */
  cpu: number[];
  /** Memory in use, in percent of all of it. */
  memory: number[];
  /** Bytes per second received and sent since the sample before. */
  down: number[];
  up: number[];
}

export interface MachineStatsState {
  stats: MachineStats | null;
  error: string | null;
}

const count = (value: Json | undefined) => {
  const n = num(value);
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : 0;
};

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const VALID_KINDS = new Set<MachineWarningKind>(["memory", "disk", "cpu", "engine_lag"]);

function parsePressure(value: Json | undefined): MachinePressure | null {
  const s = str(value);
  return s === "ok" || s === "warn" || s === "high" ? s : null;
}

function parseWarnings(value: Json | undefined): MachineWarning[] | null {
  if (!Array.isArray(value)) return null;
  const warnings: MachineWarning[] = [];
  for (const item of value) {
    const o = obj(item);
    if (!o) continue;
    const kind = str(o.kind) as MachineWarningKind | undefined;
    const severity = str(o.severity);
    const summary = str(o.summary);
    const detail = str(o.detail) ?? "";
    if (!kind || !VALID_KINDS.has(kind)) continue;
    if (severity !== "warn" && severity !== "high") continue;
    if (!summary) continue;
    warnings.push({ kind, severity, summary, detail });
  }
  return warnings;
}

/** Fallback pressure classification for older engines that do not send `pressure` and `warnings`. */
export function assessMachinePressure(sample: Omit<MachineSample, "pressure" | "warnings">): {
  pressure: MachinePressure;
  warnings: MachineWarning[];
} {
  const warnings: MachineWarning[] = [];

  if (sample.memoryTotalBytes > 0) {
    const usedPct = (100 * sample.memoryUsedBytes) / sample.memoryTotalBytes;
    const free = Math.max(0, sample.memoryTotalBytes - sample.memoryUsedBytes);
    const severe = usedPct >= 93 || (sample.memoryTotalBytes >= 4 * GIB && free < 512 * MIB);
    const elevated = usedPct >= 85 || (sample.memoryTotalBytes >= 4 * GIB && free < 1536 * MIB);
    if (severe) {
      warnings.push({
        kind: "memory",
        severity: "high",
        summary: "Memory nearly full",
        detail: `${Math.round(usedPct)}% used (${formatBytes(free)} free)`,
      });
    } else if (elevated) {
      warnings.push({
        kind: "memory",
        severity: "warn",
        summary: "Memory pressure",
        detail: `${Math.round(usedPct)}% used (${formatBytes(free)} free)`,
      });
    }
  }

  if (sample.diskTotalBytes > 0) {
    const usedPct = (100 * sample.diskUsedBytes) / sample.diskTotalBytes;
    const free = Math.max(0, sample.diskTotalBytes - sample.diskUsedBytes);
    const severe = usedPct >= 95 || (sample.diskTotalBytes >= 20 * GIB && free < 3 * GIB);
    const elevated = usedPct >= 88 || (sample.diskTotalBytes >= 20 * GIB && free < 10 * GIB);
    if (severe) {
      warnings.push({
        kind: "disk",
        severity: "high",
        summary: "Disk nearly full",
        detail: `${Math.round(usedPct)}% used (${formatBytes(free)} free)`,
      });
    } else if (elevated) {
      warnings.push({
        kind: "disk",
        severity: "warn",
        summary: "Low disk space",
        detail: `${Math.round(usedPct)}% used (${formatBytes(free)} free)`,
      });
    }
  }

  const cores = Math.max(1, sample.cores);
  const loadPerCore = sample.load[0] / cores;
  const coreLabel = cores === 1 ? "core" : "cores";
  if (loadPerCore >= 2.5 || (loadPerCore >= 1.8 && sample.cpuPercent >= 95)) {
    warnings.push({
      kind: "cpu",
      severity: "high",
      summary: "Heavy CPU load",
      detail: `load ${sample.load[0].toFixed(2)} on ${cores} ${coreLabel} · ${Math.round(sample.cpuPercent)}% CPU`,
    });
  } else if (loadPerCore >= 1.5 || sample.cpuPercent >= 90) {
    warnings.push({
      kind: "cpu",
      severity: "warn",
      summary: "High CPU load",
      detail: `load ${sample.load[0].toFixed(2)} on ${cores} ${coreLabel} · ${Math.round(sample.cpuPercent)}% CPU`,
    });
  }

  if (sample.engineLagMs !== null) {
    if (sample.engineLagMs >= 500) {
      warnings.push({
        kind: "engine_lag",
        severity: "high",
        summary: "Engine runtime stalled",
        detail: `${formatLag(sample.engineLagMs)} event-loop lag`,
      });
    } else if (sample.engineLagMs >= 150) {
      warnings.push({
        kind: "engine_lag",
        severity: "warn",
        summary: "Engine runtime lagging",
        detail: `${formatLag(sample.engineLagMs)} event-loop lag`,
      });
    }
  }

  const pressure: MachinePressure = warnings.some((w) => w.severity === "high")
    ? "high"
    : warnings.length > 0
      ? "warn"
      : "ok";
  return { pressure, warnings };
}

/** One engine answer, or null when it is not one. */
export function parseMachineSample(value: Json | undefined): MachineSample | null {
  const o = obj(value);
  if (!o || num(o.sampledAtMs) === undefined) return null;
  const load = Array.isArray(o.load) ? o.load : [];
  const base: Omit<MachineSample, "pressure" | "warnings"> = {
    hostName: str(o.hostName) ?? "",
    uptimeSecs: count(o.uptimeSecs),
    load: [count(load[0]), count(load[1]), count(load[2])],
    cores: Math.max(1, count(o.cores)),
    cpuPercent: Math.min(100, count(o.cpuPercent)),
    memoryUsedBytes: count(o.memoryUsedBytes),
    memoryTotalBytes: count(o.memoryTotalBytes),
    diskUsedBytes: count(o.diskUsedBytes),
    diskTotalBytes: count(o.diskTotalBytes),
    networkReceivedBytes: count(o.networkReceivedBytes),
    networkSentBytes: count(o.networkSentBytes),
    engineMemoryBytes: count(o.engineMemoryBytes),
    engineLagMs: num(o.engineLagMs) === undefined ? null : count(o.engineLagMs),
    sampledAtMs: count(o.sampledAtMs),
  };
  const parsedPressure = parsePressure(o.pressure);
  const parsedWarnings = parseWarnings(o.warnings);
  if (parsedPressure !== null && parsedWarnings !== null) {
    return { ...base, pressure: parsedPressure, warnings: parsedWarnings };
  }
  const assessed = assessMachinePressure(base);
  return { ...base, ...assessed };
}

const keep = (series: number[], value: number, limit: number) => [...series, value].slice(-limit);

/** Per-second change of a counter; a reset counter (a removed interface) reads as no traffic. */
function rate(before: number, after: number, seconds: number): number {
  return seconds > 0 && after >= before ? (after - before) / seconds : 0;
}

/** `prev` with `sample` added: rates from the sample before, each series at most `limit` long. */
export function nextStats(
  prev: MachineStats | null,
  sample: MachineSample,
  limit = STATS_HISTORY,
): MachineStats {
  const memory = sample.memoryTotalBytes > 0 ? (100 * sample.memoryUsedBytes) / sample.memoryTotalBytes : 0;
  if (!prev) return { latest: sample, cpu: [sample.cpuPercent], memory: [memory], down: [], up: [] };
  const seconds = (sample.sampledAtMs - prev.latest.sampledAtMs) / 1000;
  return {
    latest: sample,
    cpu: keep(prev.cpu, sample.cpuPercent, limit),
    memory: keep(prev.memory, memory, limit),
    down: keep(
      prev.down,
      rate(prev.latest.networkReceivedBytes, sample.networkReceivedBytes, seconds),
      limit,
    ),
    up: keep(prev.up, rate(prev.latest.networkSentBytes, sample.networkSentBytes, seconds), limit),
  };
}

const EMPTY: MachineStatsState = { stats: null, error: null };
const states = new Map<string, MachineStatsState>();
const listeners = new Map<string, Set<() => void>>();
const pollers = new Map<string, ReturnType<typeof setTimeout> | "asking">();

function publish(host: string, next: MachineStatsState) {
  states.set(host, next);
  for (const listener of listeners.get(host) ?? []) listener();
}

/** Why a machine has no stats to show, in the card's words. */
export function statsErrorText(error: unknown): string {
  const text = errorText(error);
  const unknownMethod = error instanceof RpcError && error.code === METHOD_NOT_FOUND;
  if (unknownMethod || /method not found|not permitted|-32601/i.test(text)) {
    return "This machine's RustCode is too old for live stats. Update it to see them.";
  }
  return text;
}

async function poll(host: string) {
  pollers.set(host, "asking");
  try {
    const answer = await requestOn(host, Method.machineStats, {}, STATS_TIMEOUT_MS);
    const sample = parseMachineSample(answer);
    const error = str(obj(answer)?.error);
    if (sample) publish(host, { stats: nextStats(states.get(host)?.stats ?? null, sample), error: null });
    else publish(host, { stats: states.get(host)?.stats ?? null, error: error ?? "No stats in the answer." });
  } catch (error) {
    publish(host, { stats: states.get(host)?.stats ?? null, error: statsErrorText(error) });
  }
  if (!listeners.get(host)?.size) {
    pollers.delete(host);
    return;
  }
  pollers.set(
    host,
    setTimeout(() => void poll(host), STATS_POLL_MS),
  );
}

function subscribe(host: string, listener: () => void): () => void {
  let set = listeners.get(host);
  if (!set) {
    set = new Set();
    listeners.set(host, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    const timer = pollers.get(host);
    if (!set.size && timer !== undefined && timer !== "asking") {
      clearTimeout(timer);
      pollers.delete(host);
    }
  };
}

/** The live stats of `host` (`""` is this computer), asked for every few seconds while mounted and enabled. */
export function useMachineStats(host: string, enabled = true): MachineStatsState {
  const listen = useCallback(
    (listener: () => void) => (enabled ? subscribe(host, listener) : () => undefined),
    [host, enabled],
  );
  const state = useSyncExternalStore(
    listen,
    () => states.get(host) ?? EMPTY,
    () => EMPTY,
  );
  useEffect(() => {
    if (enabled && !pollers.has(host)) void poll(host);
  }, [host, enabled]);
  return state;
}

/** Highest warning severity for one resource kind, or null when clear. */
export function machineWarningSeverity(
  warnings: readonly MachineWarning[],
  kind: MachineWarningKind,
): "warn" | "high" | null {
  let found: "warn" | "high" | null = null;
  for (const warning of warnings) {
    if (warning.kind !== kind) continue;
    if (warning.severity === "high") return "high";
    found = "warn";
  }
  return found;
}

/** The last stats read from `host`, without asking for more. */
export function lastMachineStats(host: string): MachineStats | null {
  return states.get(host)?.stats ?? null;
}

const UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];

/** Bytes as the card shows them: `906 B`, `8.4 KiB`, `24.5 GiB`. */
export function formatBytes(bytes: number): string {
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(1)} ${UNITS[unit]}`;
}

/** Compact used/total pair sharing one trailing unit when both land in the same scale, e.g. `2.2 / 7.7 GiB`. */
export function formatBytePair(used: number, total: number): string {
  let scale = 0;
  let totalScaled = Math.max(0, total);
  while (totalScaled >= 1024 && scale < UNITS.length - 1) {
    totalScaled /= 1024;
    scale++;
  }
  const usedScaled = Math.max(0, used) / 1024 ** scale;
  const fmt = (n: number) => (scale === 0 || n >= 100 ? String(Math.round(n)) : n.toFixed(1));
  return `${fmt(usedScaled)} / ${fmt(totalScaled)} ${UNITS[scale]}`;
}

/** How long the engine's runtime made a request wait, as `0.4 ms`, `35 ms` or `1.2 s`. */
export function formatLag(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)} s`;
  return ms < 10 ? `${ms.toFixed(1)} ms` : `${Math.round(ms)} ms`;
}

/** The engine's own memory and runtime lag in one line, or null from an engine that sends neither. */
export function engineHealth(sample: MachineSample): string | null {
  if (sample.engineMemoryBytes <= 0) return null;
  const memory = `Engine ${formatBytes(sample.engineMemoryBytes)}`;
  return sample.engineLagMs === null ? memory : `${memory} · ${formatLag(sample.engineLagMs)} lag`;
}

/** Time since boot, as `2d 10h`, `3h 12m` or `5m`. */
export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}
