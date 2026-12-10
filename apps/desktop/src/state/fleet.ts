// The machine fleet: every computer running RustCode that this one's pairings reach, and
// what each is called (docs/remote.md › Machine names and the fleet).
//
// Pairing is trust between two computers; this adds none. The app asks its own engine and every
// connected machine for `_rustcode/environment/sync`, which carries only names, platforms,
// versions and when a computer was last seen, and merges what comes back (the engine does the
// merge, `rustcode/engine/src/fleet.rs`): the newest rename of a computer wins, so a name chosen on
// one computer shows on all of them, and one that was offline picks it up the next time it syncs.
// A computer that is only *known* through another is listed read-only, with a Pair button.
//
// This module only orchestrates: it never decides which name is newer for a paired machine (the
// registry and the engine do, with the same rule) and never touches a token.

import { create } from "zustand";
import { type AcpConnection, arr, type Json, type JsonObject, obj, str } from "../acp/jsonrpc";
import { hasShell, shellCallWithin } from "../lib/shell";
import { readStorage, writeStorage } from "../lib/storage";
import {
  cleanMachineName,
  type Machine,
  type MachineIdentity,
  machineLinks,
  machineName,
  refreshMachines,
  setLocalIdentity,
  useMachines,
} from "./machines";
import { deliverPendingRevocations } from "./revokeEverywhere";
import { PREF, readPref, writePref } from "./sidebarPrefs";
import { connectionFor } from "./store";
import { LOCAL_HOST } from "./threadKeys";
import { isPrimaryWindow } from "./windowRole";

/**
 * The wire name of the machine sync. It keeps the word "environment" on purpose: older paired
 * computers only know this name (docs/terminology.md › Machine).
 */
export const FLEET_SYNC_METHOD = "_rustcode/environment/sync";

/** One computer, as a sync reports it. Times are ISO strings. */
export interface FleetEntry {
  hostId: string;
  name: string;
  /** When `name` was chosen by a person; null for the name the system gave. */
  nameUpdatedAt: string | null;
  platform: string;
  version: string | null;
  /** When some computer last had word from it. */
  lastSeenAt: string | null;
  /** The computer this one was learned through, when it did not tell us itself. */
  via: string | null;
  /** How busy it was at its last report about itself, as the engine sent it (`fleet/capacity.rs`). */
  capacity?: JsonObject;
}

/** What a sync answers: the computer itself and everything it knows of the others. */
export interface FleetView {
  host: FleetEntry;
  /** The name the system gives that computer, which clearing a rename returns to. */
  osName: string | null;
  entries: FleetEntry[];
}

export function parseFleetEntry(value: Json | undefined): FleetEntry | null {
  const entry = obj(value);
  const hostId = str(entry?.hostId);
  const name = str(entry?.name);
  if (!entry || !hostId || !name) return null;
  return {
    hostId,
    name,
    nameUpdatedAt: str(entry.nameUpdatedAt) ?? null,
    platform: str(entry.platform) ?? "unknown",
    version: str(entry.version) ?? null,
    lastSeenAt: str(entry.lastSeenAt) ?? null,
    via: str(entry.via) ?? null,
    ...(obj(entry.capacity) ? { capacity: obj(entry.capacity) } : {}),
  };
}

/** The host entry may have an empty id (a computer no gateway ever ran on), so it is read apart. */
export function parseFleetView(value: Json | undefined): FleetView | null {
  const root = obj(value);
  const host = obj(root?.host);
  if (!root || !host) return null;
  const hostId = str(host.hostId) ?? "";
  return {
    host: {
      hostId,
      name: str(host.name) ?? "",
      nameUpdatedAt: str(host.nameUpdatedAt) ?? null,
      platform: str(host.platform) ?? "unknown",
      version: str(host.version) ?? null,
      lastSeenAt: str(host.lastSeenAt) ?? null,
      via: null,
      ...(obj(host.capacity) ? { capacity: obj(host.capacity) } : {}),
    },
    osName: str(root.osName) ?? null,
    entries: arr(root.entries)
      .map((entry) => parseFleetEntry(entry))
      .filter((entry): entry is FleetEntry => entry !== null),
  };
}

/** A fleet entry as the wire carries it: absent fields left out, no `via` (the receiver derives it). */
export function wireEntry(entry: FleetEntry): JsonObject {
  const wire: JsonObject = { hostId: entry.hostId, name: entry.name, platform: entry.platform };
  if (entry.nameUpdatedAt) wire.nameUpdatedAt = entry.nameUpdatedAt;
  if (entry.version) wire.version = entry.version;
  if (entry.lastSeenAt) wire.lastSeenAt = entry.lastSeenAt;
  if (entry.capacity) wire.capacity = entry.capacity;
  return wire;
}

// ---------------------------------------------------------------- what a sync decides

