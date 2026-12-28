import { readSessionPages } from "./sessionPages";
import { captureUnorderedStatuses } from "./sidebarEvents";
import { guardListedSnooze } from "./threadNotices";
import { guardListedFolder } from "./threadOpen";
import { guardListedStatus } from "./threadStatus";
// The other computers this app is paired with (Settings › Machines). One
// saved machine is one entry, reached over an ordered list of routes; the
// app's Rust shell runs a supervisor per machine and relays its ACP here, and
// this module holds what the page shows: the machines, where each connection
// stands, and one ACP client per machine (the same class the local engine
// uses), so a connected machine's `session/list` gives its thread count.
//
// The store routes every thread operation over the same connection this module
// opens (`state/store.ts` `connectionFor`), and the sidebar lists each machine's
// threads in one group (docs/desktop.md › Several machines).
//
// A machine is a computer, a route is one way to reach it, and the server is
// what runs on it (docs/terminology.md).

import {
  type MachineIdentity,
  machineName,
  mergeDiscovered,
  readLocalIdentity,
  routeChangeNotices,
  toldRouteChanges,
} from "./machineLabels";

export {
  cleanMachineName,
  codeCheckOverdue,
  codeComplete,
  codeDigits,
  DEV_APP_VERSION,
  defaultSelfName,
  forgetLocalAppVersion,
  isLocalForward,
  LOCAL_MACHINE_ID,
  lastSeen,
  localAppVersion,
  localIdentity,
  MACHINE_ICONS,
  MACHINE_TINTS,
  type MachineIcon,
  type MachineIdentity,
  type MachineTint,
  machineGlyph,
  machineIconOf,
  machineLine,
  machineName,
  machineReconnecting,
  machineTint,
  machineTintOf,
  mergeDiscovered,
  offlineSinceLabel,
  platformIcon,
  platformName,
  type RouteChangeNotice,
  reasonLabel,
  routeChangeNotices,
  routeLabel,
  routeName,
  selfName,
  setLocalIdentity,
  setMachineDisplayName,
  setMachineIcon,
  stateLabel,
  stateTone,
  threadCount,
  threadLabel,
  updateAdvice,
  useLocalIdentity,
  useMachineReconnecting,
  versionSkew,
} from "./machineLabels";

import type { ConnectOffer, SshStep } from "./machineConnect";

export {
  type ConnectOffer,
  cancelConnectCode,
  connectOverSsh,
  connectWithCode,
  createConnectCode,
  dismissSsh,
  followConnectCode,
  listSshConfigHosts,
  pairBackNotice,
  parseConnectOffer,
  SSH_DEADLINE_MS,
  type SshConfigHost,
  type SshRun,
  type SshStep,
} from "./machineConnect";

import { create } from "zustand";
import { AcpConnection, type JsonObject, obj, str } from "../acp/jsonrpc";
import { fetchHubMachines, isTauri, MachineTransport } from "../acp/transport";
import { Method, parseSessionList, type SessionSummary } from "../acp/types";
import type { Op } from "../lib/op";
import { hasMachines, hasShell, isHubTransport, shellCall, shellCallWithin } from "../lib/shell";
import { withTimeout } from "../lib/withTimeout";
import { startHubLinkRetry } from "./hubLinkRetry";
import {
  forgetMachineCache,
  forgetTranscript,
  listedMirrorRows,
  loadThreadList,
  saveThreadList,
} from "./machineCache";
import { type LinkState, LinkTable, linkConnection, linkMachineState } from "./machineLink";
import { loadMirroredEntries, MAX_MIRRORED_ROWS, mirrorThreadList, withMirroredRows } from "./machineMirror";
import { forgetMachineOutbox, forgetThreadOutbox } from "./machineOutbox";
import type {
  AskView,
  DiscoveredMachine,
  Discovery,
  GatewayService,
  Machine,
  MachineForward,
  MachineReason,
  MachineRoute,
  MachineRouteChange,
  MachineState,
  Pairing,
  PathRustcode,
  RouteProbe,
  ServerService,
} from "./machineTypes";
import { configureQueuedPromptReceipts } from "./queuedPromptReceipt";
import { engineBusy } from "./runState";
import { reconcileRunState } from "./runStatePoll";
import {
  askConfirm,
  deferAnnouncement,
  errorText,
  flushMachineOutbox,
  hasCompleteThreadList,
  isKeptUnlisted,
  isTombstoned,
  keptUnlisted,
  machineInitializeParams,
  noteThreadList,
  settleKeptUnlisted,
  toast,
  tombstoneThread,
  useApp,
} from "./store";
import { splitThreadKey, threadKey } from "./threadKeys";

export type {
  AskView,
  DiscoveredMachine,
  Discovery,
  GatewayService,
  Machine,
  MachineForward,
  MachineReason,
  MachineRoute,
  MachineRouteChange,
  MachineState,
  Pairing,
  PathRustcode,
  RouteProbe,
  ServerService,
};

/**
 * How long the shell may take to check the code with the machine before the
 * page says it did not hear back. The exchange itself is bounded in the shell
 * (`CONNECT_TIMEOUT`, ten seconds) and so is the token write after it (ten
 * seconds more), so this is longer than the worst case that answers; a command
 * that never returns — a credential store waiting for an unlock, a shell that
 * went away — must not leave the page on a spinner (issue 3325).
 */
export const PAIR_DEADLINE_MS = 30_000;

/** Run a simple operation, preserving its caller's return value and failure policy. */
async function runOp<T>(key: "serverInstall" | "serverLink" | "probe", action: () => Promise<T>): Promise<T> {
  useMachines.setState({ [key]: { status: "running" } });
  try {
    const result = await action();
    useMachines.setState({ [key]: { status: "idle" } });
    return result;
  } catch (error) {
    useMachines.setState({ [key]: { status: "failed", error: errorText(error) } });
    throw error;
  }
}

interface MachinesStore {
  /** The first `machines_list` came back (or failed). */
  ready: boolean;
  error: string | null;
  machines: Machine[];
  /**
   * When each machine was first seen away, in ms: what an offline answer says
   * ("Studio is offline since 09:12"). Seeded from `lastConnectedAt` the first
   * time a machine is seen offline, so it reads as the last time it answered.
   */
  offlineSince: Record<string, number>;
  /** Each connected machine's thread count, from its own `session/list`. */
  counts: Record<string, number>;
  listFailed: Record<string, boolean>;
  diskCopies: Record<string, ReadonlySet<string>>;
  /** Last successfully fetched thread list per machine, retained across disconnects. */
  sessions: Record<string, SessionSummary[]>;
  discovered: DiscoveredMachine[] | null;
  discovery: Op;
  pairing: Op<Pairing>;
  /** The connect code this computer shows for another one, while it is open. */
  connectOffer: ConnectOffer | null;
  /** Creating and redeeming share the busy state used by the Add machine UI. */
  connect: Op;
  /** The connection over SSH in progress, or the last one: its steps as they go. */
  ssh: Op<{ steps: SshStep[]; notice?: string }>;
  /** This computer's RustCode server as a background service, once asked. */
  server: ServerService | null;
  /** This computer's own name and icon, kept here because it is not paired. */
  local: MachineIdentity;
  /** An install is running now. */
  serverInstall: Op;
  /** Pointing the `rustcode` on PATH at this app's engine is running now. */
  serverLink: Op;
  /** A route test is running now. */
  probe: Op;
  /** The Add machine dialog is open (Settings › Machines, or the new-thread selector asked). */
  incomingConnectCode?: string;
  addOpen: boolean;
}

