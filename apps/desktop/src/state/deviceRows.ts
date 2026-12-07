// What the app says about a machine beside the sidebar's thread list: the
// platform's glyph, the state as a word, the route once, the threads that run
// on it out of its own, and how long ago a machine that is away last answered.
// The words are decided here, so they are tested without a window
// (docs/desktop.md › Several machines). An old RustCode on the other end is a
// sentence, not a silent connection failure.

import type { AccessLevel, RemoteDevice } from "../acp/remote";
import {
  DEV_APP_VERSION,
  type Machine,
  machineReconnecting,
  platformName,
  reasonLabel,
  routeName,
} from "./machines";

export interface DeviceStatus {
  /** The chip's words: short, because the row is narrow. */
  label: string;
  tone: "ok" | "warn" | "bad" | "idle";
}

/** The state as the row's chip: `Connected`, `Connecting`, `Reconnecting…`, `Offline`, `Needs pairing`. */
export function deviceStatus(machine: Pick<Machine, "state" | "retryInSecs" | "reason">): DeviceStatus {
  switch (machine.state) {
    case "connected":
      return { label: "Connected", tone: "ok" };
    case "connecting":
      return { label: "Connecting", tone: "idle" };
    case "offline":
      // On its own retry clock the machine is coming back by itself, which is
      // not the failure a plain `Offline` chip reads as (issue 3487).
      return machineReconnecting(machine)
        ? { label: "Reconnecting…", tone: "idle" }
        : { label: "Offline", tone: "warn" };
    case "unavailable":
      // A route answered and the machine would not serve: say what it said.
      return { label: reasonLabel(machine.reason), tone: "warn" };
    case "needsPairing":
      return { label: "Needs pairing", tone: "bad" };
    case "stopped":
      return { label: "Not connected", tone: "idle" };
  }
}

/** The route and the address it dials, for the machine's own card. */
export function deviceRoute(machine: Pick<Machine, "route">): string {
  if (!machine.route) return "No route saved";
  return `${routeName(machine.route)} · ${machine.route.address}`;
}

/**
 * The version sentence when the two ends differ: `Studio runs 1.29.0, this Mac
 * 1.29.1`. Nothing when they agree, when either is unknown, or in a dev build,
 * which is stamped `0.1.0` and would make every machine look newer.
 */
export function versionLine(
  name: string,
  remote: string | null | undefined,
  local: string | null | undefined,
  self: string,
): string | null {
  if (!remote || !local || remote === local || local === DEV_APP_VERSION) return null;
  const thisComputer = self.charAt(0).toLowerCase() + self.slice(1);
  return `${name} runs ${remote}, ${thisComputer} ${local}`;
}

/** The platform as the card says it, with a fallback that does not leave a gap. */
export function devicePlatform(platform: string): string {
  return platformName(platform) ?? "Unknown platform";
}

/** Which computer may reach which, between this one and a saved machine. */
export interface MachineAccess {
  /** This computer can see and run threads on the machine (it holds a pairing for it). */
  outbound: boolean;
  /** The machine's paired device on this computer, when it may reach this one. */
  inbound: RemoteDevice | null;
  /** The direction in a few words, for the row's chip. */
  label: string;
  /** What each side can do, as the settings page says it. */
  outboundText: string;
  inboundText: string;
}

/**
 * The access between this computer and `machine`. This computer reaches the machine while it holds
 * a pairing for it; the machine reaches this one while this computer's gateway lists a paired
 * device with the machine's own host id. Each is revoked on its own side: Forget here, Revoke in
 * Remote access there.
 */
export function machineAccess(
  machine: Pick<Machine, "id" | "name" | "displayName" | "state">,
  devices: readonly RemoteDevice[],
): MachineAccess {
  const name = machine.displayName?.trim() || machine.name;
  const outbound = machine.state !== "needsPairing";
  const inbound = devices.find((device) => device.hostId === machine.id) ?? null;
  const label = outbound && inbound ? "Both ways" : outbound || inbound ? "One way" : "No access";
  return {
    outbound,
    inbound,
    label,
    outboundText: outbound
      ? `This computer can see and run threads on ${name}. Remove machine ends the access both ways.`
      : `This computer's pairing with ${name} ended, so it cannot reach it. Pair it again.`,
    inboundText: inbound
      ? `${name} ${accessSentence(inbound.access ?? "full")} Revoke ends only this direction; Remove machine ends both.`
      : `${name} cannot reach this computer. Allow pairs it back over the connection this computer already has.`,
  };
}

/** What a paired computer at `level` may do here, as a sentence after its name. */
export function accessSentence(level: AccessLevel): string {
  switch (level) {
    case "none":
      return "is paired but may not reach threads on this computer.";
    case "read":
      return "can read threads on this computer, not start or change them.";
    case "threads":
      return "can start and run threads on this computer, not change its settings or run commands.";
    case "full":
      return "can see and run all threads on this computer and change its settings.";
  }
}

/** The access picker's choices. */
export const ACCESS_OPTIONS: { value: AccessLevel; label: string }[] = [
  { value: "read", label: "Read-only" },
  { value: "threads", label: "Threads" },
  { value: "full", label: "Full" },
  { value: "none", label: "No access" },
];
