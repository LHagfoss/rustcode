/**
 * Which threads this computer lists, and showing or hiding one here or on another computer.
 *
 * A computer lists local and paired threads by default. Hiding only takes it out of the
 * lists: it keeps running, ⌘K and the agent tools still find it, and it still asks when it needs you.
 *
 * The choice lives with the thread, on the computer it runs on (`shownOn`, by fleet id), so any
 * computer can change it for any other. What was chosen for this computer while the thread's own
 * is away, or runs a RustCode without `_rustcode/session/show`, waits in app storage and wins here
 * until it can be sent.
 */

import { useMemo } from "react";
import { type JsonObject, obj, RpcError } from "../acp/jsonrpc";
import type { SessionSummary } from "../acp/types";
import { parseShownOn, V2Method } from "../acp/v2";
import { patchMachineSession } from "./machines";
import type { Link } from "./orchestration";
import { PREF, readPref, usePref, writePref } from "./sidebarPrefs";
import { connectionForThread, errorText, machineOfThread, toast, useApp } from "./store";
import { LOCAL_HOST, splitThreadKey } from "./threadKeys";
import { patchKeptUnlisted } from "./threadListGuards";
import { parentOf } from "./topLevel";

const NONE: string[] = [];

/** What decides this computer's lists. */
export interface Visibility {
  /** This computer's fleet id; empty until its first sync. */
  self: string;
  /** Machines excluded from this computer's lists. */
  hiddenMachines: readonly string[];
  /** Choices for this computer that their thread's own has not kept yet. */
  shown: readonly string[];
  hidden: readonly string[];
  /** Project folders hidden here (`folderKeyOf`). */
  folders: readonly string[];
}

type Row = Pick<SessionSummary, "id" | "cwd" | "worktree" | "host" | "shownOn" | "parent">;

/** The choice made for one thread on this computer; undefined when it follows the default. */
function chosenHere(row: Row, v: Visibility): boolean | undefined {
  if (v.hidden.includes(row.id)) return false;
  if (v.shown.includes(row.id)) return true;
  return v.self ? row.shownOn?.[v.self] : undefined;
}

export function legacyFolderKey(key: string) {
  return key.replace(/^(name|remote:[^:]+):/, "all:");
}

/** Whether this computer lists a thread, on its own account. */
export function isShownHere(row: Row, v: Visibility, folderKey: (row: Row) => string): boolean {
  const chosen = chosenHere(row, v);
  if (chosen !== undefined) return chosen;
  if (v.folders.length) {
    const key = folderKey(row);
    if (v.folders.includes(key) || v.folders.includes(legacyFolderKey(key))) return false;
  }
  return !row.host || !v.hiddenMachines.includes(row.host);
}

/**
 * The threads this computer lists. A delegate on another machine comes with the listed thread that
 * started it, unless it was hidden itself.
 */
export function shownHere<T extends Row>(
  rows: T[],
  v: Visibility,
  links: readonly Link[],
  folderKey: (row: Row) => string,
): T[] {
  if (!v.hidden.length && !v.folders.length && !rows.some((row) => row.host || row.shownOn)) return rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const known = new Map<string, boolean>();
  const shown = (row: T): boolean => {
    const before = known.get(row.id);
    if (before !== undefined) return before;
    let is = isShownHere(row, v, folderKey);
    known.set(row.id, is);
    if (!is && row.host && chosenHere(row, v) === undefined) {
      const parent = byId.get(parentOf(row, links) ?? "");
      is = !!parent && shown(parent);
      known.set(row.id, is);
    }
    return is;
  };
  return rows.filter(shown);
}

/** Whether computer `id` (a fleet id) lists a thread as far as the thread's own marks say. */
export function isShownOn(row: Pick<SessionSummary, "shownOn">, id: string): boolean {
  return row.shownOn?.[id] ?? true;
}

/** This computer's choices, from app storage. */
export function useVisibility(): Visibility {
  const [self] = usePref<string>(PREF.selfHost, "");
  const [hiddenMachines] = usePref<string[]>(PREF.hiddenMachines, NONE);
  const [shown] = usePref<string[]>(PREF.shownThreads, NONE);
  const [hidden] = usePref<string[]>(PREF.hiddenThreads, NONE);
  const [folders] = usePref<string[]>(PREF.hiddenFolders, NONE);
  return useMemo(
    () => ({ self, hiddenMachines, shown, hidden, folders }),
    [self, hiddenMachines, shown, hidden, folders],
  );
}

/** The same, outside React. */
export function readVisibility(): Visibility {
  return {
    self: readPref<string>(PREF.selfHost, ""),
    hiddenMachines: readPref<string[]>(PREF.hiddenMachines, NONE),
    shown: readPref<string[]>(PREF.shownThreads, NONE),
    hidden: readPref<string[]>(PREF.hiddenThreads, NONE),
    folders: readPref<string[]>(PREF.hiddenFolders, NONE),
  };
}

