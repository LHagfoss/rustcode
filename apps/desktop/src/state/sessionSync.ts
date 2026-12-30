/**
 * Session list synchronization, thread creation announcements, full-text search,
 * and one-time pin/settled/notice migrations. Split out of `state/store.ts`.
 */

import { type AcpConnection, obj, str } from "../acp/jsonrpc";
import { byActivity, parseSessionList, type SessionSummary } from "../acp/types";
import { V2Method } from "../acp/v2";
import { type AppState, STORAGE, store, stored, storedJson } from "./appState";
import { sessionsListed, transitionEngine } from "./engine";
import { reconcileLinks } from "./host";
import { refreshMachineThreads } from "./machines";
import { reconcileRunState } from "./runStatePoll";
import { readSessionPages } from "./sessionPages";
import { captureUnorderedStatuses, resetSidebarEventsForTests } from "./sidebarEvents";
import { connection, errorText, useApp } from "./store";
import { isLoaded, isRunning } from "./thread";
import { pruneSidebarOrder } from "./threadActions";
import { isRemoteThread, LOCAL_HOST, splitThreadKey, threadKey } from "./threadKeys";
import {
  deferAnnouncement,
  isTombstoned,
  keepUnlisted,
  keptUnlisted,
  settleKeptUnlisted,
} from "./threadListGuards";
import { threadIsRemote } from "./threadMachines";
import { applySnooze, guardListedSnooze } from "./threadNotices";
import { guardListedFolder, openThread } from "./threadOpen";
import { guardListedStatus, reconcileStatusMarks, setThreadStatus, statusOf } from "./threadStatus";
import { toast } from "./toastActions";
import { noticeOnlyHistory } from "./topLevel";

const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

/**
 * Threads whose messages contain `query`, from the engine's SQLite index
 * (`_rustcode/threads/search`): id → the words around the match. Empty for a
 * short query or an engine without the index.
 */
export async function searchThreads(query: string): Promise<Record<string, string>> {
  if (query.trim().length < 3 || !connection) return {};
  try {
    const result = (await connection.request("_rustcode/threads/search", { query, limit: 30 }, 30_000)) as {
      results?: { session_id?: string; snippet?: string }[];
    } | null;
    const hits: Record<string, string> = {};
    for (const hit of result?.results ?? []) if (hit.session_id) hits[hit.session_id] = hit.snippet ?? "";
    return hits;
  } catch {
    return {};
  }
}

/**
 * When the app began sending pull request news into threads (PR 3498, 2026-11-11). Until issue 3721 such a
 * notice marked a delegate as messaged by the user, so it left its parent for a row of its own; only
 * marks made since then can be one of those.
 */
const NOTICE_MESSAGED_SINCE = 1_794_402_000_000;

/**
 * Give delegates a notice wrongly marked as the user's back to their parent: each delegate marked
 * since `NOTICE_MESSAGED_SINCE` is loaded once and unmarked when every message in it besides its
 * task is an app notice. A failed or offline load is tried again on the next connection.
 */
let repairingNoticeMessaged = false;
async function repairNoticeMessaged(): Promise<void> {
  if (repairingNoticeMessaged) return;
  repairingNoticeMessaged = true;
  const key = "rustcode.noticeMessagedRepaired";
  const checked = storedJson<Record<string, number>>(key, {});
  try {
    for (const session of get().sessions) {
      const stamp = get().messaged[session.id];
      if (
        session.parent?.relationship !== "delegate" ||
        stamp === undefined ||
        stamp < NOTICE_MESSAGED_SINCE ||
        threadIsRemote(session.id) ||
        checked[session.id] !== undefined
      )
        continue;
      const error = await openThread(session.id);
      const thread = get().threads[session.id];
      if (error || !isLoaded(thread)) continue;
      // A real message sent while history was loading must keep its row.
      if (get().messaged[session.id] !== stamp) continue;
      if (noticeOnlyHistory(thread.items)) {
        const messaged = { ...get().messaged };
        delete messaged[session.id];
        set({ messaged });
        store(STORAGE.messaged, JSON.stringify(messaged));
      }
      checked[session.id] = stamp;
      store(key, JSON.stringify(checked));
    }
  } finally {
    repairingNoticeMessaged = false;
  }
}

/**
 * Pins live in the engine when it has `_rustcode/session/pin`: local pins
 * move there once. Archived threads (an older app's) become Done once,
 * since Settled is exactly the threads marked Done.
 */
