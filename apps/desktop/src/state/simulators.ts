/**
 * The Simulator panel's state: each machine's iOS Simulators and Android
 * emulators (`_rustcode/simulator/*` on that machine's engine), the device
 * the panel shows, and its newest streamed screen.
 */

import { create } from "zustand";
import { type JsonObject, obj, str } from "../acp/jsonrpc";
import { readStorage, writeStorage } from "../lib/storage";
import { machineRequest } from "./settingsScope";

export type SimulatorPlatform = "ios" | "android";

export interface SimulatorDevice {
  id: string;
  name: string;
  platform: SimulatorPlatform;
  runtime: string;
  booted: boolean;
  physical: boolean;
}

export interface SimulatorStatus {
  ios: boolean;
  iosReason: string | null;
  axe: boolean;
  axeInstall: string;
  android: boolean;
  androidReason: string | null;
}

export interface SimulatorFrame {
  data: string;
  mimeType: string;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  timestampMs: number;
}

/** One input, with `x` and `y` as fractions of the screen. */
export type SimulatorInput =
  | { action: "tap"; x: number; y: number }
  | { action: "long_press"; x: number; y: number; durationMs?: number }
  | { action: "swipe"; x: number; y: number; endX: number; endY: number; durationMs?: number }
  | { action: "type"; text: string }
  | { action: "key"; key: string }
  | { action: "button"; button: string };

export interface MachineSimulators {
  status: SimulatorStatus | null;
  devices: SimulatorDevice[];
  loading: boolean;
  error: string | null;
}

export interface SimulatorScreen {
  frame: SimulatorFrame | null;
  error: string | null;
}

interface SimulatorStore {
  byHost: Record<string, MachineSimulators>;
  /** The machine and device the panel shows. */
  host: string | null;
  deviceId: string | null;
  /** `host\u0000deviceId` → its newest screen. */
  screens: Record<string, SimulatorScreen>;
  /** Devices booting or shutting down, by the same key. */
  busy: Record<string, "booting" | "stopping">;
}

const STORAGE_KEY = "rustcode.simulator";
const LIST_TIMEOUT_MS = 30_000;
const BOOT_TIMEOUT_MS = 260_000;
const INPUT_TIMEOUT_MS = 60_000;

export const screenKey = (host: string, deviceId: string) => `${host}\u0000${deviceId}`;

function savedChoice(): { host: string | null; deviceId: string | null } {
  const saved = obj(parseJson(readStorage(STORAGE_KEY)));
  return { host: str(saved?.host) ?? null, deviceId: str(saved?.deviceId) ?? null };
}

function parseJson(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export const useSimulators = create<SimulatorStore>(() => ({
  byHost: {},
  ...savedChoice(),
  screens: {},
  busy: {},
}));

const EMPTY: MachineSimulators = { status: null, devices: [], loading: false, error: null };

function patchHost(host: string, patch: Partial<MachineSimulators>): void {
  useSimulators.setState((s) => ({
    byHost: { ...s.byHost, [host]: { ...(s.byHost[host] ?? EMPTY), ...patch } },
  }));
}

function patchScreen(key: string, patch: Partial<SimulatorScreen>): void {
  useSimulators.setState((s) => ({
    screens: { ...s.screens, [key]: { ...(s.screens[key] ?? { frame: null, error: null }), ...patch } },
  }));
}

function setBusy(key: string, state: "booting" | "stopping" | null): void {
  useSimulators.setState((s) => {
    const busy = { ...s.busy };
    if (state) busy[key] = state;
    else delete busy[key];
    return { busy };
  });
}

/** Show `deviceId` on `host` in the panel, and remember the choice. */
export function chooseSimulator(host: string, deviceId: string | null): void {
  useSimulators.setState({ host, deviceId });
  writeStorage(STORAGE_KEY, JSON.stringify({ host, deviceId }));
}

export function parseDevice(value: unknown): SimulatorDevice | null {
  const o = obj(value);
  const id = str(o?.id);
  const name = str(o?.name);
  const platform = str(o?.platform);
  if (!o || !id || !name || (platform !== "ios" && platform !== "android")) return null;
  return {
    id,
    name,
    platform,
    runtime: str(o.runtime) ?? "",
    booted: o.booted === true,
    physical: o.physical === true,
  };
}

export function parseStatus(value: unknown): SimulatorStatus | null {
  const o = obj(value);
  if (!o) return null;
  return {
    ios: o.ios === true,
    iosReason: str(o.iosReason) ?? null,
    axe: o.axe === true,
    axeInstall: str(o.axeInstall) ?? "",
    android: o.android === true,
    androidReason: str(o.androidReason) ?? null,
  };
}

export function parseFrame(value: unknown): SimulatorFrame | null {
  const o = obj(value);
  const data = str(o?.data);
  if (!o || !data) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    data,
    mimeType: str(o.mimeType) ?? "image/jpeg",
    width: num(o.width),
    height: num(o.height),
    pixelWidth: num(o.pixelWidth),
    pixelHeight: num(o.pixelHeight),
    timestampMs: num(o.timestampMs),
  };
}