export const useMachines = create<MachinesStore>(() => ({
  ready: false,
  error: null,
  machines: [],
  offlineSince: {},
  counts: {},
  listFailed: {},
  diskCopies: {},
  sessions: {},
  discovered: null,
  discovery: { status: "idle" },
  pairing: { status: "idle" },
  connectOffer: null,
  connect: { status: "idle" },
  ssh: { status: "idle" },
  server: null,
  serverInstall: { status: "idle" },
  serverLink: { status: "idle" },
  probe: { status: "idle" },
  addOpen: false,
  local: readLocalIdentity(),
}));

// What a machine last listed is kept on this computer, so its rows survive the machine going
// away and the app restarting (`state/machineCache.ts`). A live read replaces the rows in memory,
// and this keeps the newest of them.
useMachines.subscribe((state, prev) => {
  if (state.sessions === prev.sessions) return;
  for (const [host, rows] of Object.entries(state.sessions)) {
    if (rows === prev.sessions[host]) continue;
    if (hasCompleteThreadList(host)) saveThreadList(host, rows);
    // Only a machine that answers is mirrored: the rows of one that is away are this computer's
    // own copy, not something the machine said (`state/machineMirror.ts`).
    if (state.machines.find((machine) => machine.id === host)?.state === "connected") {
      mirrorThreadList(host, rows);
    }
  }
});

// ---------------------------------------------------------------- the shell

/** Each saved machine's link, moved only through `transitionLink` (`state/machineLink.ts`). */
const links = new LinkTable();

/** Hear when a machine's connection opens or drops, so the store can route its threads there. */
const linkListeners = new Set<(id: string, connection: AcpConnection | null) => void>();
/** A hub-served app's own attempts at a dropped link, one per machine. */
const hubRetries = new Map<string, ReturnType<typeof startHubLinkRetry>>();
/** Hear when a machine connection completes its initial thread-list read. */
const threadsReadyListeners = new Set<(id: string, connection: AcpConnection) => void>();
const threadsReadConnections = new WeakSet<AcpConnection>();
let started = false;
/** Counts asks, so an answer that arrives after Cancel is ignored. */
let asks = 0;

/**
 * A name for one ask, made here rather than by the machine: the request has to
 * be cancellable before the machine has answered, and only this page can name
 * it that early. Plain ASCII, because it travels as a command argument.
 */
export function newAskId(): string {
  asks += 1;
  return `ask-${Date.now().toString(36)}-${asks}`;
}

/**
 * The waits between first-read attempts at app start: 1, 2, 4, 8, 16 and 30
 * seconds, then the app stops trying and the Machines page reads again when it
 * is opened. The same doubling idea the supervisors use, bounded to a start.
 */
export const START_RETRY_WAITS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

/** The app's own wait; a test passes one that does not sleep. */
async function waitMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Read until the shell answers: `read` says whether it did, and is called once,
 * then again after each of `START_RETRY_WAITS_MS`. Answers at the first truthy
 * read, so a shell that is up at once costs no wait.
 */
export async function readUntilAnswering(
  read: () => Promise<boolean>,
  wait: (ms: number) => Promise<void> = waitMs,
): Promise<void> {
  if (await read()) return;
  for (const ms of START_RETRY_WAITS_MS) {
    await wait(ms);
    if (await read()) return;
  }
}

/**
 * Read the saved machines once, then let each one's supervisor reach the app.
 * Called when the app starts; a machine saved later is picked up by
 * `refreshMachines`.
 *
 * The first read can fail while the shell is still coming up (the registry
 * being written, a config folder that is not there yet). Giving up there would
 * leave every paired machine without a supervisor until a page asked, which is
 * how a machine stayed away after an app update: try again instead, and stop as
 * soon as one read answers.
 */
export async function startMachines(): Promise<void> {
  if (started || !hasMachines()) return;
  started = true;
  await readUntilAnswering(async () => {
    await refreshMachinesInBackground();
    return !useMachines.getState().error;
  });
}

/**
 * How long the app waits on the shell before a Machines page shows an error
 * instead of a spinner. A machine that is away must never hold the page: the
 * shell reads and writes its own files, so a few seconds is generous.
 */
export const SHELL_READ_MS = 10_000;
/** Bonjour browses for a few seconds; the rest is the overlay rows. */
const DISCOVER_MS = 20_000;
/** `rc server status --json` starts a process. */
const SERVER_STATUS_MS = 15_000;
/** One task per machine runs in parallel, each with its own connect timeout. */
export const PROBE_MS = 45_000;

let latestMachineRead: Promise<void> | undefined;
let machineReadId = 0;
let machineListChangedTimer: ReturnType<typeof setTimeout> | undefined;

function scheduleMachineRefresh(): void {
  if (!isTauri() || machineListChangedTimer !== undefined) return;
  machineListChangedTimer = setTimeout(() => {
    machineListChangedTimer = undefined;
    void refreshMachines();
  }, 100);
}

export function refreshMachinesInBackground(): Promise<void> {
  return latestMachineRead ?? refreshMachines();
}

export function refreshMachines(): Promise<void> {
  const id = ++machineReadId;
  const read = readMachines(id).finally(() => {
    if (machineReadId === id) latestMachineRead = undefined;
  });
  latestMachineRead = read;
  return read;
}

