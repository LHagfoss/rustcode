import { withRunningTurnNote } from "./runningTurnNote";
import { isLoaded } from "./thread";
import { askConfirm } from "./threadActions";
// Thread status: looking a thread up, its review/done/idle status and the marks that keep it, and
// settling threads. Split out of state/store.ts; the state these write still lives in the app store.

import { RpcError } from "../acp/jsonrpc";
import type { SessionSummary } from "../acp/types";
import { type ThreadStatus, V2Method } from "../acp/v2";
import { scheduleAutoCompact } from "./autoCompactRun";
import { clearWaitingLinks } from "./host";
import { pendingStatus, queueChange, storedStatus } from "./machineOutbox";
import { patchMachineSession } from "./machines";
import { engineBusy } from "./runState";
import { requestSidebarRefresh } from "./sidebarEvents";
import {
  type AppState,
  connectionForThread,
  dismissToast,
  errorText,
  machineOfThread,
  remoteStatusPending,
  STORAGE,
  startNewThread,
  store,
  syncNote,
  threadIsRemote,
  toast,
  useApp,
  without,
} from "./store";
import { isContinueMessage, isRunning, isWakeMessage } from "./thread";
import { splitThreadKey } from "./threadKeys";

// Read through `useApp` at call time: store.ts imports this module, so `useApp` is not defined yet
// while this one loads.
const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

// The thread list by id, built once per list: selectors in every sidebar row run on each store
// change (60 times a second while a reply streams), so a scan of 500 sessions per row adds up.
const sessionIndex = new WeakMap<SessionSummary[], Map<string, SessionSummary>>();
export function sessionById(
  s: Pick<AppState, "sessions">,
  id: string | undefined,
): SessionSummary | undefined {
  if (id === undefined) return undefined;
  let index = sessionIndex.get(s.sessions);
  if (!index) {
    index = new Map();
    for (const x of s.sessions) if (!index.has(x.id)) index.set(x.id, x); // First wins, as `find` did.
    sessionIndex.set(s.sessions, index);
  }
  return index.get(id);
}

/**
 * What a thread is doing, for chips and the board: running or needs input
 * from the live turn, else review or done as the engine (or the app, on an
 * older engine) keeps it.
 */
export function statusOf(s: AppState, id: string): ThreadStatus {
  const t = s.threads[id];
  if (t?.permissions.length) return "needs_input";
  if (isRunning(t)) return "running";
  const listed = sessionById(s, id)?.status;
  if (listed === "stalled") return listed;
  // The engine's list says it works and this window has no turn for it (`reconcileRunState`).
  if (s.engineRunning[id]) return "running";
  // A remote turn belongs to its owner, even if this window never sent a
  // prompt or missed its activity notification before subscribing.
  if (threadIsRemote(id) && connectionForThread(id) && engineBusy(listed)) return listed as ThreadStatus;
  // A thread this window holds no stream for (never opened, or reset by a restart) has only the
  // engine's list to go by, and the list is read every few seconds (`startRunStatePoll`).
  if (!isLoaded(t) && !threadIsRemote(id) && engineBusy(listed)) return listed as ThreadStatus;
  const pending = remoteStatusPending.get(id);
  if (pending) return pending.status;
  const queued = threadIsRemote(id) ? pendingStatus(id) : undefined;
  if (queued) return queued;
  const mark = threadIsRemote(id) ? undefined : s.statusMarks[id];
  if (listed === "done" || listed === "review") return mark ?? listed;
  return mark ?? "idle";
}

type LocalStatusWrite = {
  confirmed: ThreadStatus | undefined;
  confirmedMark: ThreadStatus | undefined;
  status: "review" | "done" | "idle";
  sent?: ThreadStatus;
  ownerVersion?: number;
  refresh?: boolean;
  tail: Promise<void>;
  version: number;
};
const localStatusWrites = new Map<string, LocalStatusWrite>();
const statusVersions = new Map<string, number>();

export function resetThreadStatusForTests(): void {
  localStatusWrites.clear();
  statusVersions.clear();
}

export function statusWritePending(id: string): boolean {
  return localStatusWrites.has(id) || remoteStatusPending.has(id) || !!pendingStatus(id);
}

export function noteUnorderedStatus(id: string): void {
  statusVersions.set(id, (statusVersions.get(id) ?? 0) + 1);
  const pending = localStatusWrites.get(id) ?? remoteStatusPending.get(id);
  if (pending) pending.refresh = true;
}

export function receiveStatus(id: string, status: ThreadStatus, version?: number): boolean {
  const local = localStatusWrites.get(id);
  if (local && local.sent === status && version !== undefined) local.ownerVersion = version;
  const remote = remoteStatusPending.get(id);
  if (remote && remote.sent === status && version !== undefined) remote.ownerVersion = version;
  statusVersions.set(id, (statusVersions.get(id) ?? 0) + 1);
  const pending = local ?? remote;
  if (!pending) return true;
  if (status !== pending.status && status !== pending.sent) pending.refresh = true;
  return false;
}