/** The machines this computer is not paired with, known through another: read-only rows. */
export function knownOnly(
  entries: readonly FleetEntry[],
  machines: readonly Pick<Machine, "id">[],
  hidden: readonly string[] = [],
): FleetEntry[] {
  const paired = new Set(machines.map((machine) => machine.id));
  return entries
    .filter((entry) => !paired.has(entry.hostId) && !hidden.includes(entry.hostId))
    .sort((left, right) => left.name.localeCompare(right.name) || left.hostId.localeCompare(right.hostId));
}

const HIDDEN_KEY = "rustcode.hiddenKnownMachines";

function readHidden(): string[] {
  try {
    const parsed: unknown = JSON.parse(readStorage(HIDDEN_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Known machines hidden on this computer. A known machine cannot be removed here: it is paired
 * with another machine, which keeps reporting it, so Hide only stops listing it on this one.
 */
export const useHiddenKnown = create<{ ids: string[] }>(() => ({ ids: readHidden() }));

export function setKnownHidden(hostId: string, hidden: boolean) {
  const current = useHiddenKnown.getState().ids.filter((id) => id !== hostId);
  const ids = hidden ? [...current, hostId] : current;
  useHiddenKnown.setState({ ids });
  writeStorage(HIDDEN_KEY, ids.length > 0 ? JSON.stringify(ids) : null);
}

export function showHiddenKnown() {
  useHiddenKnown.setState({ ids: [] });
  writeStorage(HIDDEN_KEY, null);
}

/** The name of the computer an entry was learned through: a paired machine's, else its own entry's. */
export function viaName(
  entry: Pick<FleetEntry, "via">,
  machines: readonly Pick<Machine, "id" | "name" | "displayName">[],
  entries: readonly FleetEntry[],
): string | null {
  if (!entry.via) return null;
  const machine = machines.find((saved) => saved.id === entry.via);
  if (machine) return machineName(machine);
  return entries.find((known) => known.hostId === entry.via)?.name ?? null;
}

/**
 * The names to hand the shell: every saved machine the fleet has a rename for whose name differs
 * from the one shown. The registry applies one only when it is newer than what it has saved, so
 * an old rename arriving again changes nothing.
 */
export function fleetNameUpdates(
  entries: readonly FleetEntry[],
  machines: readonly Pick<Machine, "id" | "name" | "displayName">[],
): { id: string; name: string; updatedAt: string }[] {
  const updates: { id: string; name: string; updatedAt: string }[] = [];
  for (const machine of machines) {
    const entry = entries.find((known) => known.hostId === machine.id);
    if (!entry?.nameUpdatedAt) continue;
    if (entry.name !== machineName(machine)) {
      updates.push({ id: machine.id, name: entry.name, updatedAt: entry.nameUpdatedAt });
    }
  }
  return updates;
}

/**
 * What to do about this computer's own name, given what its engine holds: push ours when it is the
 * newer rename, adopt the engine's when another computer renamed this one more recently.
 */
export type LocalNameStep =
  | { kind: "same" }
  | { kind: "push"; entry: FleetEntry }
  | { kind: "adopt"; name: string | null; updatedAt: string };

export function reconcileLocalName(
  identity: Pick<MachineIdentity, "displayName" | "nameUpdatedAt">,
  view: Pick<FleetView, "host" | "osName">,
): LocalNameStep {
  const ours = identity.nameUpdatedAt ?? null;
  const theirs = view.host.nameUpdatedAt;
  if (ours && (!theirs || ours > theirs) && view.host.hostId) {
    const name = cleanMachineName(identity.displayName) ?? view.osName;
    // A cleared name with no system name to return to has nothing to say.
    if (!name) return { kind: "same" };
    if (name === view.host.name && !theirs) return { kind: "same" };
    return { kind: "push", entry: { ...view.host, name, nameUpdatedAt: ours } };
  }
  if (theirs && (!ours || theirs > ours)) {
    // The system's own name is the default, so it shows as no name.
    const name = view.osName && view.host.name === view.osName ? null : view.host.name;
    if (name === (identity.displayName ?? null) && ours === theirs) return { kind: "same" };
    return { kind: "adopt", name, updatedAt: theirs };
  }
  return { kind: "same" };
}

// ---------------------------------------------------------------- the store

interface FleetStore {
  /** This computer, as its engine reports itself. */
  host: FleetEntry | null;
  /** Every other computer its engine knows of, paired or not. */
  entries: FleetEntry[];
  syncedAt: number | null;
  syncing: boolean;
}

export const useFleet = create<FleetStore>(() => ({
  host: null,
  entries: [],
  syncedAt: null,
  syncing: false,
}));

/** How long one sync request may take; a computer that is slow is tried again at the next sync. */
const SYNC_TIMEOUT_MS = 10_000;

let running = false;
let again = false;

/**
 * Exchange names with this computer's engine and every connected machine, then apply what the
 * fleet agreed on: the saved names of paired machines and this computer's own. Away or older
 * machines are skipped; the next sync (a reconnect, a rename, a minute later) reaches them.
 */
export async function syncFleet(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  useFleet.setState({ syncing: true });
  try {
    do {
      again = false;
      await syncOnce();
    } while (again);
  } catch {
    // The engine did not answer; the next sync tries again.
  } finally {
    running = false;
    useFleet.setState({ syncing: false });
  }
}

async function ask(connection: AcpConnection | null, params: JsonObject): Promise<FleetView | null> {
  if (!connection) return null;
  return parseFleetView(await connection.request<Json>(FLEET_SYNC_METHOD, params, SYNC_TIMEOUT_MS));
}

/**
 * This computer's fleet id: the one the last sync learned, else asked of its engine now, for work
 * that starts before the first sync has answered.
 */
export async function ownHostId(
  askLocal: () => Promise<FleetView | null> = () => ask(connectionFor(LOCAL_HOST), {}),
): Promise<string | undefined> {
  const known = useFleet.getState().host?.hostId;
  if (known) return known;
  const view = await askLocal().catch(() => null);
  return view?.host.hostId || undefined;
}

function syncParams(view: FleetView): JsonObject {
  return { from: wireEntry(view.host), entries: view.entries.map(wireEntry) };
}

function entryWireKey(entry: FleetEntry): string {
  return JSON.stringify(wireEntry(entry));
}

function entriesByHost(view: FleetView, includeHost = false): Map<string, string> {
  const map = new Map<string, string>();
  if (includeHost && view.host.hostId) map.set(view.host.hostId, entryWireKey(view.host));
  for (const entry of view.entries) {
    map.set(entry.hostId, entryWireKey(entry));
  }
  return map;
}

function hostNameChanged(before: FleetView, after: FleetView): boolean {
  return (
    Boolean(after.host.hostId) &&
    (after.host.name !== before.host.name || after.host.nameUpdatedAt !== before.host.nameUpdatedAt)
  );
}

function viewChanged(before: FleetView, after: FleetView): boolean {
  if (hostNameChanged(before, after)) return true;
  const previous = entriesByHost(before);
  for (const entry of after.entries) {
    if (previous.get(entry.hostId) !== entryWireKey(entry)) return true;
  }
  return false;
}

function peerMissedUpdates(
  remote: FleetView,
  latest: FleetView,
  changedEntries: readonly [string, string][],
  relayHostName: boolean,
): boolean {
  const known = entriesByHost(remote, true);
  if (changedEntries.some(([hostId, key]) => known.get(hostId) !== key)) return true;
  if (!relayHostName) return false;
  const seenHost =
    remote.host.hostId === latest.host.hostId
      ? remote.host
      : remote.entries.find((entry) => entry.hostId === latest.host.hostId);
  return (
    !seenHost || seenHost.name !== latest.host.name || seenHost.nameUpdatedAt !== latest.host.nameUpdatedAt
  );
}

/**
 * Send `view` to every connected peer at once and merge each answer into this computer's engine as
 * it arrives, one merge at a time. A peer that is slow or away holds up only its own answer: the
 * others are merged without waiting for it. An answer from a computer that is not the one saved
 * under that id is not merged. After the round, any reachable peer that missed entries merged from
 * the others receives the updated view in a second concurrent round. Answers the view after the
 * last merge.
 */
export async function exchangeWithPeers<C>(
  peers: readonly { id: string; connection: C }[],
  view: FleetView,
  askPeer: (connection: C, params: JsonObject) => Promise<FleetView | null>,
  merge: (remote: FleetView) => Promise<FleetView | null>,
): Promise<FleetView> {
  const params = syncParams(view);
  let latest = view;
  let merging: Promise<void> = Promise.resolve();
  const answered: { id: string; connection: C; remote: FleetView }[] = [];
  const contributed = new Set<string>();
  await Promise.allSettled(
    peers.map(async ({ id, connection }) => {
      const remote = await askPeer(connection, params);
      if (!remote || (remote.host.hostId && remote.host.hostId !== id)) return;
      answered.push({ id, connection, remote });
      merging = merging.then(async () => {
        const before = latest;
        const next = await merge(remote).catch(() => null);
        if (!next) return;
        if (viewChanged(before, next)) contributed.add(id);
        latest = next;
      });
      await merging;
    }),
  );
  if (latest === view || contributed.size === 0 || answered.length < 2) return latest;
  const initialEntries = entriesByHost(view);
  const changedEntries: [string, string][] = [];
  for (const entry of latest.entries) {
    const key = entryWireKey(entry);
    if (initialEntries.get(entry.hostId) !== key) changedEntries.push([entry.hostId, key]);
  }
  const relayHostName = hostNameChanged(view, latest);
  if (changedEntries.length === 0 && !relayHostName) return latest;
  const targets = answered.filter(
    ({ id, remote }) =>
      (contributed.size > 1 || !contributed.has(id)) &&
      peerMissedUpdates(remote, latest, changedEntries, relayHostName),
  );
  if (targets.length === 0) return latest;
  const nextParams = syncParams(latest);
  await Promise.allSettled(targets.map(({ connection }) => askPeer(connection, nextParams)));
  return latest;
}

function keepView(view: FleetView): void {
  useFleet.setState({ host: view.host, entries: view.entries, syncedAt: Date.now() });
  const self = view.host.hostId;
  if (self && readPref<string>(PREF.selfHost, "") !== self) writePref(PREF.selfHost, self);
}

async function syncOnce(): Promise<void> {
  const local = connectionFor(LOCAL_HOST);
  let view = await ask(local, {});
  if (!view) return;
  if (!isPrimaryWindow()) {
    keepView(view);
    return;
  }
  await deliverPendingRevocations();

  // This computer's own rename goes to its engine first, so every peer below hears it.
  const step = reconcileLocalName(useMachines.getState().local, view);
  if (step.kind === "push") {
    view = (await ask(local, { entries: [wireEntry(step.entry)] })) ?? view;
  }

  const peers = machineLinks().flatMap((link) =>
    link.connection ? [{ id: link.machine.id, connection: link.connection }] : [],
  );
  view = await exchangeWithPeers(peers, view, ask, (remote) =>
    ask(local, { from: wireEntry(remote.host), entries: remote.entries.map(wireEntry) }),
  );

  const machines = useMachines.getState().machines;
  if (hasShell()) {
    const names = fleetNameUpdates(view.entries, machines);
    if (names.length > 0) {
      try {
        const changed = await shellCallWithin<string[]>(SYNC_TIMEOUT_MS, "machines_apply_fleet", { names });
        if (changed.length > 0) await refreshMachines();
      } catch {
        // The registry could not be written; the engine still has the names.
      }
    }
  }
  const adopt = reconcileLocalName(useMachines.getState().local, view);
  if (adopt.kind === "adopt") setLocalIdentity({ displayName: adopt.name, nameUpdatedAt: adopt.updatedAt });

  keepView(view);
}

// ---------------------------------------------------------------- when it runs

/** How often a sync repeats while the app is open: names, versions and last-seen times drift. */
const SYNC_EVERY_MS = 60_000;
/** A burst of changes (several machines connecting at once) becomes one sync. */
const SETTLE_MS = 800;

/** What changes should start a sync: a rename here, a machine's name or its link coming up or down. */
export function fleetSignature(
  local: Pick<MachineIdentity, "displayName" | "nameUpdatedAt">,
  machines: readonly Pick<Machine, "id" | "displayName" | "state">[],
): string {
  return JSON.stringify([
    local.displayName ?? null,
    local.nameUpdatedAt ?? null,
    machines.map((machine) => [machine.id, machine.displayName ?? null, machine.state === "connected"]),
  ]);
}

let started = false;

/** Start syncing the fleet: once the app has its engine, then on every change and every minute. */
export function startFleetSync(): void {
  if (started) return;
  started = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void syncFleet(), SETTLE_MS);
  };
  let signature = fleetSignature(useMachines.getState().local, useMachines.getState().machines);
  useMachines.subscribe((state) => {
    const next = fleetSignature(state.local, state.machines);
    if (next === signature) return;
    signature = next;
    soon();
  });
  setInterval(() => void syncFleet(), SYNC_EVERY_MS);
  soon();
}

/** A report older than this is stale (`fleet/capacity.rs` `FRESH_SECS`). */
const CAPACITY_FRESH_SECS = 180;

/**
 * A machine's capacity as `list_machines` shows it, with its age and whether it is stale, or null
 * when it never reported one.
 */
export function capacityRow(capacity: JsonObject | undefined, now = Date.now()): JsonObject | null {
  const at = Date.parse(str(capacity?.at) ?? "");
  if (!capacity || !Number.isFinite(at)) return null;
  const age = Math.max(0, Math.round((now - at) / 1000));
  const count = (value: Json | undefined) => (typeof value === "number" && value >= 0 ? value : 0);
  return {
    cores: count(capacity.cores),
    load1: count(capacity.load1Hundredths) / 100,
    memory_free_mb: count(capacity.memoryFreeMb),
    on_battery: typeof capacity.onBattery === "boolean" ? capacity.onBattery : null,
    running_turns: count(capacity.runningTurns),
    at: str(capacity.at) ?? null,
    age_secs: age,
    stale: age > CAPACITY_FRESH_SECS,
  };
}
