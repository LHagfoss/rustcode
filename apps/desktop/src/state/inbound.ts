import { modelEvent } from "./models";
import { setPanel, showPanel } from "./viewActions";
/**
 * Inbound ACP message dispatch: session updates, turn phase, activity,
 * permission requests, and orchestration calls. Split out of `state/store.ts`.
 */

import { type AcpConnection, type Inbound, type JsonObject, num, obj, str } from "../acp/jsonrpc";
import {
  activityWaitingCommands,
  isReportUpdate,
  Method,
  parsePermissionRequest,
  parseSessionUpdate,
  permissionCancelled,
  permissionSelected,
} from "../acp/types";
import { parseShownOn, parseWorktree, statusInUpdate, V2Method } from "../acp/v2";
import { WorkflowMethod } from "../acp/workflows";
import { ThemeMethod } from "../lib/themes";
import { permissionModeOf, receiveFollowUpUpdate, receiveSecretResult } from "./approvals";
import { type AppState, STORAGE, store } from "./appState";
import { automaticCompactionText } from "./autoCompact";
import { noteCompactionCard, runRequestedCompaction, scheduleAutoCompact } from "./autoCompactRun";
import { rememberCommands, serializeHarnessCommands } from "./commands";
import { transitionEngine } from "./engine";
import {
  answerOrchestration,
  linkWaitStarted,
  orchestrationCallDropped,
  reconcileLinks,
  wakeTick,
} from "./host";
import { inboxRequestKey } from "./inbox";
import { lostTurnStatus } from "./lostTurns";
import { changesFor } from "./machineOutbox";
import { patchMachineSession } from "./machines";
import { bodyFor, type NotifyEvent, notifyThread } from "./notify";
import { autoAnswer } from "./permissions";
import { startQueuedPrompt } from "./promptRun";
import { createdPull, deliverPullWatch, PULL_WATCH } from "./pullWatch";
import { nextQueued } from "./queue";
import { turnPhaseEnded } from "./rejoinedTurns";
import { engineBusy } from "./runState";
import { clearAdoptedRun } from "./runStatePoll";
import { threadCreated } from "./sessionSync";
import {
  forgetUnorderedStatus,
  requestSidebarRefresh,
  sidebarEventOrder,
  watchUnorderedStatus,
} from "./sidebarEvents";
import { connection, updateThread, useApp } from "./store";
import { onThemesChanged } from "./themeActions";
import {
  applyUpdate,
  beginEnginePhase,
  finishTurn,
  isLoaded,
  isRunning,
  isWoken,
  waitingOn,
  wakeTurn,
  withChildActivity,
} from "./thread";
import { threadDeleted } from "./threadActions";
import { isRemoteThread, LOCAL_HOST, splitThreadKey } from "./threadKeys";
import { connectionForThread } from "./threadMachines";
import { announceFinished, noteUnorderedSnooze, notifyTitle, receiveSnooze } from "./threadNotices";
import {
  noteUnorderedFolder,
  openThread,
  receiveActivity,
  receiveSessionFolder,
  selectThread,
} from "./threadOpen";
import {
  clearSettledNotifications,
  leaveSettledThreads,
  noteUnorderedStatus,
  receiveStatus,
  sessionById,
  statusOf,
  statusWritePending,
} from "./threadStatus";
import { toast } from "./toastActions";
import { harnessOf } from "./viewActions";
import { onWorkflowChanged } from "./workflows";

const get = () => useApp.getState();
const set = (patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) => useApp.setState(patch);

/**
 * `_rustcode/session/activity`: a turn parked on background commands (`waiting`), woken when they
 * finish (`running`), and that woken turn ending (`idle`). Only a woken turn is finished here; a
 * prompt the app sent ends with its own response. A loading thread's waits (`receiveActivity`).
 */