/** Preserve a settle or reopen that raced a list request, including a write still being saved. */
export function guardListedStatus() {
  const before = get();
  const versions = new Map(statusVersions);
  const pending = new Set([...localStatusWrites.keys(), ...remoteStatusPending.keys()]);
  return (row: SessionSummary, id = row.id): SessionSummary => {
    const state = get();
    const currentRow = sessionById(state, id);
    const current = state.statusMarks[id] ?? currentRow?.status;
    const previous = before.statusMarks[id] ?? sessionById(before, id)?.status;
    const changed = previous !== current && (previous === "done" || current === "done");
    const ended =
      engineBusy(previous) && current !== undefined && !engineBusy(current) && engineBusy(row.status);
    const staleVersion =
      currentRow?.statusVersion !== undefined &&
      row.statusVersion !== undefined &&
      row.statusVersion < currentRow.statusVersion;
    if (
      ended ||
      changed ||
      staleVersion ||
      versions.get(id) !== statusVersions.get(id) ||
      pending.has(id) ||
      localStatusWrites.has(id) ||
      remoteStatusPending.has(id)
    )
      return { ...row, status: current, statusVersion: currentRow?.statusVersion };
    return row;
  };
}

function saveMarks(marks: Record<string, ThreadStatus>) {
  set({ statusMarks: marks });
  store(STORAGE.statusMarks, JSON.stringify(marks));
}

/**
 * Drop the marks the engine contradicts: it reports a status now, so a different one is the newer
 * truth — a settle or a review from the CLI, or another window — and the row has to say that. A
 * mark still covers an engine that reports no status at all (an older build, or a thread the list
 * has not caught up with).
 */
export function reconcileStatusMarks(listed: SessionSummary[]) {
  const next = { ...get().statusMarks };
  let dropped = false;
  for (const x of listed) {
    const mark = next[x.id];
    if (!x.status || mark === undefined || mark === x.status) continue;
    if (mark === "done" && engineBusy(x.status)) continue;
    delete next[x.id];
    dropped = true;
  }
  return dropped ? next : undefined;
}

export function clearStatusMark(id: string) {
  const { [id]: _gone, ...rest } = get().statusMarks;
  if (_gone) saveMarks(rest);
}

/** Settled threads keep user messages, but no longer wait for automatic notices. */
export function clearSettledNotifications(ids: string[]): void {
  clearWaitingLinks(ids.filter((id) => !threadIsRemote(id)));
  const wanted = new Set(ids);
  set((s) => ({
    threads: Object.fromEntries(
      Object.entries(s.threads).map(([id, thread]) => [
        id,
        wanted.has(id)
          ? {
              ...thread,
              queue: thread.queue.filter((row) => !isContinueMessage(row.text) && !isWakeMessage(row.text)),
            }
          : thread,
      ]),
    ),
    finished: Object.fromEntries(Object.entries(s.finished).filter(([id]) => !wanted.has(id))),
    failed: Object.fromEntries(Object.entries(s.failed).filter(([id]) => !wanted.has(id))),
  }));
}

/** Mark a thread for review, done, or back to idle; stored by the engine when it can, else by the app. */
export function setThreadStatus(id: string, status: "review" | "done" | "idle"): Promise<number> {
  return setThreadsStatus([id], status);
}

/**
 * The same for several threads at once: the app's list first, then the engine one request each.
 * Whatever fails is reported in one toast for the selection, not one per thread.
 */