async function readMachines(id: number): Promise<void> {
  if (!hasMachines()) return;
  try {
    const hub = isHubTransport();
    const listed = hub
      ? await fetchHubMachines()
      : await shellCallWithin<Machine[]>(SHELL_READ_MS, "machines_list");
    if (id !== machineReadId) return;
    const state = useMachines.getState();
    const previous = new Map(state.machines.map((machine) => [machine.id, machine]));
    const machines = listed.map((machine) => {
      const before = previous.get(machine.id);
      if (!before) noteThreadList(machine.id, false);
      return before && JSON.stringify(before) === JSON.stringify(machine) ? before : machine;
    });
    const machineIds = new Set(machines.map((machine) => machine.id));
    const unchanged =
      machines.length === state.machines.length &&
      machines.every((machine, index) => machine === state.machines[index]);
    const now = Date.now();
    const since = { ...state.offlineSince };
    // A machine that was removed leaves nothing behind.
    for (const id of Object.keys(since)) {
      if (!machineIds.has(id)) delete since[id];
    }
    for (const machine of machines) {
      if (machine.state === "connected") {
        delete since[machine.id];
        continue;
      }
      // The first time this window sees it away: the last time it answered is
      // the closest the shell gives to when it stopped.
      if (since[machine.id] === undefined) {
        const last = Date.parse(machine.lastConnectedAt ?? "");
        since[machine.id] = Number.isNaN(last) ? now : last;
      }
    }
    // A machine this run has not listed yet draws the threads this computer last read from it, so
    // an offline one keeps its rows (and a reconnect replaces them: `readThreads`).
    const cached: Record<string, SessionSummary[]> = {};
    const pendingConnect = (machine: Machine) => {
      const link = links.get(machine.id);
      return (
        machine.state === "connecting" ||
        machine.state === "connected" ||
        (machine.state === "stopped" && (!link || link.phase === "opening"))
      );
    };
    for (const machine of machines) {
      if (state.sessions[machine.id]) continue;
      if (pendingConnect(machine)) {
        holdCopy(machine.id);
        continue;
      }
      const rows = loadThreadList(machine.id);
      if (rows.length) cached[machine.id] = rows;
    }
    for (const notice of routeChangeNotices(machines, toldRouteChanges)) toast(notice.text, notice.tone);
    if (!unchanged || !state.ready || state.error || Object.keys(cached).length > 0) {
      useMachines.setState({
        machines: unchanged ? state.machines : machines,
        offlineSince: unchanged ? state.offlineSince : since,
        ready: true,
        error: null,
        ...(Object.keys(cached).length ? { sessions: { ...state.sessions, ...cached } } : {}),
      });
    }
    // Before the first complete list, the disk mirror fills gaps in the 200 cached rows.
    // After that it can only add historical threads the machine no longer lists.
    for (const machine of machines) {
      if (machine.state === "connected") mirrorReadAt.delete(machine.id);
      else if (!pendingConnect(machine)) void drawMirrored(machine.id);
    }
    for (const machine of machines) {
      if (!hub) void attach(machine);
      else if (machine.state === "connected") {
        const link = links.get(machine.id);
        if (link?.phase === "closed") {
          keepHubLinkUp(machine.id);
        } else void attach(machine);
      }
    }
    for (const [id, link] of links.entries()) {
      if (link.phase !== "removed" && !machineIds.has(id)) detach(id);
    }
  } catch (error) {
    if (id === machineReadId) useMachines.setState({ ready: true, error: errorText(error) });
  }
}

let copyGraceMs = 5_000;

export function setCopyGraceForTests(ms: number): void {
  copyGraceMs = ms;
}
const copyHolds = new Map<string, ReturnType<typeof setTimeout>>();

function clearCopyHold(host: string): void {
  const timer = copyHolds.get(host);
  if (timer) {
    clearTimeout(timer);
    copyHolds.delete(host);
  }
}

function holdCopy(host: string): void {
  if (copyHolds.has(host)) return;
  copyHolds.set(
    host,
    setTimeout(() => {
      copyHolds.delete(host);
      const state = useMachines.getState();
      const machine = state.machines.find((entry) => entry.id === host);
      if (!machine || machine.state === "connected" || state.sessions[host]) return;
      const rows = loadThreadList(host);
      if (rows.length)
        useMachines.setState((current) => ({ sessions: { ...current.sessions, [host]: rows } }));
      void drawMirrored(host);
    }, copyGraceMs),
  );
}

const mirrorReadAt = new Map<string, number>();
const MIRROR_REFRESH_MS = 60_000;

/** Adds the mirrored rows a machine that is away lacks; a live read still replaces them all. */
async function drawMirrored(host: string): Promise<void> {
  const now = Date.now();
  const lastRead = mirrorReadAt.get(host);
  if (lastRead !== undefined && (hasCompleteThreadList(host) || now - lastRead < MIRROR_REFRESH_MS)) return;
  mirrorReadAt.set(host, now);
  const entries = await loadMirroredEntries(host);
  useMachines.setState((state) => {
    // The machine came back while the disk was read: its own list is the truth now.
    const machine = state.machines.find((machine) => machine.id === host);
    if (!machine || machine.state === "connected" || mirrorReadAt.get(host) !== now) return {};
    const ids = new Set(
      entries.filter((e) => e.transcriptRevision !== undefined).map((e) => threadKey(host, e.session.id)),
    );
    const diskCopies = { ...state.diskCopies, [host]: ids };
    if (hasCompleteThreadList(host)) return { diskCopies };
    const current = state.sessions[host] ?? [];
    const mirrored = entries.slice(0, MAX_MIRRORED_ROWS).map((e) => e.session);
    const merged = withMirroredRows(current, listedMirrorRows(host, mirrored));
    return merged.length === current.length
      ? { diskCopies }
      : { diskCopies, sessions: { ...state.sessions, [host]: merged } };
  });
}

/**
 * A thread a client just made on a machine (`_rustcode/threads/created`). The machine's server
 * owns its threads, so its list gains the row before any `session/list`: every window drawing
 * that machine shows it at once (docs/desktop.md › Several machines). The row itself is kept by
 * the store's one keep-unlisted set (`state/store.ts`), which a later read merges too.
 */
function rememberCreated(machine: string, params: JsonObject): void {
  const id = str(params.sessionId);
  const cwd = str(params.cwd);
  if (!id || cwd === undefined) return;
  // While this window has a `session/new` out, the creation says which thread is its own.
  if (deferAnnouncement(threadKey(machine, id), () => rememberCreated(machine, params))) return;
  // A thread trashed a moment ago is not made again by a late announcement.
  if (isTombstoned(threadKey(machine, id))) return;
  const announced = parseSessionList({ sessions: [params] }).sessions[0];
  useMachines.setState((state) => {
    const listed = state.sessions[machine] ?? [];
    if (listed.some((session) => session.id === id)) return {};
    const summary: SessionSummary = {
      ...announced,
      id,
      cwd,
      updatedAt: Date.now(),
      title: str(params.title) || undefined,
      harness: str(params.harness) || undefined,
      model: str(params.model) || undefined,
      parent: announced?.parent,
      scheduledJob: announced?.scheduledJob,
    };
    return {
      sessions: { ...state.sessions, [machine]: [summary, ...listed] },
      counts: { ...state.counts, [machine]: listed.length + 1 },
    };
  });
}