export async function syncPinsAndSettled(conn: AcpConnection): Promise<void> {
  if (get().sessionsCapped) return;
  void repairNoticeMessaged();
  if (!stored(STORAGE.archiveMigrated)) {
    const archived = Object.keys(get().archived);
    store(STORAGE.archiveMigrated, "1");
    for (const id of archived) if (statusOf(get(), id) !== "done") void setThreadStatus(id, "done");
    if (archived.length) {
      set({ archived: {} });
      store(STORAGE.archived, "{}");
    }
  }
  if (!get().features.pins) return;
  const remote = get()
    .sessions.filter((x) => x.pinned)
    .map((x) => x.id);
  const local = get().pinned;
  if (!stored(STORAGE.pinsMigrated)) {
    const missing = local.filter((id) => !remote.includes(id) && get().sessions.some((x) => x.id === id));
    await Promise.all(
      missing.map((id) =>
        conn.request(V2Method.sessionPin, { session_id: id, pinned: true }, 10_000).catch(() => null),
      ),
    );
    store(STORAGE.pinsMigrated, "1");
    remote.push(...missing);
  }
  // The engine's pins, in the order the app last kept them.
  const pinned = [
    ...local.filter((id) => remote.includes(id)),
    ...remote.filter((id) => !local.includes(id)),
  ];
  set({ pinned });
  store(STORAGE.pinned, JSON.stringify(pinned));
}

/**
 * A thread the engine started, or another client made on this machine or on a paired one
 * (`_rustcode/threads/created`, docs/remote.md and docs/desktop.md › Several machines): a
 * thread has no row in the store before its first turn. Remote threads are followed in background.
 */
export function threadCreated(params: unknown) {
  const p = obj(params);
  const key = str(p?.sessionId);
  const cwd = str(p?.cwd);
  if (!key || cwd === undefined) return;
  if (deferAnnouncement(key, () => threadCreated(params))) return;
  // A thread trashed a moment ago is not made again by a late announcement.
  if (isTombstoned(key)) return;
  const { host } = splitThreadKey(key);
  const listed = parseSessionList({ sessions: [p ?? {}] }).sessions[0];
  const parent = listed?.parent;
  const summary: SessionSummary = {
    ...listed,
    scheduledJob: listed?.scheduledJob,
    parent: parent
      ? { ...parent, id: parent.id && host ? threadKey(host, parent.id) : parent.id }
      : undefined,
    id: key,
    // A machine's own id reaches the store as `‹host›/‹id›` (state/threadKeys.ts).
    host: host || undefined,
    cwd,
    updatedAt: Date.now(),
    title: str(p?.title) || undefined,
    harness: str(p?.harness) || undefined,
    model: str(p?.model) || undefined,
  };
  // Both lists read the one keep-unlisted set: local in `refreshSessions`, a machine's in
  // `mergeMachineLists` and `machines.ts` `readThreads`. Kept even when the row is already listed:
  // the list a read is holding may have started before the thread, and must not take it away.
  keepUnlisted(summary);
  set((s) => {
    if (s.sessions.some((x) => x.id === key)) return {};
    return { sessions: [summary, ...s.sessions] };
  });
  if (host) void openThread(key);
}

/**
 * The computers whose own thread list came in whole this run: this one (LOCAL_HOST) once
 * `refreshSessions` read every page, a paired machine once `machines.ts` `readThreads` did. Only
 * there does a thread missing from the list mean it is gone.
 */
const wholeLists = new Set<string>();
let localListRead = 0;

/** Clear the per-computer full-list markers between tests. */
export function resetWholeLists(): void {
  wholeLists.clear();
  localListRead++;
  resetSidebarEventsForTests();
}

/** A computer's list came in (`whole` when it was every page), or it can no longer be trusted. */
export function noteThreadList(host: string, whole: boolean): void {
  if (whole) wholeLists.add(host);
  else wholeLists.delete(host);
}

export function hasCompleteThreadList(host: string): boolean {
  return wholeLists.has(host);
}

/**
 * Whether a thread no longer exists: its computer listed every thread it has and this one was not
 * among them. A list that stopped at its page cap, a machine that has not answered yet, or a read
 * that failed is not news that it is gone, so what waits on the thread keeps waiting.
 */
export function threadIsGone(id: string): boolean {
  const s = get();
  if (s.sessions.some((x) => x.id === id)) return false;
  const host = isRemoteThread(id) ? splitThreadKey(id).host : LOCAL_HOST;
  if (host === LOCAL_HOST && (!sessionsListed(s.engine) || s.sessionsCapped)) return false;
  return hasCompleteThreadList(host);
}