export async function setThreadsStatus(ids: string[], status: "review" | "done" | "idle"): Promise<number> {
  const remote = ids.filter(threadIsRemote);
  const remoteRequests = remote.map(async (id) => {
    statusVersions.set(id, (statusVersions.get(id) ?? 0) + 1);
    const conn = connectionForThread(id);
    if (!conn) {
      // A paired machine that is away gets the change when it is back (`state/machineOutbox.ts`);
      // the row shows it now.
      if (!machineOfThread(id)) {
        toast("Could not save the status: That computer is not connected.", "error");
        return 1;
      }
      if (status === "done") clearSettledNotifications([id]);
      queueChange({
        kind: "status",
        key: id,
        value: status,
        base: storedStatus(statusOf(get(), id)),
        at: Date.now(),
      });
      set((s) => ({
        sessions: s.sessions.map((x) => (x.id === id ? { ...x, status } : x)),
        ...(status === "done"
          ? {
              failed: Object.fromEntries(Object.entries(s.failed).filter(([key]) => key !== id)),
              finished: without(s.finished, id),
            }
          : {}),
      }));
      return 0;
    }
    let pending = remoteStatusPending.get(id);
    if (!pending) {
      pending = { status, confirmed: statusOf(get(), id), tail: Promise.resolve(), version: 0 };
      remoteStatusPending.set(id, pending);
    }
    pending.status = status;
    const version = ++pending.version;
    const entry = pending;
    set((s) => ({ sessions: s.sessions.map((x) => (x.id === id ? { ...x, status } : x)) }));
    let failed = false;
    const request = entry.tail.then(async () => {
      entry.sent = status;
      entry.ownerVersion = undefined;
      try {
        await conn.request(V2Method.sessionStatus, { session_id: splitThreadKey(id).id, status }, 10_000);
        entry.confirmed = status;
        clearStatusMark(id);
        if (status === "done" && entry.version === version) clearSettledNotifications([id]);
      } catch (error) {
        failed = true;
        toast(`Could not save the status: ${errorText(error)}`, "error");
      }
      if (entry.version === version) {
        remoteStatusPending.delete(id);
        if (sessionById(get(), id)?.status !== entry.confirmed)
          set((s) => ({
            sessions: s.sessions.map((x) => (x.id === id ? { ...x, status: entry.confirmed } : x)),
          }));
        const { host, id: sessionId } = splitThreadKey(id);
        patchMachineSession(host, sessionId, {
          status: entry.confirmed,
          ...(!failed && entry.ownerVersion !== undefined ? { statusVersion: entry.ownerVersion } : {}),
        });
        if (entry.refresh) requestSidebarRefresh(host);
      }
    });
    entry.tail = request;
    await request;
    return failed ? 1 : 0;
  });
  const remoteErrors = () =>
    Promise.all(remoteRequests).then((results) => results.reduce<number>((a, b) => a + b, 0));
  ids = ids.filter((id) => !threadIsRemote(id));
  if (!ids.length) return remoteErrors();
  const before = get();
  const writes = ids.map((id) => {
    let entry = localStatusWrites.get(id);
    if (!entry) {
      entry = {
        confirmed: sessionById(before, id)?.status,
        confirmedMark: before.statusMarks[id],
        status,
        tail: Promise.resolve(),
        version: 0,
      };
      localStatusWrites.set(id, entry);
    }
    entry.status = status;
    statusVersions.set(id, (statusVersions.get(id) ?? 0) + 1);
    return { id, entry, version: ++entry.version };
  });
  const wanted = new Set(ids);
  const marks = { ...get().statusMarks };
  for (const id of ids) {
    if (status === "idle") delete marks[id];
    else marks[id] = status;
  }
  set((s) => ({
    sessions: s.sessions.map((x) => (wanted.has(x.id) ? { ...x, status } : x)),
    statusMarks: marks,
  }));
  store(STORAGE.statusMarks, JSON.stringify(marks));
  for (const id of ids) scheduleAutoCompact(id);
  const errors: unknown[] = [];
  await Promise.all(
    writes.map(async ({ id, entry, version }) => {
      const request = entry.tail.then(async () => {
        entry.sent = status;
        entry.ownerVersion = undefined;
        const conn = get().features.status ? connectionForThread(id) : null;
        let succeeded = true;
        try {
          if (conn)
            await conn.request(V2Method.sessionStatus, { session_id: splitThreadKey(id).id, status }, 10_000);
        } catch (error) {
          if (!(error instanceof RpcError && error.isMethodNotFound)) {
            succeeded = false;
            errors.push(error);
          }
        }
        if (succeeded) {
          entry.confirmed = status;
          entry.confirmedMark = status === "idle" ? undefined : status;
        }
        if (entry.version === version) {
          localStatusWrites.delete(id);
          if (!succeeded) {
            const restored = { ...get().statusMarks };
            if (entry.confirmedMark === undefined) delete restored[id];
            else restored[id] = entry.confirmedMark;
            set((s) => ({
              sessions: s.sessions.map((x) => (x.id === id ? { ...x, status: entry.confirmed } : x)),
              statusMarks: restored,
            }));
            store(STORAGE.statusMarks, JSON.stringify(restored));
          } else {
            if (entry.ownerVersion !== undefined) {
              const ownerVersion = entry.ownerVersion;
              set((s) => ({
                sessions: s.sessions.map((x) =>
                  x.id === id ? { ...x, statusVersion: Math.max(x.statusVersion ?? 0, ownerVersion) } : x,
                ),
              }));
            }
            if (status === "done") clearSettledNotifications([id]);
          }
          if (entry.refresh) requestSidebarRefresh("");
        }
      });
      entry.tail = request;
      await request;
    }),
  );
  if (errors.length) {
    const first = errorText(errors[0]);
    toast(
      ids.length === 1
        ? `Could not save the status: ${first}`
        : `Could not save the status of ${errors.length} of ${ids.length} threads: ${first}`,
      "error",
    );
  }
  return errors.length + (await remoteErrors());
}