/** A thread trashed on a machine (`_rustcode/threads/deleted`): its row leaves this window too. */
function forgetCreated(machine: string, sessionId: string | undefined): void {
  if (!sessionId) return;
  forgetMachineThread(machine, sessionId);
}

/**
 * Take a trashed thread out of a machine's list cache, whether the machine said so or this window
 * trashed it while the link was down, and refuse it to the reads that follow (a `session/list` that
 * was in flight already names it).
 */
export function forgetMachineThread(machine: string, sessionId: string): void {
  tombstoneThread(threadKey(machine, sessionId));
  forgetTranscript(threadKey(machine, sessionId));
  forgetThreadOutbox(threadKey(machine, sessionId));
  useMachines.setState((state) => {
    const listed = state.sessions[machine];
    if (!listed?.some((session) => session.id === sessionId)) return {};
    const sessions = listed.filter((session) => session.id !== sessionId);
    return {
      sessions: { ...state.sessions, [machine]: sessions },
      counts: { ...state.counts, [machine]: sessions.length },
    };
  });
}

/**
 * Update one thread's row in a paired machine's list cache (e.g. after moving it to another folder
 * or repairing its recorded workspace), so later `mergeMachineLists` runs and disk/storage caches
 * keep the new metadata instead of snapping the sidebar back to the old folder.
 */
export function patchMachineSession(host: string, sessionId: string, patch: Partial<SessionSummary>): void {
  const row = useMachines.getState().sessions[host]?.find((session) => session.id === sessionId);
  if (
    !row ||
    Object.entries(patch).every(([key, value]) => Object.is(row[key as keyof SessionSummary], value))
  )
    return;
  useMachines.setState((state) => {
    const rows = state.sessions[host];
    if (!rows?.some((row) => row.id === sessionId)) return {};
    return {
      sessions: {
        ...state.sessions,
        [host]: rows.map((row) => (row.id === sessionId ? { ...row, ...patch } : row)),
      },
    };
  });
}

/**
 * Keep a hub-served app's dropped link to a member trying on its own: no supervisor in a page
 * restarts it, and the Machines page's poll is not open on a phone (`state/hubLinkRetry.ts`).
 */
function keepHubLinkUp(id: string): void {
  if (!isHubTransport() || hubRetries.has(id)) return;
  const retry = startHubLinkRetry({
    restart: async () => {
      const link = links.get(id);
      if (link && link.phase !== "removed") await link.transport.restart();
    },
    stillWanted: () => links.get(id)?.phase === "closed",
    onDone: () => {
      if (hubRetries.get(id) === retry) hubRetries.delete(id);
    },
  });
  hubRetries.set(id, retry);
}

function stopHubLinkRetry(id: string): void {
  hubRetries.get(id)?.();
  hubRetries.delete(id);
}

/**
 * Give one machine a channel of its own. The supervisor inside the shell keeps
 * retrying on that channel, so it is made once and kept while the machine is
 * saved, whatever state it is in.
 */
async function attach(machine: Machine): Promise<void> {
  const existing = links.get(machine.id);
  if (existing && existing.phase !== "removed") return;
  const transport = new MachineTransport(machine.id, machine.name);
  // Already attached, or still opening: one channel per machine.
  const attached = links.step(machine.id, { type: "attach", transport });
  if (attached.after === attached.before) return;
  try {
    await transport.start((event) => {
      if (event.type === "open") {
        stopHubLinkRetry(machine.id);
        const connection = new AcpConnection((line) => transport.send(line));
        // Keep the list cache current too: another machine's list refresh must not
        // overwrite a status/deadline just broadcast by this owner, and a thread
        // any client starts there must be listed before the next read.
        connection.onInbound((message) => {
          if (message.type !== "notification") return;
          if (message.method === Method.threadCreated) {
            rememberCreated(machine.id, message.params);
            return;
          }
          if (message.method === Method.threadDeleted) {
            forgetCreated(machine.id, str(message.params.sessionId));
            return;
          }
          if (message.method !== Method.sessionUpdate) return;
          const id = str(message.params.sessionId);
          const update = obj(message.params.update);
          // Session info carries the thread's title and status. Tool calls also
          // have titles, which belong to the transcript.
          if (!id || update?.sessionUpdate !== "session_info_update") return;
          const title = str(update.title);
          const meta = obj(obj(update._meta)?.rustcode);
          if (!title && !meta) return;
          const parsed = meta
            ? parseSessionList({ sessions: [{ sessionId: id, _meta: { rustcode: meta } }] }).sessions[0]
            : undefined;
          if (title || parsed?.shownOn)
            patchMachineSession(machine.id, id, {
              ...(title ? { title } : {}),
              ...(parsed?.shownOn ? { shownOn: parsed.shownOn } : {}),
            });
        });
        const { before, after } = links.step(machine.id, { type: "opened", transport, connection });
        // A channel of a machine since removed, or one a newer attach replaced: nothing to route.
        if (after === before) {
          connection.close("The machine was removed.");
          return;
        }
        markMachine(machine.id, after, null);
        announce(machine.id, connection);
        void readThreads(machine.id, connection);
        scheduleMachineRefresh();
      } else if (event.type === "line") {
        links.connectionOf(machine.id, transport)?.receive(event.line);
      } else if (event.type === "lines") {
        const connection = links.connectionOf(machine.id, transport);
        for (const line of event.lines) connection?.receive(line);
      } else if (event.type === "closed") {
        const { before, after } = links.step(machine.id, { type: "closed", transport });
        if (after === before) return;
        scheduleMachineRefresh();
        linkConnection(before)?.close(event.reason);
        // The sidebar and the chat say the same as the shell's supervisor: it is away, read-only.
        markMachine(machine.id, after, event.reason || null);
        announce(machine.id, null);
        useMachines.setState((state) => {
          const counts = { ...state.counts };
          delete counts[machine.id];
          return { counts };
        });
        keepHubLinkUp(machine.id);
      }
    });
    links.step(machine.id, { type: "started", transport });
    // Removed while the channel opened: stop the supervisor that start just made.
    if (links.get(machine.id)?.phase === "removed") void transport.stop();
  } catch (error) {
    links.step(machine.id, { type: "failed", transport });
    useMachines.setState({ error: errorText(error) });
  }
}

/**
 * What the supervisor saw: the row, the sidebar group and the chat read it from here. A pairing
 * the shell says was revoked stays revoked, and a supervisor still backing off keeps the state and
 * retry clock `machines_list` gave it: only a machine that was connected turns offline here, and
 * nothing but `machines_list` writes `retryInSecs`.
 */