export function onSessionActivity(params: unknown) {
  const p = obj(params);
  const id = str(p?.sessionId);
  const state = str(p?.state);
  if (!id) return;
  const waitingCommands = p ? activityWaitingCommands(p) : undefined;
  if (get().sessions.some((row) => row.id === id && row.waitingCommands !== waitingCommands)) {
    set((s) => ({
      sessions: s.sessions.map((row) => (row.id === id ? { ...row, waitingCommands } : row)),
    }));
  }
  if (!get().threads[id]) return;
  const background = typeof p?.background === "number" ? p.background : 0;
  const before = get().threads[id];
  const wokenEnd = state !== "running" && isRunning(before) && isWoken(before);
  updateThread(id, (t) => {
    if (state === "running") return { ...wakeTurn(t), waiting: background || undefined };
    const waiting = state === "waiting" ? background || undefined : undefined;
    const ended = isRunning(t) && isWoken(t) ? finishTurn({ ...t, waiting }, "completed") : t;
    if (state === "waiting") return { ...ended, waiting: background || undefined };
    return { ...ended, waiting: undefined };
  });
  // The turn a thread woke itself for ended: the one finish worth announcing, when nothing it
  // started is still going (a turn that ended on "waiting on the tests" said nothing).
  if (wokenEnd) announceFinished(id);
  if (wokenEnd) void runQueueAfterWokenTurn(id, state === "idle").catch(() => undefined);
  if (state !== "running") scheduleAutoCompact(id);
}

/**
 * A woken turn ends here rather than in `runPrompt`, so the queue it held back starts here: a
 * message typed while the engine's own turn ran waited behind it with nothing left to send it.
 */
async function runQueueAfterWokenTurn(id: string, idle: boolean): Promise<void> {
  if (idle) await runRequestedCompaction(id);
  const thread = get().threads[id];
  if (thread && nextQueued(thread.queue, thread)) await startQueuedPrompt(id);
}

function onTurnPhase(params: unknown) {
  const p = obj(params);
  const id = str(p?.sessionId);
  if (!id || !get().threads[id]) return;
  if (str(p?.phase)) {
    const age = typeof p?.turnAgeMs === "number" ? p.turnAgeMs : undefined;
    updateThread(id, (t) => {
      const startedAt = age !== undefined ? Date.now() - age : (t.enginePhase?.startedAt ?? Date.now());
      // Rounding drift between notifications would make the timer jitter; keep the first start.
      if (t.enginePhase && Math.abs(t.enginePhase.startedAt - startedAt) < 2_000) return t;
      return beginEnginePhase(t, startedAt);
    });
  } else if (get().threads[id]?.enginePhase) {
    turnPhaseEnded(id);
  }
}

/**
 * `_rustcode/session/childActivity`: what the processes the thread's harness started are doing
 * (a build, a test run) while its turn runs. Kept for the stall notice, which counts a child that
 * still uses CPU as progress; no row is written for it.
 */
function onChildActivity(params: unknown) {
  const p = obj(params);
  const id = str(p?.sessionId);
  if (!id || !get().threads[id]) return;
  const processes = typeof p?.processes === "number" ? p.processes : 0;
  const cpuMs = typeof p?.cpuMs === "number" ? p.cpuMs : 0;
  const busiest = str(p?.busiest);
  const activeAgo = typeof p?.activeAgoMs === "number" ? p.activeAgoMs : undefined;
  const now = Date.now();
  updateThread(id, (t) =>
    withChildActivity(
      t,
      processes > 0
        ? {
            processes,
            cpuMs,
            ...(busiest ? { busiest } : {}),
            ...(activeAgo !== undefined ? { activeAt: now - activeAgo } : {}),
          }
        : undefined,
    ),
  );
}

/** `_rustcode/settings/changed`: the engine saw `settings.json` change. */
const SETTINGS_CHANGED = "_rustcode/settings/changed";

