import { isLoaded } from "./thread";
// Run state: the poll that reads which threads the engine is running, and folding that list into
// the threads this window follows. Split out of state/store.ts; the state these write still lives in
// the app store.

import type { SessionSummary } from "../acp/types";
import { sessionsListed } from "./engine";
import { linkWaitEnded } from "./host";
import { reloadThread } from "./lostTurns";
import { type DriftReads, engineBusy, noDrift, pollDelay, reconcileRuns } from "./runState";
import { type AppState, connection, refreshSessions, updateThread, useApp } from "./store";
import { finishTurn, isRunning, type ThreadState } from "./thread";
import { isRemoteThread, splitThreadKey, threadKey } from "./threadKeys";

// Read through `useApp` at call time: store.ts imports this module, so `useApp` is not defined yet
// while this one loads.
const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

/** What the last list reads said about threads that disagree with this window, by thread. */
let driftReads: DriftReads = noDrift;
const remoteDrift = new Map<string, DriftReads>();
const observed = new Map<string, { turn: ThreadState["turn"]; permissions: ThreadState["permissions"] }>();

export function pruneRunObservations(
  observations: typeof observed,
  host: string,
  stale: DriftReads["stale"],
  threads: AppState["threads"],
): void {
  for (const id of observations.keys()) {
    if (!threads[id] || ((host ? splitThreadKey(id).host === host : !isRemoteThread(id)) && !stale[id]))
      observations.delete(id);
  }
}

/**
 * Compares one read of this computer's thread list with the window's own `running` flags
 * (state/runState.ts). A turn the window still shows running after the engine called its thread
 * idle on two reads has ended unseen (a sleep, a dropped connection): it is closed here and read
 * again from the engine, so the row and the composer stop saying Working. A thread the engine runs
 * and the window does not know of reads as running (`engineRunning`) until the engine says it stopped.
 */
export function reconcileRunState(
  listed: readonly SessionSummary[],
  captured = get().threads,
  host = "",
): void {
  const state = get();
  const reads = host ? (remoteDrift.get(host) ?? noDrift) : driftReads;
  const eligible = new Set(
    Object.values(state.threads)
      .filter((t) => {
        const before = captured[t.id];
        return before && before.turn === t.turn && before.permissions === t.permissions;
      })
      .map((t) => t.id),
  );
  const local = Object.values(state.threads)
    .filter((t) => (host ? splitThreadKey(t.id).host === host : !isRemoteThread(t.id)))
    .map((t) => {
      const previous = observed.get(t.id);
      if (previous && (previous.turn !== t.turn || previous.permissions !== t.permissions))
        delete reads.stale[t.id];
      return {
        id: t.id,
        running: isRunning(t) || t.permissions.some((p) => !p.secret?.receipt),
        hasPermissions: t.permissions.length > 0,
        startedAt: t.turn?.startedAt ?? t.permissions[0]?.at,
      };
    });
  const result = reconcileRuns(
    local,
    listed
      .map((x) => ({ ...x, id: host ? threadKey(host, x.id) : x.id }))
      .filter((x) => !state.threads[x.id] || eligible.has(x.id))
      .map((x) => ({ id: x.id, status: x.status, execution: x.execution })),
    reads,
    Date.now(),
  );
  pruneRunObservations(observed, host, result.reads.stale, state.threads);
  for (const id of Object.keys(result.reads.stale)) {
    const thread = state.threads[id];
    if (thread) observed.set(id, { turn: thread.turn, permissions: thread.permissions });
  }
  if (host) remoteDrift.set(host, result.reads);
  else driftReads = result.reads;
  const adopted = new Set(result.adopt);
  const before = Object.keys(state.engineRunning);
  if (!host && (before.length !== adopted.size || before.some((id) => !adopted.has(id)))) {
    set({ engineRunning: Object.fromEntries(result.adopt.map((id) => [id, true as const])) });
  }
  for (const id of result.settle) {
    updateThread(id, (t) => ({
      ...(isRunning(t) ? finishTurn(t, "completed", Date.now()) : t),
      permissions: t.permissions.filter((p) => p.secret?.receipt),
      enginePhase: undefined,
    }));
    if (get().threads[id]?.permissions.length) continue;
    linkWaitEnded(id);
    // What the turn left is the engine's to say: read the thread again.
    if (isLoaded(get().threads[id])) void reloadThread(id);
  }
}

export function clearAdoptedRun(id: string, running: AppState["engineRunning"]) {
  if (driftReads.missed[id]) delete driftReads.missed[id];
  if (!running[id]) return running;
  const { [id]: _ended, ...rest } = running;
  return rest;
}

/** Whether something runs, or is in doubt, so the list is worth reading often. */
function runStateActive(): boolean {
  const s = get();
  if (Object.keys(s.engineRunning).length) return true;
  if (Object.keys(driftReads.stale).length || Object.keys(driftReads.missed).length) return true;
  if (Object.values(s.threads).some((t) => isRunning(t) || t.permissions.length > 0)) return true;
  return s.sessions.some((x) => !x.host && engineBusy(x.status));
}

let runPollTimer: ReturnType<typeof setTimeout> | undefined;
let runPollReading = false;

/** Forgets which threads looked out of step, after an engine restart reset them all. */
export function forgetRunDrift(): void {
  driftReads = noDrift;
  remoteDrift.clear();
  observed.clear();
}

/** Stops the poll and forgets what it read, for the store's reset between tests. */
export function resetRunStatePoll(): void {
  driftReads = noDrift;
  remoteDrift.clear();
  observed.clear();
  clearTimeout(runPollTimer);
  runPollTimer = undefined;
  runPollReading = false;
}

/**
 * Reads the engine's thread list on a timer while the window is visible, so the sidebar follows
 * the engine within a few seconds without a focus or a turn to prompt it: every 5 s while anything
 * runs, every 30 s otherwise (a thread another client starts). Started once; each handshake (a
 * restart or a reconnect) also reads the list itself.
 */
export function startRunStatePoll(): void {
  if (runPollTimer !== undefined) return;
  const tick = async () => {
    if (
      !runPollReading &&
      connection &&
      sessionsListed(get().engine) &&
      (typeof document === "undefined" || !document.hidden)
    ) {
      runPollReading = true;
      try {
        await refreshSessions({ quiet: true });
      } finally {
        runPollReading = false;
      }
    }
    runPollTimer = setTimeout(() => void tick(), pollDelay(runStateActive()));
  };
  runPollTimer = setTimeout(() => void tick(), pollDelay(false));
}