export async function refreshSessions(options: { quiet?: boolean } = {}): Promise<void> {
  const conn = connection;
  const read = ++localListRead;
  if (!conn || !get().agent?.listSessions) {
    noteThreadList(LOCAL_HOST, false);
    set((s) => ({ engine: transitionEngine(s.engine, { type: "listed" }), sessionsCapped: false }));
    return;
  }
  try {
    const capturedThreads = get().threads;
    const guardStatus = guardListedStatus();
    const guardFolder = guardListedFolder();
    const guardSnooze = guardListedSnooze();
    const reconcileUnordered = captureUnorderedStatuses();
    const isCurrent = () => read === localListRead && conn === connection;
    const prepareRows = (rows: SessionSummary[]) => {
      // A thread trashed while this read was out is not news that it came back.
      const visible = rows.filter((x) => !isTombstoned(x.id)).map((x) => guardFolder(guardStatus(x)));
      for (const x of visible)
        if (x.snoozedUntil !== undefined)
          applySnooze(
            x.id,
            guardSnooze(x.id, x.snoozedUntil !== null && x.snoozedUntil > Date.now() ? x.snoozedUntil : null),
          );
      return visible;
    };
    const preview = new Set<SessionSummary>();
    const rows = await readSessionPages(conn, 15_000, isCurrent, {
      continuationSize: 200,
      onFirstPage(page) {
        const state = get();
        if (sessionsListed(state.engine) || state.sessions.some((x) => !x.host)) return;
        for (const row of page) preview.add(row);
        const first = prepareRows(page);
        noteThreadList(LOCAL_HOST, false);
        set((s) => ({ sessions: byActivity([...first, ...s.sessions]), sessionsCapped: true }));
      },
    });
    if (!rows || !isCurrent()) return;
    if (preview.size) {
      const current = new Map(get().sessions.map((x) => [x.id, x]));
      for (const [index, row] of rows.entries()) {
        if (preview.has(row)) rows[index] = current.get(row.id) ?? row;
      }
    }
    const all = prepareRows(rows);
    const marks = reconcileStatusMarks(all);
    // Another computer's list is its own read: ask each connected machine again, too. The poll
    // (`startRunStatePoll`) reads this computer's engine only: a machine reports its own turns.
    if (
      !options.quiet ||
      Object.values(get().threads).some((t) => isRemoteThread(t.id) && (isRunning(t) || t.permissions.length))
    )
      void refreshMachineThreads();
    // A thread the engine does not list yet stays while the app keeps it; one it names now (or
    // one whose keep expired) needs nothing kept.
    const listed = new Set(all.map((x) => x.id));
    settleKeptUnlisted(LOCAL_HOST, listed);
    const stillKept = new Set(keptUnlisted(LOCAL_HOST, listed).map((x) => x.id));
    set((s) => {
      const started = s.sessions.filter(
        (x) => !x.host && !listed.has(x.id) && (s.threads[x.id] || stillKept.has(x.id)),
      );
      // Another machine's threads are listed by that machine (state/machines.ts), kept as they are.
      const remote = s.sessions.filter((x) => x.host);
      const sessions = byActivity([...started, ...all, ...remote]);
      noteThreadList(LOCAL_HOST, true);
      return {
        sessions,
        ...(marks ? { statusMarks: marks } : {}),
        engine: transitionEngine(s.engine, { type: "listed" }),
        sessionsCapped: false,
        // The new-thread screen starts in this computer's most recent project: another machine's
        // folder is not a folder here (**Run on** moves the thread there, with its own project).
        projectCwd: s.projectCwd || sessions.find((x) => !x.host)?.cwd || "",
      };
    });
    if (marks) store(STORAGE.statusMarks, JSON.stringify(marks));
    for (const row of all) reconcileUnordered(row.id, row.status);
    // A thread the engine no longer lists keeps no place in the arrangement.
    pruneSidebarOrder(get().sessions.map((x) => x.id));
    // The window's run flags give way to the engine's list where they have drifted (issue 3652).
    reconcileRunState(all, capturedThreads);
    // A link still Working beside a thread the engine says is idle is settled (issue 3541).
    reconcileLinks();
  } catch (error) {
    if (read !== localListRead || conn !== connection) return;
    set((s) => ({ engine: transitionEngine(s.engine, { type: "listed" }) }));
    if (!options.quiet) toast(`Could not list threads: ${errorText(error)}`, "error");
  }
}