function markMachine(id: string, link: LinkState | undefined, detail: string | null): void {
  const state = linkMachineState(link);
  if (!state) return;
  const now = Date.now();
  useMachines.setState((current) => {
    let dropped = false;
    const machines = current.machines.map((machine) => {
      if (machine.id !== id) return machine;
      if (state === "connected")
        return { ...machine, state, detail: null, lastConnectedAt: new Date(now).toISOString() };
      if (machine.state !== "connected") return machine;
      dropped = true;
      return { ...machine, state: "offline" as const, detail: detail ?? machine.detail };
    });
    if (state === "connected") {
      if (!(id in current.offlineSince)) return { machines };
      const offlineSince = { ...current.offlineSince };
      delete offlineSince[id];
      return { machines, offlineSince };
    }
    if (dropped) return { machines, offlineSince: { ...current.offlineSince, [id]: now } };
    return { machines };
  });
  if (state === "connected") mirrorReadAt.delete(id);
  else void drawMirrored(id);
}

/**
 * Tests only: drop every channel and the lists they gave, as a freshly started app would. The
 * app's own store calls this through `resetForTests` (`state/store.ts`), so one test file's
 * machines never reach another's.
 */
export function resetMachinesForTests(): void {
  for (const [id, link] of links.entries()) {
    if (link.phase === "removed") continue;
    linkConnection(link)?.close("The app reset its machines.");
    void link.transport.stop();
    announce(id, null);
  }
  links.clear();
  threadListReads.clear();
  for (const stop of hubRetries.values()) stop();
  hubRetries.clear();
  for (const timer of copyHolds.values()) clearTimeout(timer);
  copyHolds.clear();
  mirrorReadAt.clear();
  linkListeners.clear();
  threadsReadyListeners.clear();
  started = false;
  latestMachineRead = undefined;
  machineReadId++;
  clearTimeout(machineListChangedTimer);
  machineListChangedTimer = undefined;
  useMachines.setState({
    ready: false,
    error: null,
    machines: [],
    offlineSince: {},
    counts: {},
    listFailed: {},
    diskCopies: {},
    sessions: {},
    discovered: null,
    connect: { status: "idle" },
    ssh: { status: "idle" },
    discovery: { status: "idle" },
    pairing: { status: "idle" },
    server: null,
    serverInstall: { status: "idle" },
    serverLink: { status: "idle" },
    probe: { status: "idle" },
    addOpen: false,
  });
}

/** Stop a machine's channel: the shell stops its supervisor with it. */
function detach(id: string): void {
  stopHubLinkRetry(id);
  mirrorReadAt.delete(id);
  // A machine that is removed leaves nothing of its threads on this computer, and nothing waits
  // to be sent to it.
  forgetMachineCache(id);
  forgetMachineOutbox(id);
  // Nothing of it is listed any more, and that is the whole truth: what waited on its threads goes.
  noteThreadList(id, true);
  const { before: link } = links.step(id, { type: "remove" });
  if (!link || link.phase === "removed") return;
  linkConnection(link)?.close("The machine was removed.");
  announce(id, null);
  // A channel still opening is stopped here too, and again by `attach` once its start answers.
  void link.transport.stop();
  useMachines.setState((state) => {
    const counts = { ...state.counts };
    const sessions = { ...state.sessions };
    delete counts[id];
    delete sessions[id];
    const { [id]: _removed, ...diskCopies } = state.diskCopies;
    return { counts, sessions, diskCopies };
  });
}

/**
 * The machine's threads, from its own `session/list`. The count is a nicety: a
 * machine that does not answer it is still listed as connected. `initialize`
 * is asked once per connection, so re-listing (a focus, a reconnect) is one
 * request.
 */
const threadListReads = new Map<string, number>();
let threadListReadId = 0;

async function readThreads(id: string, connection: AcpConnection): Promise<void> {
  const read = ++threadListReadId;
  threadListReads.set(id, read);
  try {
    const link = links.get(id);
    if (!(link?.phase === "ready" && link.connection === connection)) {
      // A machine's server announces its threads to the clients that list them
      // (`_rustcode/threads/created`, docs/desktop.md › Several machines).
      const initialization = await connection.request("initialize", machineInitializeParams(), 10_000);
      configureQueuedPromptReceipts(connection, initialization);
      // Only this connection is marked: an answer from one a reconnect replaced is dropped.
      links.step(id, { type: "initialized", connection });
    }
    const guardStatus = guardListedStatus();
    const capturedThreads = useApp.getState().threads;
    const guardFolder = guardListedFolder();
    const guardSnooze = guardListedSnooze();
    const reconcileUnordered = captureUnorderedStatuses();
    const isCurrent = () =>
      !connection.isClosed &&
      threadListReads.get(id) === read &&
      linkConnection(links.get(id)) === connection;
    let sessions = await readSessionPages(connection, 10_000, isCurrent);
    if (!sessions || !isCurrent()) return;
    const previous = useMachines.getState().sessions[id] ?? [];
    const busy = previous.filter((row) => engineBusy(row.execution ?? row.status));
    if (busy.length) {
      const received = new Set(sessions.map((row) => row.id));
      if (busy.some((row) => !received.has(row.id) && !isKeptUnlisted(threadKey(id, row.id)))) {
        sessions = await readSessionPages(connection, 10_000, isCurrent);
        if (!sessions || !isCurrent()) return;
      }
    }
    noteThreadList(id, true);
    // Rows the app keeps that this read does not name yet stay: a snapshot from before a thread
    // was announced is not news that it is gone. The ones it names now need no keeping.
    // A thread trashed while this read was out is not news that it came back.
    for (let i = sessions.length - 1; i >= 0; i--) {
      if (isTombstoned(threadKey(id, sessions[i]?.id ?? ""))) sessions.splice(i, 1);
    }
    // What the user changed here while the machine was away goes to it now; a change this list
    // shows the machine overrides is dropped first, so the rows below draw the machine's state.
    void flushMachineOutbox(id, connection, sessions);
    const listed = new Set(sessions.map((session) => session.id));
    settleKeptUnlisted(id, listed);
    const kept = keptUnlisted(id, listed).map((summary) => ({
      ...summary,
      id: splitThreadKey(summary.id).id,
      host: undefined,
    }));
    clearCopyHold(id);
    useMachines.setState((state) => {
      // The kept summary was stored with no status. The cache row has the one a status broadcast
      // wrote (a thread another client announced is running), so keep that, or the row reads idle
      // and its keep expires while the thread still runs.
      const cached = state.sessions[id] ?? [];
      const rows = [
        ...sessions.map((row) => {
          const key = threadKey(id, row.id);
          return guardFolder(
            guardStatus(
              row.snoozedUntil === undefined
                ? row
                : { ...row, snoozedUntil: guardSnooze(key, row.snoozedUntil) },
              key,
            ),
            key,
          );
        }),
        ...kept.map((summary) => {
          const status = cached.find((row) => row.id === summary.id)?.status;
          return status ? { ...summary, status } : summary;
        }),
      ];
      return {
        listFailed: { ...state.listFailed, [id]: false },
        counts: { ...state.counts, [id]: rows.length },
        sessions: { ...state.sessions, [id]: rows },
      };
    });
    for (const row of useMachines.getState().sessions[id] ?? [])
      if (listed.has(row.id)) reconcileUnordered(threadKey(id, row.id), row.status);
    reconcileRunState(sessions, capturedThreads, id);
    if (!threadsReadConnections.has(connection)) {
      threadsReadConnections.add(connection);
      for (const listener of threadsReadyListeners) listener(id, connection);
    }
  } catch {
    if (threadListReads.get(id) === read && linkConnection(links.get(id)) === connection)
      useMachines.setState((state) => ({ listFailed: { ...state.listFailed, [id]: true } }));
  }
}

