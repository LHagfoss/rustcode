/**
 * Live load of one machine for the machine stats card (`ui/MachineStatsCard.tsx`): the engine's
 * `_rustcode/machine/stats` (`engine/src/acp/machine_stats.rs`) asked every couple of seconds while
 * a card is open, on this computer or a paired one. Network counters arrive as totals; two answers
 * make a rate. Each machine keeps its recent history here, so reopening a card shows the last
 * minute rather than an empty chart.
 */

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { type Json, num, obj, str } from "../acp/jsonrpc";
import { Method } from "../acp/types";
import { requestOn } from "./hostMachines";
import { errorText } from "./store";

/** How often an open card asks. */
export const STATS_POLL_MS = 2000;
/** How many samples each chart keeps: a minute at the poll rate. */
export const STATS_HISTORY = 30;
const STATS_TIMEOUT_MS = 8000;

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

/** One engine answer, or null when it is not one. */
export function parseMachineSample(value: Json | undefined): MachineSample | null {
  const o = obj(value);
  if (!o || num(o.sampledAtMs) === undefined) return null;
  const load = Array.isArray(o.load) ? o.load : [];
  return {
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
  if (/method not found|not permitted|-32601/i.test(text)) {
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

/** The live stats of `host` (`""` is this computer), asked for every few seconds while the caller is mounted. */
export function useMachineStats(host: string): MachineStatsState {
  const listen = useCallback((listener: () => void) => subscribe(host, listener), [host]);
  const state = useSyncExternalStore(listen, () => states.get(host) ?? EMPTY);
  useEffect(() => {
    if (!pollers.has(host)) void poll(host);
  }, [host]);
  return state;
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

/** Reset every machine's history and stop asking: tests only. */
export function resetMachineStatsForTests() {
  for (const timer of pollers.values()) if (timer !== "asking") clearTimeout(timer);
  pollers.clear();
  states.clear();
  listeners.clear();
}