function setChoiceHere(id: string, shown: boolean | undefined): void {
  for (const [key, on] of [
    [PREF.shownThreads, shown === true],
    [PREF.hiddenThreads, shown === false],
  ] as const) {
    const before = readPref<string[]>(key, NONE);
    if (before.includes(id) === on) continue;
    writePref(key, on ? [...before, id] : before.filter((x) => x !== id));
  }
}

/** Whether this computer lists every thread of a machine. */
export function showMachineHere(host: string, shown: boolean): void {
  const before = readPref<string[]>(PREF.hiddenMachines, NONE).filter((id) => id !== host);
  writePref(PREF.hiddenMachines, shown ? before : [...before, host]);
}

function patchShownOn(id: string, shownOn: Record<string, boolean>): void {
  const { host, id: sessionId } = splitThreadKey(id);
  if (host) patchMachineSession(host, sessionId, { shownOn });
  patchKeptUnlisted(id, { shownOn });
  useApp.setState((s) => ({
    sessions: s.sessions.map((row) => (row.id === id ? { ...row, shownOn } : row)),
  }));
}

async function keepOnThread(id: string, machine: string, shown: boolean): Promise<void> {
  const conn = connectionForThread(id);
  if (!conn) throw new Error(`${machineOfThread(id) ?? "That computer"} is offline.`);
  try {
    const answer = await conn.request(
      V2Method.sessionShow,
      { session_id: splitThreadKey(id).id, machine, shown },
      10_000,
    );
    const shownOn = parseShownOn(obj(answer as JsonObject)?.shownOn);
    if (shownOn) patchShownOn(id, shownOn);
  } catch (error) {
    if (error instanceof RpcError && error.isMethodNotFound)
      throw new Error(`Update RustCode on ${machineOfThread(id) ?? "this computer"} first.`);
    throw error;
  }
}

/** A thread that could not be shown or hidden, with why. */
export interface ShowFailure {
  id: string;
  reason: string;
}

/**
 * Show or hide threads in one computer's lists: this one (`LOCAL_HOST`, at once and even while a
 * thread's own computer is away) or a paired machine by id.
 */
export async function showThreadsOn(
  ids: readonly string[],
  target: string,
  shown: boolean,
): Promise<ShowFailure[]> {
  const self = readPref<string>(PREF.selfHost, "");
  const here = target === LOCAL_HOST || target === self;
  const machine = here ? self : target;
  if (here) for (const id of ids) setChoiceHere(id, shown);
  const results = await Promise.all(
    ids.map(async (id): Promise<ShowFailure | null> => {
      try {
        if (!machine) return null;
        await keepOnThread(id, machine, shown);
        const still = readPref<string[]>(shown ? PREF.shownThreads : PREF.hiddenThreads, NONE);
        if (here && still.includes(id)) setChoiceHere(id, undefined);
        return null;
      } catch (error) {
        return here ? null : { id, reason: errorText(error) };
      }
    }),
  );
  return results.filter((result) => result !== null);
}

/** Show or hide threads here, with Undo. */
export function showThreadsHere(ids: readonly string[], shown: boolean): void {
  void showThreadsOn(ids, LOCAL_HOST, shown);
  const what = ids.length === 1 ? "Thread" : `${ids.length} threads`;
  toast(`${what} ${shown ? "shown" : "hidden"} on this computer.`, "info", {
    action: { label: "Undo", run: () => void showThreadsOn(ids, LOCAL_HOST, !shown) },
  });
}

/** Show or hide threads on a paired machine, saying what came of it. */
export async function showThreadsThere(
  ids: readonly string[],
  machine: string,
  name: string,
  shown: boolean,
): Promise<void> {
  const failed = await showThreadsOn(ids, machine, shown);
  if (failed.length) toast(`Could not change what ${name} lists: ${failed[0]?.reason}`, "error");
  else {
    const what = ids.length === 1 ? "Thread" : `${ids.length} threads`;
    toast(`${what} ${shown ? "shown" : "hidden"} on ${name}.`, "info");
  }
}

/** Send a machine the choices made here while it was away (`state/threadMachines.ts`). */
export function sendWaitingChoices(host: string): void {
  for (const [key, shown] of [
    [PREF.shownThreads, true],
    [PREF.hiddenThreads, false],
  ] as const) {
    const ids = readPref<string[]>(key, NONE).filter((id) => splitThreadKey(id).host === host);
    if (ids.length) void showThreadsOn(ids, LOCAL_HOST, shown);
  }
}