/**
 * Leaves the thread on screen for the new-thread screen in the same folder when it is among `ids`,
 * which were just settled. Only the chat moves: the board, review and compare have no new-thread
 * screen, so a settle there stays on that view.
 */
export function leaveSettledThreads(ids: string[]): void {
  const { view, selectedId, settings } = get();
  if (!settings && view.kind === "chat" && selectedId && ids.includes(selectedId)) startNewThread();
}

export function requestSettle(ids: string[], clear?: () => void) {
  const state = get();
  const run = () => {
    void settleThreads(ids);
    clear?.();
  };
  const running = ids.filter(
    (id) => isRunning(state.threads[id]) || statusOf(state, id) === "running",
  ).length;
  if (ids.length < 2 || !running) return run();
  askConfirm({
    title: `Settle ${ids.length} threads?`,
    message: withRunningTurnNote("They move out of the active list.", "settle", running),
    action: "Settle",
    run,
  });
}

/**
 * Settles threads (marks them Done) because the user asked: one Undo toast puts
 * each back the way it was (review stays review, the rest go back to idle).
 *
 * Settling the thread on screen in the chat leaves it, with the panel, for the
 * new-thread screen in the same folder; the board, review and compare have no
 * new-thread screen, so settling there stays on that view. An agent's
 * `update_session` settle is the user's own ask too ("settle this") and leaves
 * the screen the same way (`leaveSettledThreads`). A caller that is not the
 * user — an agent's `organize`, a fan-out's cleanup, a thread merged on the
 * engine — calls `setThreadStatus` alone, which never moves the screen.
 */
export async function settleThreads(ids: string[]): Promise<void> {
  const state = get();
  const before = ids.map((id) => ({ id, status: statusOf(state, id) })).filter((x) => x.status !== "done");
  if (!before.length) {
    toast("Already settled", "info");
    return;
  }
  const saving = setThreadsStatus(
    before.map((x) => x.id),
    "done",
  );
  if (get().selectedId === state.selectedId) leaveSettledThreads(before.map((x) => x.id));
  const blank = get();
  const title =
    before.length === 1
      ? sessionById(state, before[0]!.id)?.title || get().threads[before[0]!.id]?.title || "New thread"
      : "";
  const restore = () => {
    const current = get();
    if (
      state.selectedId &&
      blank.selectedId === null &&
      current.selectedId === null &&
      current.view.kind === "chat" &&
      !current.settings &&
      current.projectCwd === blank.projectCwd &&
      current.newThread === blank.newThread &&
      current.drafts === blank.drafts &&
      statusOf(current, state.selectedId) !== "done"
    )
      set({
        selectedId: state.selectedId,
        panel: state.panel,
        peekId: state.peekId,
        detailsDocked: state.detailsDocked,
        infoOverlay: state.infoOverlay,
      });
  };
  let undone = false;
  const action = {
    label: "Undo",
    run: () => {
      undone = true;
      const review = before.filter((x) => x.status === "review").map((x) => x.id);
      const rest = before.filter((x) => x.status !== "review").map((x) => x.id);
      if (review.length) void setThreadsStatus(review, "review");
      if (rest.length) void setThreadsStatus(rest, "idle");
      restore();
    },
  };
  const text = before.length === 1 ? `Settled "${title}"` : `Settled ${before.length} threads`;
  const pending = toast(text, "info", { persist: true, detail: "Saving…", action });
  const failed = await saving;
  if (failed || undone) {
    dismissToast(pending);
    if (failed) restore();
    return;
  }
  toast(
    text +
      syncNote(
        before.map((x) => x.id),
        ".",
      ),
    "info",
    { id: pending, action },
  );
}

/** Settles one thread, with the same Undo and the same rule about leaving the screen. */
export function settleThread(id: string): Promise<void> {
  return settleThreads([id]);
}

/**
 * Unsettles the settled threads among `ids` (the sidebar's selection bar and
 * the selection's menu): a Review mark on the others stays Review. Quiet on
 * purpose — the toast confirms the change and offers no Undo.
 *
 * `quiet` is for a message sent to a settled thread: it moves back to the
 * active list because the user wrote to it, not because they asked to unsettle
 * anything, so the send says nothing about it.
 */
export function unsettleThreads(ids: string[], options: { quiet?: boolean } = {}): void {
  const state = get();
  const settled = ids.filter((id) => (state.statusMarks[id] ?? sessionById(state, id)?.status) === "done");
  if (!settled.length) return;
  void setThreadsStatus(settled, "idle");
  if (options.quiet) return;
  toast(
    `${settled.length === 1 ? "Unsettled" : `Unsettled ${settled.length} threads`}${syncNote(settled, ".")}`,
    "info",
  );
}