// ---------------------------------------------------------------- live links

/** One saved machine and the ACP connection its supervisor currently holds. */
export interface MachineLink {
  machine: Machine;
  connection: AcpConnection | null;
}

/** The connection to one machine, while it is open. */
export function machineConnection(id: string): AcpConnection | null {
  return linkConnection(links.get(id));
}

/** Every saved machine with its connection, in the sidebar's order. */
export function machineLinks(): MachineLink[] {
  return useMachines.getState().machines.map((machine) => ({
    machine,
    connection: linkConnection(links.get(machine.id)),
  }));
}

/**
 * Hear when a machine's connection opens or drops. The store listens to route
 * that machine's thread operations over its own connection (state/store.ts
 * `connectionFor`), and to keep its threads listed while it is away.
 */
export function onMachineLinks(listener: (id: string, connection: AcpConnection | null) => void): () => void {
  linkListeners.add(listener);
  return () => linkListeners.delete(listener);
}

/** Hear once per machine connection after its initial `session/list` has populated `sessions`. */
export function onMachineThreadsReady(listener: (id: string, connection: AcpConnection) => void): () => void {
  threadsReadyListeners.add(listener);
  return () => threadsReadyListeners.delete(listener);
}

export function machineThreadsReady(connection: AcpConnection): boolean {
  return threadsReadConnections.has(connection);
}

function announce(id: string, connection: AcpConnection | null): void {
  for (const listener of linkListeners) listener(id, connection);
}

/** The least time between two wakes the app sends on its own (a focus, the network coming back). */
const RETRY_GAP_MS = 5_000;
let lastRetryAt = 0;

/**
 * Ask the shell to try machines again now instead of at the end of their backoff: one machine, or
 * every machine waiting when none is named. Answers the ids woken; a machine that is connected,
 * connecting or needs pairing is left alone.
 */
export async function retryMachines(id?: string): Promise<string[]> {
  if (isHubTransport()) {
    for (const [host, retry] of hubRetries) {
      if (!id || id === host) retry.wake();
    }
    await refreshMachines();
    return [];
  }
  if (!hasShell()) return [];
  try {
    const woken = await shellCallWithin<string[]>(SHELL_READ_MS, "machines_retry", id ? { id } : {});
    if (woken.length) await refreshMachines();
    return woken;
  } catch {
    return [];
  }
}

/** Whether any saved machine is waiting out a backoff that a wake would end. */
function anyWaiting(): boolean {
  return useMachines
    .getState()
    .machines.some((machine) => machine.state === "offline" || machine.state === "unavailable");
}

// The window coming to the front, or the network coming back, is when a machine that went away is
// most likely back too, and when the person is looking: try it now, not at the end of the wait.
if (typeof window !== "undefined") {
  const wake = () => {
    const now = Date.now();
    if (!started || (!isHubTransport() && !anyWaiting()) || now - lastRetryAt < RETRY_GAP_MS) return;
    lastRetryAt = now;
    void retryMachines();
  };
  window.addEventListener("focus", wake);
  window.addEventListener("online", wake);
  if (typeof document !== "undefined")
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") wake();
    });
}

/** Re-read every connected machine's thread list (a window focus, a reconnect). */
export function refreshMachineThreads(host?: string): void {
  for (const [id, link] of links.entries()) {
    if (host && id !== host) continue;
    const connection = linkConnection(link);
    if (connection) void readThreads(id, connection);
  }
}

// ---------------------------------------------------------------- actions

/** Look for machines on this network (Bonjour, a few seconds). */
export async function discoverMachines(): Promise<void> {
  if (useMachines.getState().discovery.status === "running") return;
  useMachines.setState({ discovery: { status: "running" } });
  let receiving = true;
  try {
    let result: Promise<Discovery>;
    if (isTauri()) {
      const { Channel, invoke } = await import("@tauri-apps/api/core");
      const channel = new Channel<Discovery["rows"]>();
      channel.onmessage = (rows) => {
        if (receiving) useMachines.setState({ discovered: mergeDiscovered(rows) });
      };
      result = withTimeout(
        invoke<Discovery>("machines_discover", { onEvent: channel }),
        DISCOVER_MS,
        "The app",
      );
    } else {
      result = shellCallWithin<Discovery>(DISCOVER_MS, "machines_discover");
    }
    const { rows, notice } = await result;
    // A failed browse still lists the overlay rows: the notice says why the
    // local search found nothing, and the saved machines are below it.
    useMachines.setState({
      discovered: mergeDiscovered(rows),
      discovery: notice ? { status: "failed", error: notice } : { status: "idle" },
    });
  } catch (error) {
    useMachines.setState({ discovery: { status: "failed", error: errorText(error) } });
  } finally {
    receiving = false;
  }
}

/**
 * This computer's RustCode server as a background service. The page asks when
 * it opens and after an install; nothing polls it, because reading it starts
 * a process (`rc server status --json`).
 */
export async function refreshServerService(): Promise<void> {
  if (!hasShell()) return;
  try {
    useMachines.setState({
      server: await shellCallWithin<ServerService>(SERVER_STATUS_MS, "server_service_status"),
    });
  } catch (error) {
    useMachines.setState({
      server: {
        installed: false,
        running: false,
        version: null,
        cliVersion: null,
        gateway: emptyGateway(),
        pathRustcode: null,
        problems: [],
        error: errorText(error),
      },
    });
  }
}

/**
 * Install the server as a background service: it stays up when the app closes
 * and starts when you log in, so threads that live in it keep running. The
 * app's own threads stay in its engine until the app is switched to the server. It is the
 * CLI's own `rc server install`, so a development build is refused there
 * with the reason shown here. Answers whether it ended up installed.
 */