function errorOf(answer: JsonObject | undefined): string | null {
  return str(answer?.error) ?? null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read `host`'s devices and what it can run. */
export async function refreshSimulators(host: string): Promise<void> {
  patchHost(host, { loading: true });
  try {
    const answer = obj(await machineRequest(host, "_rustcode/simulator/devices", {}, LIST_TIMEOUT_MS));
    const devices = (Array.isArray(answer?.devices) ? answer.devices : [])
      .map(parseDevice)
      .filter((device): device is SimulatorDevice => device !== null);
    patchHost(host, {
      status: parseStatus(answer?.status),
      devices,
      loading: false,
      error: errorOf(answer),
    });
  } catch (error) {
    patchHost(host, { loading: false, error: message(error) });
  }
}

/** Boot a device and show it; Android's id changes from `avd:` to its serial. */
export async function bootSimulator(host: string, deviceId: string): Promise<void> {
  const key = screenKey(host, deviceId);
  setBusy(key, "booting");
  patchScreen(key, { error: null });
  try {
    const answer = obj(await machineRequest(host, "_rustcode/simulator/boot", { deviceId }, BOOT_TIMEOUT_MS));
    const failed = errorOf(answer);
    if (failed) {
      patchScreen(key, { error: failed });
      return;
    }
    const booted = parseDevice(answer?.device);
    if (booted && booted.id !== deviceId && useSimulators.getState().deviceId === deviceId) {
      chooseSimulator(host, booted.id);
    }
  } catch (error) {
    patchScreen(key, { error: message(error) });
  } finally {
    setBusy(key, null);
    await refreshSimulators(host);
  }
}

export async function shutdownSimulator(host: string, deviceId: string): Promise<void> {
  const key = screenKey(host, deviceId);
  setBusy(key, "stopping");
  try {
    const answer = obj(
      await machineRequest(host, "_rustcode/simulator/shutdown", { deviceId }, LIST_TIMEOUT_MS),
    );
    patchScreen(key, { frame: null, error: errorOf(answer) });
  } catch (error) {
    patchScreen(key, { error: message(error) });
  } finally {
    setBusy(key, null);
    await refreshSimulators(host);
  }
}

/** Start or stop streaming `deviceId`'s screen from `host`. */
export async function setSimulatorStream(host: string, deviceId: string, active: boolean): Promise<void> {
  try {
    await machineRequest(host, "_rustcode/simulator/stream", { deviceId, active }, LIST_TIMEOUT_MS);
  } catch (error) {
    if (active) patchScreen(screenKey(host, deviceId), { error: message(error) });
  }
}

export async function sendSimulatorInput(
  host: string,
  deviceId: string,
  input: SimulatorInput,
): Promise<void> {
  const key = screenKey(host, deviceId);
  try {
    const answer = obj(
      await machineRequest(host, "_rustcode/simulator/input", { deviceId, input }, INPUT_TIMEOUT_MS),
    );
    const failed = errorOf(answer);
    if (failed) patchScreen(key, { error: failed });
  } catch (error) {
    patchScreen(key, { error: message(error) });
  }
}

/** One `_rustcode/simulator/frame` from `host`'s engine: a new screen, or why none came. */
export function onSimulatorFrame(params: JsonObject, host = ""): void {
  const deviceId = str(params.deviceId);
  if (!deviceId) return;
  const key = screenKey(host, deviceId);
  const frame = parseFrame(params.frame);
  if (frame) patchScreen(key, { frame, error: null });
  else patchScreen(key, { error: str(params.error) ?? "The device sent no screen." });
}