export async function handleInbound(
  message: Inbound,
  conn: AcpConnection | null = connection,
  host = LOCAL_HOST,
) {
  switch (message.type) {
    case "closed":
      if (host) {
        // One machine's channel closed: this computer's engine is untouched. Its threads stay
        // listed and read-only (`watchMachineConnection`), and a turn it ran ended with it.
        return;
      }
      set((s) => ({
        engine: transitionEngine(s.engine, { type: "closed", detail: message.reason }),
        threads: Object.fromEntries(
          Object.entries(s.threads).map(([id, t]) => [
            id,
            {
              ...(isRunning(t)
                ? finishTurn(t, "failed", Date.now(), "The server stopped during this turn.")
                : t),
              enginePhase: undefined,
            },
          ]),
        ),
      }));
      return;
    case "notification":
      if (message.method === Method.sessionUpdate) onSessionUpdate(message.params, conn, host);
      else if (message.method === Method.sessionTurnPhase) onTurnPhase(message.params);
      else if (message.method === Method.sessionActivity) receiveActivity(message.params);
      else if (message.method === Method.sessionChildActivity) onChildActivity(message.params);
      else if (message.method === Method.threadCreated) threadCreated(message.params);
      else if (message.method === Method.threadDeleted) threadDeleted(message.params);
      else if (message.method === V2Method.orchestrationCancelled)
        orchestrationCallDropped(message.params, host);
      else if (message.method === PULL_WATCH && conn)
        void deliverPullWatch(conn, message.params, host).catch(() => {});
      else if (message.method === WorkflowMethod.changed) onWorkflowChanged(message.params, host);
      else if (message.method === ThemeMethod.changed) onThemesChanged(message.params);
      // A setting changed outside this window: the CLI, an agent's `manage_settings`, another app.
      else if (message.method === SETTINGS_CHANGED)
        void import("./settingsScope").then((scope) => scope.onServerSettingsChanged(host, message.params));
      // A sign-in or a call now waits for the owner on that machine, or no longer does.
      else if (message.method === "_rustcode/outside/changed")
        void import("./outside").then((outside) => outside.refreshOutside(host));
      else if (message.method === "_rustcode/model/changed")
        modelEvent(
          message.params,
          get().selectedId,
          (mode) => {
            if (mode === "panel") showPanel("model");
            else if (get().panel === "model") setPanel(null);
          },
          get().threads[str(message.params.sessionId) ?? ""]?.turn?.startedAt,
        );
      else if (message.method === "_rustcode/browser/frame")
        void import("./browserPreview").then((bp) => bp.onBrowserFrameNotification(message.params, host));
      else if (message.method === "_rustcode/simulator/frame")
        void import("./simulators").then((sim) => sim.onSimulatorFrame(message.params, host));
      return;
    case "request":
      if (message.method === Method.requestPermission) {
        const parsed = parsePermissionRequest(message.id, message.params);
        if (!parsed) {
          conn?.respond(message.id, permissionCancelled);
          return;
        }
        // A thread this window has not opened (a child started elsewhere, or a thread after a
        // restart) is loaded first: the request is shown in its own chat and in the thread that
        // started it, and both answer it through the same card.
        if (!isLoaded(get().threads[parsed.sessionId])) await openThread(parsed.sessionId);
        const request = { ...parsed, at: Date.now() };
        const known = get().threads[request.sessionId];
        if (
          known?.completedQuestionCalls?.includes(request.toolCallId) ||
          (!!request.followUpDeliveryId &&
            known?.followUpResolvedDeliveryIds?.includes(request.followUpDeliveryId))
        ) {
          conn?.respond(message.id, permissionCancelled);
          return;
        }
        if (!get().threads[request.sessionId]) {
          conn?.respond(message.id, permissionCancelled);
          return;
        }
        const auto = autoAnswer(request, permissionModeOf(get(), request.sessionId));
        if (auto) {
          conn?.respond(message.id, permissionSelected(auto.id));
          return;
        }
        updateThread(request.sessionId, (t) => {
          // An approval holds its call: the turn's Trace draws that time apart
          // from the call's work (state/thread.ts `waitingOn`).
          const held = request.question ? t : waitingOn(t, request.toolCallId, request.at ?? Date.now());
          const permissions = [...held.permissions];
          const background = request.asyncFollowUp ? -1 : permissions.findIndex((p) => p.asyncFollowUp);
          permissions.splice(background < 0 ? permissions.length : background, 0, request);
          return { ...held, permissions };
        });
        // Its links stop their work clock while the user decides (state/delegates.ts).
        linkWaitStarted(request.sessionId);
        // The inbox is the screen that lists this request already: a toast there would
        // stack over its own first rows. Other toasts (copied, finished) still show. A thread the
        // user snoozed says nothing either: the request waits there until the snooze ends, and the
        // inbox and the badge leave it out until then (state/inbox.ts, state/notify.ts).
        const asleep = request.sessionId in get().snoozed;
        const event: NotifyEvent = {
          threadId: request.sessionId,
          kind: request.question ? "question" : "approval",
          key: String(request.rpcId),
          title: notifyTitle(request.sessionId),
          detail: request.question?.text,
        };
        if (!asleep && request.sessionId !== get().selectedId) {
          // On another computer, the notice says which one: two machines may run a thread each.
          toast(event.title, "info", {
            id: inboxRequestKey(request.sessionId, request.rpcId),
            detail: bodyFor(event),
            attention: true,
            action: { label: "Open", openOnClick: true, run: () => selectThread(request.sessionId) },
          });
        }
        // The system says the same, so a thread waiting behind another window is not forgotten.
        notifyThread(event, get());
        // A child that now waits on the user: its parent hears about it once.
        wakeTick();
        return;
      }
      if (message.method === V2Method.orchestration) {
        const result = await answerOrchestration(message.params, host);
        conn?.respond(message.id, result);
        return;
      }
      // Nothing else is advertised; answer so the engine never waits.
      conn?.respondError(message.id, -32601, `Method not found: ${message.method}`);
      return;
  }
}