export async function installServer(): Promise<boolean> {
  try {
    const server = await runOp("serverInstall", async () => {
      const server = await shellCall<ServerService>("server_service_install");
      useMachines.setState({ server });
      return server;
    });
    if (server.installed) {
      toast(
        "The RustCode server is installed as a background service and starts when you log in. It runs the remote gateway too, while Remote access is on.",
        "success",
      );
    } else {
      toast(server.error ?? "The RustCode server is installed but is not running yet.", "error");
    }
    return server.installed;
  } catch (error) {
    toast(`Could not install the RustCode server: ${errorText(error)}`, "error");
    return false;
  }
}

/**
 * Point the `rustcode` a shell runs at this app's engine (issue 3411): the
 * CLI's own `rc server link-path`, run by the app's engine so it is the
 * app's version that the shell then finds. Homebrew's copy is refused with the
 * `brew` command. Answers whether the page now reads no version mismatch.
 */
export async function linkCliToApp(): Promise<boolean> {
  try {
    const server = await runOp("serverLink", async () => {
      const server = await shellCall<ServerService>("server_link_path");
      useMachines.setState({ server });
      return server;
    });
    const stale = server.problems.some((problem) => problem.code.startsWith("path-version-mismatch"));
    if (stale) {
      toast("The `rustcode` on PATH still is not this app's version. See the warning on this page.", "error");
    } else {
      toast(
        "`rustcode` in a terminal now runs this app's version. Open a new terminal to use it.",
        "success",
      );
    }
    return !stale;
  } catch (error) {
    toast(`Could not point \`rustcode\` at this app: ${errorText(error)}`, "error");
    return false;
  }
}

/**
 * Ask before installing the server, in the words that say what it does: it is
 * where threads can live instead of the app, it stays up when the app closes,
 * it starts when you log in, and it runs the remote gateway. The app's own
 * threads are still its engine's.
 */
export function askInstallServer(): void {
  askConfirm({
    title: "Install the RustCode server?",
    message:
      "The RustCode server is where threads can live instead of the app: as a background service it stays up when the app closes and starts when you log in, so those threads keep running. It also runs the remote gateway while Remote access is on, so paired devices still reach this computer while the app is closed. The threads this app starts itself still run in its own engine and end with it, until RustCode uses the server. Threads, settings and pairings stay as they are.",
    action: "Install",
    run: () => void installServer(),
  });
}

/** A gateway this page has no reading for yet. */
function emptyGateway(): GatewayService {
  return {
    remoteEnabled: false,
    running: false,
    address: null,
    advertised: null,
    owner: null,
    version: null,
    pid: null,
    pairedDevices: 0,
    port: null,
  };
}

/** Who started the gateway, in the words the page shows. */
export function gatewayOwnerLabel(owner: GatewayService["owner"]): string {
  switch (owner) {
    case "server":
      return "the RustCode server";
    case "app":
      return "the app";
    case "terminal":
      return "a terminal";
    default:
      return "an unknown process";
  }
}

/**
 * The gateway in one line: where paired devices reach this computer, and who
 * keeps it there. With the server installed and remote access on, that is the
 * server, so the computer stays reachable when the app closes. `serverInstalled`
 * is what makes "the server starts it" honest: with no server installed,
 * nothing restarts it but `rc remote start`.
 */
export function gatewayLine(gateway: GatewayService | undefined, serverInstalled = false): string {
  if (!gateway) return "Not checked yet";
  if (gateway.running) {
    const where = gateway.address ?? "an unknown address";
    return `Running on ${where} (started by ${gatewayOwnerLabel(gateway.owner)})`;
  }
  if (gateway.remoteEnabled) {
    const who = serverInstalled ? "the server starts it" : "`rc remote start` starts it";
    return gateway.port ? `Not running · ${who} on port ${gateway.port}` : `Not running · ${who}`;
  }
  return "Off";
}

/** The background server in one line: `Installed · Running`, or what is wrong. */
export function serverLine(server: ServerService | null): string {
  if (!server) return "Not checked yet";
  if (server.error && !server.installed && !server.running) return server.error;
  const installed = server.installed ? "Installed" : "Not installed";
  if (!server.installed) return installed;
  return `${installed} · ${server.running ? "Running" : "Not running"}`;
}

/**
 * Ask `address` to let this app in. The request appears on that machine for
 * its owner to accept; once accepted, the code it shows is what pairs it.
 *
 * The shell holds the socket for the whole exchange, so it streams what is
 * happening there: waiting for the owner, then accepted (the code is next).
 * A denial or a request nobody answered comes back as this call's error, in
 * words the page shows where "Waiting for ‹host›…" was.
 */
export async function askMachine(address: string, name?: string): Promise<void> {
  const target = address.trim();
  if (!target) return;
  // One ask at a time: a second press drops the first request (and its socket)
  // instead of leaving two in front of two machines' owners.
  if (useMachines.getState().pairing.data) cancelPairing();
  const host = name?.trim() || target;
  const askId = newAskId();
  const asked = { address: target, host, askId, since: Date.now() };
  useMachines.setState({ pairing: { status: "running", data: { stage: "waiting", ...asked } } });
  const current = () => useMachines.getState().pairing.data?.askId === askId;
  const waiting = (event: PairingEvent) => {
    if (!current()) return;
    if (event.type === "approved")
      useMachines.setState({
        pairing: {
          status: "running",
          data: {
            stage: "code",
            ...asked,
            codeLength: event.codeLength,
            expiresAt: Date.now() + event.expiresInSecs * 1000,
          },
        },
      });
  };
  try {
    let answer: AskView;
    if (isTauri()) {
      const { Channel, invoke } = await import("@tauri-apps/api/core");
      const channel = new Channel<PairingEvent>();
      channel.onmessage = waiting;
      answer = await invoke<AskView>("machines_ask", {
        askId,
        address: target,
        name: name ?? null,
        onEvent: channel,
      });
    } else {
      answer = await shellCall<AskView>("machines_ask", {
        askId,
        address: target,
        name: name ?? null,
      });
    }
    // Without a channel (the mock, `dev:web`) the answer is where the code stage begins.
    waiting({ type: "approved", ...answer });
  } catch (error) {
    // Cancelled: the request was the point, and its refusal is not the user's.
    if (!current()) return;
    useMachines.setState({ pairing: { status: "failed", error: errorText(error) } });
  }
}

/** What the shell streams while a machine is asked. */
type PairingEvent =
  | { type: "waiting"; askId: string; host: string }
  | { type: "approved"; askId: string; codeLength: number; expiresInSecs: number }
  | { type: "refused"; message: string };

/**
 * Give up on a request. The shell is told by its ask id, which it has had since
 * before the machine was dialled: a request the owner has not answered yet
 * loses its socket then and there, and an accepted one loses the one waiting
 * for its code.
 */
export function cancelPairing(): void {
  const pairing = useMachines.getState().pairing.data;
  useMachines.setState({ pairing: { status: "idle" } });
  if (pairing) void shellCall("machines_cancel", { askId: pairing.askId }).catch(() => undefined);
}

/** Send the code the machine shows. */
export async function pairMachine(code: string): Promise<void> {
  const pairing = useMachines.getState().pairing.data;
  if (pairing?.stage !== "code") return;
  useMachines.setState({
    pairing: { status: "running", data: { ...pairing, stage: "pairing", since: Date.now() } },
  });
  try {
    const machine = await shellCall<Machine>("machines_pair", {
      askId: pairing.askId,
      code,
    });
    useMachines.setState((state) => ({
      pairing: { status: "idle" },
      machines: [...state.machines.filter((saved) => saved.id !== machine.id), machine],
    }));
    toast(`Connected to ${machine.name}.`, "success");
    await refreshMachines();
    void import("./machineAccess").then(({ afterPaired }) => afterPaired(machine));
  } catch (error) {
    // The request is spent either way; asking again is what recovers it.
    useMachines.setState({ pairing: { status: "failed", error: errorText(error) } });
  }
}

/** Forget a machine, after asking: its token and its routes go with it. */
export function removeMachine(machine: Machine, onRemoved?: () => void): void {
  const name = machineName(machine);
  askConfirm({
    title: `Remove ${name}?`,
    message:
      `${name} is forgotten on this computer: its pairing token and routes are deleted, and its threads are no longer listed here. ` +
      `Access ends both ways: ${name} can no longer reach this computer, and this computer's access there ends when it can be reached.`,
    action: "Remove",
    destructive: true,
    run: () => {
      void forgetMachine(machine).then(
        (message) => {
          toast(message, "success");
          onRemoved?.();
        },
        (error) => toast(errorText(error), "error"),
      );
    },
  });
}

/** Forget a machine without asking (the caller did): answers what to tell the owner. */
export async function forgetMachine(machine: Machine): Promise<string> {
  const message = await shellCall<string | null>("machines_remove", { id: machine.id });
  detach(machine.id);
  void import("./settingsFollow").then((follow) => follow.forgetFollower(machine.id));
  const revoke = await import("./revokeEverywhere");
  const here = await revoke.revokeHere(machine.id);
  void import("./remoteAccess").then((remote) => remote.refreshRemote().catch(() => null));
  await refreshMachines();
  return revoke.removedBothWays(machineName(machine), message, here);
}

/** A probe in words: `Reachable · 4 ms`, `Refused · 2 ms`, `Timed out`, `Not tested`. */
export function probeLabel(probe: RouteProbe | null | undefined): string {
  if (!probe) return "Not tested";
  const ms = probe.latencyMs === null ? "" : ` · ${probe.latencyMs} ms`;
  switch (probe.outcome) {
    case "reachable":
      return `Reachable${ms}`;
    case "refused":
      return `Refused${ms}`;
    case "timeout":
      return "Timed out";
    default:
      return "Unreachable";
  }
}

/** The chip tone of a probe: green when it answered, red when it did not, none before a test. */
export function probeTone(probe: RouteProbe | null | undefined): "ok" | "bad" | "idle" {
  if (!probe) return "idle";
  return probe.outcome === "reachable" ? "ok" : "bad";
}

/**
 * Test every route of one machine (every machine when none is named) with a
 * plain connect, and show what each found. Answers whether the test ran.
 */
export async function probeMachineRoutes(machine?: Pick<Machine, "id">): Promise<boolean> {
  try {
    const machines = await runOp("probe", () =>
      shellCallWithin<Machine[]>(PROBE_MS, "machines_probe", machine ? { id: machine.id } : {}),
    );
    useMachines.setState({ machines });
    return true;
  } catch (error) {
    toast(`Could not test the routes: ${errorText(error)}`, "error");
    return false;
  }
}

/** How a machine paired over SSH is reached: its network address with SSH as the fallback, or SSH only. */
export type SshVia = "auto" | "ssh";

/** Pause new threads on a machine, or let them start there again. */
export async function setMachinePaused(machine: Pick<Machine, "id">, paused: boolean): Promise<void> {
  // The row answers at once, and the shell's own read settles the value.
  useMachines.setState((state) => ({
    machines: state.machines.map((entry) => (entry.id === machine.id ? { ...entry, paused } : entry)),
  }));
  try {
    await shellCallWithin(SHELL_READ_MS, "machines_set_paused", { id: machine.id, paused });
    await refreshMachines();
  } catch (error) {
    await refreshMachines();
    toast(errorText(error), "error");
  }
}

/** Open or close the Add machine dialog, which lives on Settings › Machines. */
export function setAddMachineOpen(open: boolean): void {
  useMachines.setState({ addOpen: open });
}

/** Clear what the last attempt to connect with a code said, so the dialog starts clean. */
export function clearConnectError(): void {
  if (useMachines.getState().connect.status === "failed")
    useMachines.setState({ connect: { status: "idle" } });
}

/** Close a machine's connection without forgetting it; Run on can still use it another time. */
export async function disconnectMachine(machine: Pick<Machine, "id">): Promise<void> {
  try {
    await shellCallWithin(SHELL_READ_MS, "machine_disconnect", { id: machine.id });
    await refreshMachines();
  } catch (error) {
    toast(errorText(error), "error");
  }
}

/**
 * Ask a machine to try again now. The shell stops its supervisor and starts a new
 * one, so a backoff that had grown to minutes is a fresh attempt; the app keeps
 * its channel and reopens it as the machine answers. A machine the shell is not
 * keeping (it was saved after the last read) is picked up by reading the list.
 */
export function reconnectMachine(machine: Pick<Machine, "id">): void {
  const link = links.get(machine.id);
  if (!link || link.phase === "removed" || link.phase === "opening") {
    void refreshMachines();
    return;
  }
  // The row says it is trying while it asks, rather than staying offline until an answer.
  useMachines.setState((state) => ({
    machines: state.machines.map((entry) =>
      entry.id === machine.id ? { ...entry, state: "connecting", detail: null, retryInSecs: null } : entry,
    ),
  }));
  linkConnection(link)?.close("Reconnecting.");
  links.step(machine.id, { type: "reconnect" });
  if (isHubTransport()) {
    const retry = hubRetries.get(machine.id);
    if (retry) retry.wake();
    else keepHubLinkUp(machine.id);
    return;
  }
  void link.transport
    .restart()
    .then(() => refreshMachines())
    .catch((error) => {
      useMachines.setState((state) => ({
        machines: state.machines.map((entry) =>
          entry.id === machine.id ? { ...entry, state: "offline", detail: errorText(error) } : entry,
        ),
        ...(state.offlineSince[machine.id] === undefined
          ? { offlineSince: { ...state.offlineSince, [machine.id]: Date.now() } }
          : {}),
      }));
    });
}