function onSessionUpdate(params: JsonObject, conn: AcpConnection | null, host: string) {
  const sessionId = str(params.sessionId);
  if (!sessionId) return;
  const metadata = obj(obj(obj(params.update)?._meta)?.rustcode);
  const receipt = obj(metadata?.secretResult);
  if (receipt) return receiveSecretResult(sessionId, receipt);
  if (metadata && receiveFollowUpUpdate(sessionId, metadata)) return;
  if (
    typeof metadata?.pinned === "boolean" &&
    !changesFor(host).some((change) => change.kind === "pin" && change.key === sessionId)
  ) {
    const on = metadata.pinned;
    const before = get().pinned;
    const pinned =
      before.includes(sessionId) === on
        ? before
        : on
          ? [sessionId, ...before]
          : before.filter((id) => id !== sessionId);
    set((s) => ({
      pinned,
      sessions: s.sessions.map((row) => (row.id === sessionId ? { ...row, pinned: on } : row)),
    }));
    if (pinned !== before) store(STORAGE.pinned, JSON.stringify(pinned));
    if (host) patchMachineSession(host, splitThreadKey(sessionId).id, { pinned: on });
  }
  if (metadata?.snoozedUntil === null || typeof metadata?.snoozedUntil === "number") {
    const until = metadata.snoozedUntil as number | null;
    const value = until !== null && until > Date.now() ? until : null;
    const order = sidebarEventOrder(conn, sessionId, "snooze", metadata.snoozeRevision);
    if (order === "unversioned" && conn) {
      noteUnorderedSnooze(sessionId);
      requestSidebarRefresh(host);
    } else if (order !== "stale" && receiveSnooze(sessionId, value) && host) {
      patchMachineSession(host, splitThreadKey(sessionId).id, { snoozedUntil: value });
    }
  }
  if (typeof metadata?.cwd === "string") {
    const order = sidebarEventOrder(conn, sessionId, "folder", metadata.folderRevision);
    const repo = typeof metadata.repo === "string" ? metadata.repo : undefined;
    if (
      (order === "unversioned" && conn) ||
      (order !== "stale" && metadata.taskWorkspaceId != null && !("worktree" in metadata))
    ) {
      noteUnorderedFolder(sessionId);
      requestSidebarRefresh(host);
    } else if (order !== "stale")
      receiveSessionFolder(sessionId, metadata.cwd, repo, parseWorktree(metadata.worktree));
  }
  const shownOn = parseShownOn(metadata?.shownOn);
  if (shownOn)
    set((s) => ({ sessions: s.sessions.map((x) => (x.id === sessionId ? { ...x, shownOn } : x)) }));
  let update = parseSessionUpdate(params);
  // A compaction the app sent for the thread's own good says so, whichever
  // harness produced the card. The card's before → after comes from the usage
  // the meter keeps (`autoCompactBeforeUsage`).
  if (update.kind === "compaction" && update.phase !== "started" && noteCompactionCard(sessionId)) {
    if (update.phase === "completed") update = { ...update, text: automaticCompactionText(update.text) };
  }
  if (update.kind === "commands") {
    // The thread's own list, and the harness's last one for the next new thread on it.
    const harness = harnessOf(get(), sessionId);
    const next = harness ? rememberCommands(get().harnessCommands, harness, update.commands) : undefined;
    set((s) => ({
      sessionCommands: { ...s.sessionCommands, [sessionId]: update.commands },
      ...(harness && next ? { harnessCommands: next } : {}),
    }));
    if (next) store(STORAGE.harnessCommands, serializeHarnessCommands(next));
    return;
  }
  if (isReportUpdate(params) && update.kind === "agent") {
    // A report streams in chunks: they gather in one panel over the thread's composer and stay
    // out of the transcript (state/report.ts reads its shape).
    set((s) => ({
      report: {
        threadId: sessionId,
        text: s.report?.threadId === sessionId ? s.report.text + update.text : update.text,
      },
    }));
    return;
  }
  const status = statusInUpdate(params);
  const statusVersion = num(metadata?.statusVersion);
  const currentVersion = sessionById(get(), sessionId)?.statusVersion;
  const staleStatusVersion =
    statusVersion !== undefined && currentVersion !== undefined && statusVersion < currentVersion;
  const statusOrder = status ? sidebarEventOrder(conn, sessionId, "status", metadata?.statusRevision) : null;
  if (statusOrder === "new") forgetUnorderedStatus(sessionId);
  if (status && !staleStatusVersion && statusOrder === "unversioned" && conn) {
    const leaveWhenConfirmed =
      status === "done" &&
      metadata?.selfSettled === true &&
      get().selectedId === sessionId &&
      statusOf(get(), sessionId) !== "done";
    watchUnorderedStatus(sessionId, (confirmed) => {
      if (statusWritePending(sessionId)) return false;
      if (!confirmed) return true;
      if (isRemoteThread(sessionId) && (confirmed === "running" || confirmed === "needs_input"))
        void openThread(sessionId);
      if (confirmed === "done") clearSettledNotifications([sessionId]);
      const { [sessionId]: mark, ...marks } = get().statusMarks;
      const keepDoneMark = mark === "done" && engineBusy(confirmed);
      set((s) => ({
        engineRunning: engineBusy(confirmed) ? s.engineRunning : clearAdoptedRun(sessionId, s.engineRunning),
        ...(mark === undefined || keepDoneMark ? {} : { statusMarks: marks }),
      }));
      if (mark !== undefined && !keepDoneMark) store(STORAGE.statusMarks, JSON.stringify(marks));
      if (leaveWhenConfirmed && confirmed === "done" && get().selectedId === sessionId)
        leaveSettledThreads([sessionId]);
      lostTurnStatus(sessionId, confirmed);
      if (confirmed !== "running" && confirmed !== "needs_input") reconcileLinks();
      return true;
    });
    noteUnorderedStatus(sessionId);
    requestSidebarRefresh(host);
  }
  if (
    status &&
    !staleStatusVersion &&
    statusOrder !== "stale" &&
    (statusOrder !== "unversioned" || !conn) &&
    receiveStatus(sessionId, status, statusVersion)
  ) {
    if (isRemoteThread(sessionId) && (status === "running" || status === "needs_input"))
      void openThread(sessionId);
    const justSettled =
      status === "done" &&
      statusVersion !== undefined &&
      statusVersion > (currentVersion ?? 0) &&
      get().selectedId === sessionId &&
      statusOf(get(), sessionId) !== "done";
    if (status === "done") clearSettledNotifications([sessionId]);
    const { [sessionId]: mark, ...marks } = get().statusMarks;
    const keepDoneMark = mark === "done" && engineBusy(status);
    const patch = statusVersion === undefined ? { status } : { status, statusVersion };
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === sessionId ? { ...x, ...patch } : x)),
      engineRunning: engineBusy(status) ? s.engineRunning : clearAdoptedRun(sessionId, s.engineRunning),
      ...(mark === undefined || keepDoneMark ? {} : { statusMarks: marks }),
    }));
    if (mark !== undefined && !keepDoneMark) store(STORAGE.statusMarks, JSON.stringify(marks));
    if (host) patchMachineSession(host, splitThreadKey(sessionId).id, patch);
    if (justSettled || (status === "done" && metadata?.selfSettled === true))
      leaveSettledThreads([sessionId]);
    // A lost turn on this thread is settled now if the machine says it stopped running there.
    lostTurnStatus(sessionId, status);
    if (status !== "running" && status !== "needs_input") reconcileLinks();
  }
  if (update.kind === "title") {
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === sessionId ? { ...x, title: update.title } : x)),
    }));
  }
  updateThread(sessionId, (t) => applyUpdate(t, update));
  if (update.kind === "toolCallUpdate" || update.kind === "toolCall") {
    const thread = get().threads[sessionId];
    const index = thread?.toolIndex[update.id];
    const item = index === undefined ? undefined : thread?.items[index];
    if (item?.kind === "tool" && item.status === "completed") {
      const pull = createdPull(item.input, item.output ?? "");
      const cwd = get().sessions.find((session) => session.id === sessionId)?.cwd;
      if (pull && cwd)
        void connectionForThread(sessionId)
          ?.request(
            "_rustcode/pulls/watch/start",
            {
              sessionId: splitThreadKey(sessionId).id,
              cwd,
              ...pull,
              link: true,
            },
            60_000,
          )
          .catch(() => {});
    }
  }
}
