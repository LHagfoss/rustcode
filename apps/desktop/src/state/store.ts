import { forcingStops } from "./promptRun";
import { parseAppFont, parseTextSize } from "./settingsActions";
import { resetMachinesForTests, startMachineRouting } from "./threadMachines";

export * from "./settingsActions";

import { commandsFor, parsePanels } from "./viewActions";

export * from "./viewActions";

import {
  type AppState,
  type CachedPlan,
  loadActivityDetail,
  loadTotalLimit,
  parseNewThreadAccounts,
  parseNewThreadDrafts,
  SETTINGS_DEFAULTS,
  STORAGE,
  store,
  stored,
  storedFlag,
  storedJson,
  storedThreadLimit,
  storedWindowTransparency,
} from "./appState";

export * from "./appState";

import { replayPace } from "./replayPace";
// App state (Zustand) and the engine controller that drives it over ACP.
// Components read slices with `useApp(selector)` and call the actions below.

import { create } from "zustand";
import { refreshThemes } from "./themeActions";

export { createTheme, setActiveTheme } from "./themeActions";

import { syncAccess } from "./accessSync";
import { startAgentPolling } from "./agentActions";
import { refreshGrants } from "./approvals";
import { forgetAskedModels, refreshHarnesses } from "./harnessActions";

export { agentHistory, hasAgents, refreshAgents, startAgentPolling } from "./agentActions";

export { refreshCheckpoints, returnToAttempt, rewindCheckpoint, turnDiff } from "./checkpointActions";

export {
  askConfirm,
  cancelEdit,
  canRewind,
  closeConfirm,
  dismissInbox,
  editMessage,
  forgetSidebarOrder,
  pruneSidebarOrder,
  renameRemoteThread,
  renameThread,
  restoreInbox,
  retryMessage,
  retryThread,
  setArchived,
  setPinned,
  setSectionOrder,
  threadDeleted,
  togglePin,
  trashThread,
} from "./threadActions";

import { sessionById, statusOf } from "./threadStatus";

export {
  accountSlug,
  accountsOf,
  addCustomHarness,
  addHarnessAccount,
  appChoices,
  checkHarnessAccounts,
  clearNewThreadDraft,
  completeOnboarding,
  discardCustomHarness,
  effortMemory,
  enableCustomHarness,
  ensureCodexFastMode,
  ensureHarnessModels,
  fetchHarnessModels,
  forgetAskedModels,
  type LocalChoice,
  lastAccountFor,
  localChoices,
  noteChoice,
  pickNewThreadAccount,
  pickNewThreadAccountOn,
  pickNewThreadChoice,
  refreshAllHarnessModels,
  refreshHarnesses,
  rememberModelEffort,
  removeHarness,
  removeHarnessAccount,
  setDefaultHarness,
  setHarnessAdvanced,
  setHarnessEnabled,
  setNewThreadChoice,
  switchNewThreadHarness,
  switchThreadAccount,
  switchThreadHarness,
} from "./harnessActions";
export {
  clearStatusMark,
  leaveSettledThreads,
  sessionById,
  setThreadStatus,
  setThreadsStatus,
  settleThread,
  settleThreads,
  statusOf,
  unsettleThreads,
} from "./threadStatus";

import { prunePlans, refreshPlanCache, startPlanPolling, stopPlanPolling } from "./planUsage";

export {
  answerPermission,
  answerQuestion,
  answerQuestionOptions,
  answerQuestionText,
  answerSecret,
  approveAll,
  clearPermissionModes,
  defaultModeFor,
  handOutAccess,
  hasOwnPermissionMode,
  inheritedModeOf,
  permissionModeOf,
  RESOLVED_APPROVAL_MS,
  RESOLVED_EXIT_MS,
  type ResolvedApproval,
  refreshGrants,
  revokeGrant,
  secretTargets,
  setDefaultPermissionMode,
  setPermissionMode,
  setProjectPermissionMode,
} from "./approvals";

export {
  backgroundPlansAsk,
  commitPlansAnswer,
  forgetPlans,
  mergePlans,
  onlyCachedPlan,
  ownPlanUsageDue,
  PLAN_CACHE_POLL_MS,
  PLAN_STALE_MARGIN_MS,
  planCacheStale,
  planIsStale,
  planNow,
  plansToCache,
  pollPlans,
  prunePlans,
  refreshPlanCache,
  refreshPlanUsage,
  refreshReadPlanLogins,
  shownPlan,
  startPlanPolling,
  windowNow,
} from "./planUsage";

import { AcpConnection, type Json, type JsonObject, obj, RpcError, str } from "../acp/jsonrpc";
import type { Transport } from "../acp/transport";
import { initializeParams, Method, parseAgentInfo, parseSessionUpdate } from "../acp/types";
import { STATUS_LABEL, type ThreadStatus, V2Method } from "../acp/v2";
import { announce, mountAnnouncer } from "../lib/announce";
import { parseChatWidth } from "../lib/chatWidth";
import { capServerLogLine } from "../lib/diagnostics";
import { parseOverrides } from "../lib/keys";
import { parseNotifySoundTone, parseNotifySoundVolume } from "../lib/notifySound";
import { setShellTransport } from "../lib/shell";
import { writeStorage } from "../lib/storage";
import {
  applyWindowTitle,
  momentOf,
  spokenTitle,
  type ThreadMoment,
  threadAnnouncement,
  windowStatus,
  windowTitle,
} from "./announceThreads";
import { DEFAULT_AUTO_COMPACT, parseAutoCompactSettings } from "./autoCompact";
import { forgetAutoCompact, noteTyping } from "./autoCompactRun";
import { createBatcher, frameQueue } from "./batch";
import { parseHarnessCommands } from "./commands";
import { type ComposeExtras, emptyExtras, hasExtras } from "./compose";
import {
  continueDueThreads,
  continueInternetThreads,
  interruptedThreads,
  resetContinueWaits,
  resumeInterrupted,
  syncWaitTimers,
  watchRunningThreads,
} from "./continueThreads";
import { DRAFT_EXTRAS_KEY, parseExtrasBook, persistableExtras } from "./draftExtras";
import { DRAFTS_KEY, parseDrafts, persistable, withDraft } from "./drafts";
import { type EngineEvent, type EngineState, initialEngine, startingText, transitionEngine } from "./engine";
import { selectOption } from "./harness";
import { sanitizeHeaderButtons } from "./headerButtons";
import { loadBook, resetLinkBook, resetWaits, restoreQueuedThreads, syncLinkBook, wakeTick } from "./host";
import { loadQueueBook } from "./hostQueue";
import { handleInbound } from "./inbound";
import type { InboxDismissals } from "./inboxDismissed";
import type { InternetWait } from "./internetWait";
import type { LimitWait } from "./limitResume";
import { resetLostTurns } from "./lostTurns";
import { useOutbox } from "./machineOutbox";
import { flushingOutbox } from "./machineSync";
import { startNotifications, warmingUp } from "./notify";
import { CAPABILITY_VERSION, WAKE_BATCH_DEFAULT_S } from "./orchestration";
import { clearPageCache } from "./pageCache";
import { type PermissionMode, parsePermissionMode } from "./permissions";
import { projectKey } from "./projectBook";
import { subscribePullWatches } from "./pullWatch";
import {
  keepQueuedEditDrafts,
  loadQueuedEditDrafts,
  parseQueuedEdits,
  QUEUED_EDITS_KEY,
} from "./queuedEditDrafts";
import { configureQueuedPromptReceipts } from "./queuedPromptReceipt";
import { parseRecapMinutes } from "./recap";
import { resetRemoteStatusReads } from "./remoteAccess";
import { forgetRunDrift, resetRunStatePoll, startRunStatePoll } from "./runStatePoll";
import { parseScheduleBook, SCHEDULED_KEY } from "./schedule";
import { continueDueScheduled, resetScheduledSends, restoreScheduled } from "./scheduledSends";
import { refreshSessions, resetWholeLists, syncPinsAndSettled } from "./sessionSync";
import { adoptedSetupDrafts } from "./setupDrafts";
import type { SidebarOrder } from "./sidebarOrder";
import { resetStops, setStopSink } from "./stopTrace";
import { endTurn, foldingBatch, isBatchOwned, ownInBatch, type ThreadState } from "./thread";
import { LOCAL_HOST } from "./threadKeys";
import { resetThreadListGuards } from "./threadListGuards";
import { autoRepaired, loading, opening, openThread, resetFocusList, selectThread } from "./threadOpen";
import { resetThreadStatusForTests } from "./threadStatus";
import { dismissToast, toast, updateToast } from "./toastActions";
import { isPrimaryWindow, isWindowRoleKnown, primaryRoleChanges, whenPrimaryWindow } from "./windowRole";
import { subscribeWorkflows } from "./workflows";

export {
  cancelWait,
  continueDueThreads,
  continueInternetThreads,
  dropInternetWait,
  dropLimitWait,
  limitTime,
  RESUME_TEXT,
  releaseLimitWaitLink,
  resumeWaitNow,
  setContinueAfterLimit,
} from "./continueThreads";
export { handleInbound, onSessionActivity } from "./inbound";
export { lostTurn, setLostMachineMsForTests } from "./lostTurns";
export { flushMachineOutbox, remoteStatusPending, syncNote } from "./machineSync";
export {
  continueDueScheduled,
  removeScheduled,
  restoreScheduled,
  scheduleMessage,
  sendScheduledNow,
} from "./scheduledSends";
export {
  acceptsImages,
  cancelQueuedEdit,
  forkThread,
  moveQueued,
  openSideChat,
  quoteMessage,
  removeQueued,
  resumeQueue,
  runCommandAction,
  saveQueuedEdit,
  sendDecisionFor,
  sendQueuedNow,
  sendSideChatToParent,
  setQueuedEditExtras,
  setQueuedEditText,
  startPullThread,
  startQueuedEdit,
  steer,
  steeringOf,
  steerOrSubmit,
  submit,
  submitEdit,
  threadHarness,
  turnState,
  updateQueued,
} from "./sendActions";
export {
  hasCompleteThreadList,
  noteThreadList,
  refreshSessions,
  searchThreads,
  threadCreated,
  threadIsGone,
} from "./sessionSync";
export {
  beginCreatingSession,
  deferAnnouncement,
  endCreatingSession,
  isKeptUnlisted,
  isTombstoned,
  keepUnlisted,
  keptUnlisted,
  keptUnlistedThreads,
  releaseAnnouncements,
  settleKeptUnlisted,
  tombstoneThread,
  untombstoneThread,
} from "./threadListGuards";
export {
  moveMachineBlockedReason,
  moveThreadToMachine,
  planMachineMoveDestination,
  rememberedMachineOrigin,
  rememberMachineOrigin,
  resetMoveMachineForTests,
  resolveTargetHarness,
  useMovingMachine,
} from "./threadMoveMachine";
export {
  announceFinished,
  applySnooze,
  askCustomSnooze,
  clearFinished,
  finishToast,
  markFinished,
  markUnread,
  seeFailure,
  setSnoozed,
  snoozeThread,
  snoozeWakeEvent,
  wakeOnWrite,
  wakeSnoozed,
  without,
} from "./threadNotices";
export {
  cancelPendingSetup,
  closeThread,
  createSession,
  createThread,
  dismissPendingSetup,
  HOME_FOLDER,
  isRepairableOpenError,
  lacksModels,
  loading,
  loadMachineHarnesses,
  moveThread,
  newThreadChoice,
  opening,
  openThread,
  projectThreadChoice,
  refreshSessionsOnFocus,
  repairThread,
  retryPendingSetup,
  selectThread,
  setDefaultCwd,
  setNewThreadHost,
  setProjectCwd,
  startNewThread,
} from "./threadOpen";
export {
  clearToasts,
  dismissToast,
  expireToasts,
  setToastsPaused,
  toast,
  updateToast,
} from "./toastActions";

export type { Toast, ToastTone } from "./toasts";

export const APP_VERSION = "0.1.0";

/** The `initialize` sent a paired machine: its threads drawn with this app's Smart UI and viz,
 * and full fleet orchestration hosted by this app (with `engineOrchestration` as fallback while
 * this app is away). */
export const machineInitializeParams = (): JsonObject =>
  initializeParams(APP_VERSION, {
    smartUi: useApp.getState().smartUi,
    visualizations: 2,
    threads: 1,
    orchestration: useApp.getState().orchestration ? CAPABILITY_VERSION : undefined,
    engineOrchestration: useApp.getState().orchestration ? 1 : undefined,
  });

// Engine lines are applied a frame at a time; see batch.ts.
const batcher = createBatcher<AppState>();
const initialNewThreadDrafts = parseNewThreadDrafts(stored(STORAGE.newThreadDrafts));
const initialNewThreadAccounts = parseNewThreadAccounts(stored(STORAGE.newThreadAccounts));

export const useApp = create<AppState>((_set, _get, api) => ({
  // Lets `batcher.batch` defer subscribers (adds no state).
  ...batcher.attach(api),
  pinned: storedJson<string[]>(STORAGE.pinned, []),
  sidebarOrder: storedJson<SidebarOrder>(STORAGE.sidebarOrder, {}),
  archived: storedJson<Record<string, number>>(STORAGE.archived, {}),
  messaged: storedJson<Record<string, number>>(STORAGE.messaged, {}),
  inboxDismissed: storedJson<InboxDismissals>(STORAGE.inboxDismissed, {}),
  editing: {},
  queuedEdits: parseQueuedEdits(stored(QUEUED_EDITS_KEY)),
  confirm: null,
  // On unless turned off: an agent asks before it starts or messages a thread (Ask), so
  // delegating is there to use without first finding the setting.
  orchestration: storedFlag(STORAGE.orchestration, SETTINGS_DEFAULTS.orchestration),
  threadLimit: storedThreadLimit(STORAGE.threadLimit, SETTINGS_DEFAULTS.threadLimit),
  totalLimit: loadTotalLimit(),
  trustDelegateAccounts: storedFlag(STORAGE.trustDelegateAccounts, SETTINGS_DEFAULTS.trustDelegateAccounts),
  // On unless turned off: reading knows no project boundary, so an agent asked
  // about the user's work is not answered with a fragment of it.
  readAcrossProjects: storedFlag(STORAGE.readAcrossProjects, SETTINGS_DEFAULTS.readAcrossProjects),
  // Kept on the server only (`limit-fallback`, `limit-fallback-map`); hydrated at start.
  limitFallback: false,
  limitFallbackMap: [],
  wakeBatchSeconds: WAKE_BATCH_DEFAULT_S,
  resumeAfterRestart: storedFlag(STORAGE.resumeAfterRestart, SETTINGS_DEFAULTS.resumeAfterRestart),
  systemNotifications: storedFlag(STORAGE.systemNotifications, SETTINGS_DEFAULTS.systemNotifications),
  notificationsBackgroundOnly: storedFlag(
    STORAGE.notificationsBackgroundOnly,
    SETTINGS_DEFAULTS.notificationsBackgroundOnly,
  ),
  notificationSound: storedFlag(STORAGE.notificationSound, SETTINGS_DEFAULTS.notificationSound),
  notificationSoundTone: parseNotifySoundTone(stored(STORAGE.notificationSoundTone)),
  notificationSoundVolume: parseNotifySoundVolume(stored(STORAGE.notificationSoundVolume)),
  chatRecaps: storedFlag(STORAGE.chatRecaps, SETTINGS_DEFAULTS.chatRecaps),
  recapMinutes: parseRecapMinutes(stored(STORAGE.recapMinutes)),
  recaps: {},
  continueAfterLimit: storedFlag(STORAGE.continueAfterLimit, SETTINGS_DEFAULTS.continueAfterLimit),
  limitWaits: storedJson<Record<string, LimitWait>>(STORAGE.limitWaits, {}),
  internetWaits: storedJson<Record<string, InternetWait>>(STORAGE.internetWaits, {}),
  font: parseAppFont(stored(STORAGE.font), stored(STORAGE.roundedFont)),
  textSize: parseTextSize(stored(STORAGE.textSize)),
  animateStreaming: storedFlag(STORAGE.animateStreaming, SETTINGS_DEFAULTS.animateStreaming),
  reduceTransparency: storedFlag(STORAGE.reduceTransparency, SETTINGS_DEFAULTS.reduceTransparency),
  windowTransparency: storedWindowTransparency(),
  chatWidth: parseChatWidth(stored(STORAGE.chatWidth)),
  activityDetail: loadActivityDetail(),
  showNewThreadPrompts: storedFlag(STORAGE.showNewThreadPrompts, SETTINGS_DEFAULTS.showNewThreadPrompts),
  headerButtons: sanitizeHeaderButtons(storedJson<unknown>(STORAGE.headerButtons, null)),
  shortcuts: parseOverrides(stored(STORAGE.shortcuts)),
  orchestrationPending: false,
  links: loadBook(),
  grant: null,
  features: {},
  statusMarks: storedJson<Record<string, ThreadStatus>>(STORAGE.statusMarks, {}),
  engineRunning: {},
  autoCompact: parseAutoCompactSettings(stored(STORAGE.autoCompact)),
  autoCompactOff: storedJson<Record<string, boolean>>(STORAGE.autoCompactOff, {}),
  snoozed: storedJson<Record<string, number>>(STORAGE.snoozed, {}),
  woke: {},
  snoozeAsk: null,
  defaultPermissionMode: parsePermissionMode(stored(STORAGE.permissionMode)),
  projectPermissionModes: loadProjectPermissionModes(),
  permissionModes: loadPermissionPins(),
  handedAccess: storedJson<Record<string, true>>(STORAGE.handedAccess, {}),
  newThreadPermissionMode: null,
  finished: {},
  failed: {},
  grants: [],
  browserGrants: {},
  resolvedApprovals: {},
  remote: null,
  pairing: { phase: "idle" },
  remoteByThread: {},
  remoteError: null,
  connectCode: null,
  view: { kind: "chat" },
  checkpoints: {},
  attempts: {},
  newWorktree: { on: false, branch: "", edited: false },
  pendingSetup: null,
  backgroundSetups: {},
  smartUi: storedFlag(STORAGE.smartUi, SETTINGS_DEFAULTS.smartUi),
  smartUiPending: false,
  panel: null,
  detailsDocked: false,
  infoFits: true,
  infoOverlay: false,
  peekId: null,
  panelByThread: parsePanels(storedJson<unknown>(STORAGE.panelByThread, {})),
  agents: {},
  planUsage: {},
  planCache: prunePlans(storedJson<Record<string, CachedPlan>>(STORAGE.planCache, {})),
  signedOutLogins: {},
  engine: initialEngine,
  engineLog: [],
  sessions: [],
  machineNames: {},
  connectedHosts: [],
  sessionsCapped: false,
  threads: {},
  selectedId: null,
  projectCwd: stored(STORAGE.project) ?? "",
  defaultCwd: stored(STORAGE.project) ?? "",
  newThread: initialNewThreadDrafts[LOCAL_HOST] ?? null,
  newThreadAccount: initialNewThreadAccounts[LOCAL_HOST] ?? null,
  newThreadDrafts: initialNewThreadDrafts,
  newThreadAccounts: initialNewThreadAccounts,
  newThreadHost: LOCAL_HOST,
  remoteHarnesses: {},
  harnesses: null,
  baseCommands: [],
  harnessCommands: parseHarnessCommands(stored(STORAGE.harnessCommands)),
  sessionCommands: {},
  ...adoptedSetupDrafts({
    drafts: parseDrafts(stored(DRAFTS_KEY)),
    extras: parseExtrasBook(stored(DRAFT_EXTRAS_KEY)),
  }),
  scheduled: parseScheduleBook(stored(SCHEDULED_KEY)),
  settings: null,
  settingsMachine: null,
  settingsLanding: null,
  settingsSubpage: null,
  switcherOpen: false,
  modelPickerAsk: null,
  report: null,
  onboardingOpen: false,
  sidebarHidden: stored(STORAGE.sidebar) === "1",
  toasts: [],
  toastsPaused: false,
  theme: (stored(STORAGE.theme) as AppState["theme"] | null) ?? SETTINGS_DEFAULTS.theme,
  themes: null,
  themeActive: stored(STORAGE.themeActive) ?? "rustcode",
}));

const set = useApp.setState;
const get = useApp.getState;

export function updateThread(id: string, fn: (thread: ThreadState) => ThreadState) {
  const apply = (state: AppState) => {
    const thread = state.threads[id];
    if (!thread) return null;
    const next = fn(thread);
    if (next === thread) return null;
    const configChanged = next.configOptions !== thread.configOptions;
    if (batcher.inBatch() && isBatchOwned(state.threads) && !configChanged) {
      state.threads[id] = next;
      return null;
    }
    const model =
      configChanged && next.configOptions ? selectOption(next.configOptions, "model")?.current : undefined;
    const threads = batcher.inBatch()
      ? ownInBatch({ ...state.threads, [id]: next })
      : { ...state.threads, [id]: next };
    return {
      threads,
      ...(model ? { sessions: state.sessions.map((x) => (x.id === id ? { ...x, model } : x)) } : {}),
    };
  };
  if (batcher.inBatch()) {
    const patch = apply(get());
    if (patch) set(patch);
    return;
  }
  set((state) => apply(state) ?? state);
}

/**
 * What an error says in words. The engine answers a failed method with a
 * generic name in `message` ("Invalid params") and the reason in `data` — a
 * folder that is not a git repository, a session already active — so the
 * reason wins when there is one.
 */
export function errorText(error: unknown): string {
  // A paired computer's gateway refuses a method it does not relay: one on an older RustCode
  // than this app, which says so instead of "not permitted over remote ACP".
  if (error instanceof RpcError && str(obj(error.data)?.code) === "unauthorized_access") {
    return "The computer this thread runs on does not take that from another computer yet; update RustCode there.";
  }
  if (error instanceof RpcError) {
    const detail = rpcReason(error.data);
    if (detail) return detail;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The reason inside an error's `data`: its message field, or the data when it is text. */
function rpcReason(data: Json | undefined): string | null {
  const text = str(data) ?? str(obj(data)?.message) ?? str(obj(obj(data)?.error)?.message);
  const trimmed = text?.trim();
  return trimmed ? trimmed : null;
}

// ---------------------------------------------------------------- connection

export let connection: AcpConnection | null = null;
let transport: Transport | null = null;

export function engine(): AcpConnection {
  if (!connection) throw new Error("The server is not connected.");
  return connection;
}

/** Engine lines, applied together once a frame: one store notification and one render per frame. */
const inbound = frameQueue<string>(
  (lines) =>
    batcher.batch(() =>
      foldingBatch(() => {
        for (const line of lines) {
          try {
            connection?.receive(line);
          } catch (error) {
            // One bad line must not drop the rest of the frame's lines.
            console.error("engine line failed", error);
          }
        }
      }),
    ),
  16,
  Number.POSITIVE_INFINITY,
  replayPace(get),
);
/** Lines of server stderr kept for Settings › Diagnostics. */
export const SERVER_LOG_LINES = 1000;
/** Server stderr, kept for Settings › Diagnostics; appended once a frame, not per line. */
const logs = frameQueue<string>(
  (lines) =>
    set((s) => ({ engineLog: [...s.engineLog, ...lines.map(capServerLogLine)].slice(-SERVER_LOG_LINES) })),
  16,
  SERVER_LOG_LINES,
);
/** A line of the app's own for Settings › Diagnostics, kept with the server's (the Stop trace). */
export function noteDiagnostic(line: string): void {
  logs.push(line);
}
setStopSink(noteDiagnostic);

// ---------------------------------------------------------------- engine toast

/**
 * The engine's state as one toast (docs/design.md, Loading): nothing while it
 * starts fast, "Starting engine…" with progress once it takes over 2 s, an
 * error with Restart when it stops or crashes, and a short note when it comes
 * back on its own after a crash.
 */
const ENGINE_TOAST = "engine";
const ENGINE_SLOW_MS = 2000;
let slowTimer: ReturnType<typeof setTimeout> | undefined;
let engineWatch: (() => void) | undefined;

/** The store fields an engine event changes, for a `set` that changes more beside it. */
function engineAfter(s: AppState, event: EngineEvent): Pick<AppState, "engine"> {
  return { engine: transitionEngine(s.engine, event) };
}

function engineEvent(event: EngineEvent) {
  set((s) => engineAfter(s, event));
}

/** The engine toast follows the engine's phase; `prev` is absent for the first read. */
function onEngineChange(engine: EngineState, prev?: EngineState) {
  // Settings' answers name this engine's accounts and plans: none of them may
  // show for the next one (a restart can reach a different config).
  if (engine.phase !== "ready") clearPageCache();
  clearTimeout(slowTimer);
  if (engine.phase === "ready") {
    if (engine.restarted && prev) toast("The server restarted", "success", { id: ENGINE_TOAST });
    else dismissToast(ENGINE_TOAST);
    return;
  }
  if (engine.phase === "closed") {
    toast(engine.detail || "The server stopped.", "error", {
      id: ENGINE_TOAST,
      action: { label: "Restart", run: () => void restartEngine() },
    });
    return;
  }
  // Starting: an error toast from before goes at once; a slow start gets its own.
  if (get().toasts.some((t) => t.id === ENGINE_TOAST && t.tone === "error")) dismissToast(ENGINE_TOAST);
  slowTimer = setTimeout(() => {
    const now = get().engine;
    if (now.phase !== "connecting") return;
    toast(startingText(now), "info", { id: ENGINE_TOAST, persist: true, progress: now.progress });
  }, ENGINE_SLOW_MS);
}

function watchEngine() {
  if (engineWatch) return;
  engineWatch = useApp.subscribe((s, prev) => {
    if (s.engine.phase !== prev.engine.phase) onEngineChange(s.engine, prev.engine);
    // A start that is already slow shows how far it has got.
    else if (s.engine.phase === "connecting" && prev.engine.phase === "connecting")
      if (s.engine.progress !== prev.engine.progress)
        updateToast(ENGINE_TOAST, { progress: s.engine.progress });
  });
  onEngineChange(get().engine);
}

/** Start the transport once; every engine (re)start then gets a fresh ACP connection. */
export async function connect(next: Transport): Promise<void> {
  transport = next;
  setShellTransport(next);
  startAgentPolling();
  startPlanPolling();
  startRunStatePoll();
  set((s) => ({ ...engineAfter(s, { type: "start" }), transport: next.name }));
  watchEngine();
  try {
    await next.start((event) => {
      if (transport !== next) return;
      if (event.type === "line") inbound.push(event.line);
      else if (event.type === "lines") for (const line of event.lines) inbound.push(line);
      else if (event.type === "log") logs.push(event.line);
      else if (event.type === "closed") {
        // Every line the engine printed reaches the connection before it closes.
        inbound.flush();
        connection?.close(event.reason);
      }
      // The shell (re)started the engine, after a crash too: initialize a fresh connection.
      else if (event.type === "open") void handshake();
    });
    // The paired computers' supervisors are the shell's too: follow the connections they open.
    void startMachineRouting();
  } catch (error) {
    engineEvent({ type: "closed", detail: errorText(error) });
  }
}

async function handshake(): Promise<void> {
  connection?.close("The server restarted.");
  const conn = new AcpConnection((line) => transport?.send(line));
  connection = conn;
  conn.onInbound((message) => {
    if (connection === conn) void handleInbound(message);
  });
  engineEvent({ type: "handshake" });
  forgetAskedModels();
  const savedQueues = Promise.all([loadQueueBook(), loadQueuedEdits()]);
  try {
    const result = await conn.request(
      Method.initialize,
      initializeParams(APP_VERSION, {
        smartUi: get().smartUi,
        orchestration: get().orchestration ? CAPABILITY_VERSION : undefined,
        // rustcode-viz levels 1 and 2 are drawn natively (ui/Viz.tsx).
        visualizations: 2,
        // Discord Rich Presence (docs/discord-rich-presence.md); whether it publishes is the config.
        presence: 1,
        // A thread a paired device starts appears in this app's sidebar
        // (`_rustcode/threads/created`, docs/remote.md).
        threads: 1,
      }),
      20_000,
    );
    const agent = parseAgentInfo(result);
    configureQueuedPromptReceipts(conn, result);
    await savedQueues;
    if (connection !== conn) return;
    // This machine's server settings, put back into the app (state/settingsScope.ts).
    void import("./settingsScope").then((scope) => scope.hydrateLocalServerSettings());
    // Read before the reset below marks every thread idle.
    const interrupted = interruptedThreads(agent.serverInstance);
    set((s) => ({
      agent,
      ...engineAfter(s, { type: "ready" }),
      smartUiPending: false,
      orchestrationPending: false,
    }));
    // Threads that were open lost their engine-side state with the old process.
    forgetRunDrift();
    set((s) => ({
      engineRunning: {},
      threads: Object.fromEntries(
        Object.entries(s.threads).map(([id, t]) => [
          id,
          { ...endTurn(t), load: { phase: "idle" as const }, permissions: [] },
        ]),
      ),
    }));
    await Promise.all([
      refreshSessions(),
      refreshHarnesses(),
      probeFeatures(conn),
      refreshThemes(conn),
      refreshCommands(conn),
      refreshGrants(conn),
    ]);
    syncAccess();
    // The composer's meter is ready before the first thread opens.
    void refreshPlanCache();
    if (connection === conn) await syncPinsAndSettled(conn);
    // Queued messages and wakes come back from app storage, and the threads that kept one open, so a
    // row's own turn marks what it reports before any wake is worked out below.
    restoreQueuedThreads();
    void subscribePullWatches(conn).catch(() => {});
    void subscribeWorkflows(conn).catch(() => {});
    const selected = get().selectedId;
    if (selected) void openThread(selected);
    runPrimaryStartup(conn, interrupted);
  } catch (error) {
    engineEvent({ type: "closed", detail: errorText(error) });
  }
}

let queuedEditsLoaded: Promise<void> | undefined;

function loadQueuedEdits(): Promise<void> {
  queuedEditsLoaded ??= loadQueuedEditDrafts().then((queuedEdits) => {
    if (queuedEdits) set({ queuedEdits });
  });
  return queuedEditsLoaded;
}

function runPrimaryStartup(conn: AcpConnection, interrupted: ReturnType<typeof interruptedThreads>): void {
  const alreadySecondary = isWindowRoleKnown() && !isPrimaryWindow();
  const roleEpoch = primaryRoleChanges();
  whenPrimaryWindow(() => {
    if (connection !== conn) return;
    restoreScheduled();
    void continueDueScheduled();
    void syncLinkBook().then(() => wakeTick());
    if (!alreadySecondary && primaryRoleChanges() - roleEpoch <= 1) {
      void resumeInterrupted(interrupted);
    }
    syncWaitTimers();
    void continueDueThreads();
    void continueInternetThreads();
  });
}

/** Which v2 methods the engine has: -32601 hides a feature, any other answer (even invalid params) shows it. */
async function probeFeatures(conn: AcpConnection): Promise<void> {
  const probe = async (method: string) => {
    try {
      await conn.request(method, {}, 10_000);
      return true;
    } catch (error) {
      return !(error instanceof RpcError && error.isMethodNotFound);
    }
  };
  const [worktrees, checkpoints, status, pins] = await Promise.all([
    probe(V2Method.worktreeList),
    probe(V2Method.checkpointList),
    probe(V2Method.sessionStatus),
    probe(V2Method.sessionPin),
  ]);
  if (connection === conn)
    set((s) => ({ features: { ...s.features, worktrees, checkpoints, status, pins } }));
}

// ---------------------------------------------------------------- commands

/**
 * The engine's command catalog (`_rustcode/commands`): commands otherwise only arrive with a
 * session, so a new thread's drawer would be empty until one had been opened. An engine without
 * the method is an older one; the per-harness lists still fill the drawer once they are known.
 */
async function refreshCommands(conn: AcpConnection): Promise<void> {
  try {
    const answer = obj(await conn.request(Method.commands, {}, 10_000));
    const update = parseSessionUpdate({ update: answer ?? {} });
    if (connection !== conn || update.kind !== "commands") return;
    set({ baseCommands: update.commands });
  } catch {
    // No catalog: a new thread shows what its harness last advertised, if anything.
  }
}

/** Why a v2 feature is hidden, for its tooltip; null when the engine has it. */
export function featureMissing(feature: keyof AppState["features"]): string | null {
  const known = get().features[feature];
  if (known) return null;
  if (known === undefined) return "Checking what the server supports…";
  const what = {
    worktrees: "worktrees",
    checkpoints: "checkpoints",
    status: "thread status",
    themes: "themes",
    pins: "pins",
  }[feature];
  return `This server has no ${what} yet (update RustCode).`;
}

export async function restartEngine(): Promise<void> {
  if (!transport) return;
  engineEvent({ type: "restart" });
  await transport.restart().catch((error) => engineEvent({ type: "closed", detail: errorText(error) }));
}

// ---------------------------------------------------------------- turns

export function setDraft(key: string, text: string) {
  const next = withDraft(get().drafts, key, text);
  if (next !== get().drafts) set({ drafts: next });
  if (text.trim()) noteTyping(key);
  saveDrafts();
}

/**
 * Drafts are written to app storage a moment after typing stops, so a long paste or a fast
 * typist does not write the whole book on every keystroke. Sending clears the draft (the
 * composer sets it empty), which takes its entry out of the book. Storage gets `persistable`:
 * nothing over 100 KB, and the 200 newest drafts.
 */
const DRAFTS_SAVE_MS = 400;
let draftsSave: ReturnType<typeof setTimeout> | undefined;

function writeDrafts() {
  store(DRAFTS_KEY, JSON.stringify(persistable(get().drafts)));
  writeStorage(DRAFT_EXTRAS_KEY, persistableExtras(get().extras));
  keepQueuedEditDrafts(get().queuedEdits);
}

export function saveDrafts() {
  if (draftsSave) clearTimeout(draftsSave);
  draftsSave = setTimeout(() => {
    draftsSave = undefined;
    writeDrafts();
  }, DRAFTS_SAVE_MS);
}

/** The book as it is now, written at once: for a page that is going away. */
export function flushDrafts() {
  if (!draftsSave) return;
  clearTimeout(draftsSave);
  draftsSave = undefined;
  writeDrafts();
}

export function setExtras(key: string, fn: (extras: ComposeExtras) => ComposeExtras) {
  set((s) => ({ extras: { ...s.extras, [key]: fn(s.extras[key] ?? emptyExtras) } }));
  if (hasExtras(get().extras[key])) noteTyping(key);
  saveDrafts();
}

// ---------------------------------------------------------------- permission loading

function loadProjectPermissionModes(): Record<string, PermissionMode> {
  const raw = storedJson<Record<string, unknown>>(STORAGE.projectPermissionModes, {});
  const modes: Record<string, PermissionMode> = {};
  for (const [path, mode] of Object.entries(raw ?? {})) {
    if (mode === "ask" || mode === "edits" || mode === "full") modes[projectKey(path)] = mode;
  }
  return modes;
}

/**
 * Each thread's own access. Builds before this pinned every listed thread to the default whenever
 * it changed (and at every start), so a thread stayed at Ask after the user chose Full access. Once,
 * the pins equal to the default are dropped, so those threads follow it again; one that differs may
 * be the user's own choice and stays, listed in Settings › Permissions to reset.
 */
function loadPermissionPins(): Record<string, PermissionMode> {
  const pins = storedJson<Record<string, PermissionMode>>(STORAGE.permissionModes, {});
  if (stored(STORAGE.permissionPinsThinned) === "1") return pins;
  const fallback = parsePermissionMode(stored(STORAGE.permissionMode));
  const kept = Object.fromEntries(Object.entries(pins ?? {}).filter(([, mode]) => mode !== fallback));
  store(STORAGE.permissionModes, JSON.stringify(kept));
  store(STORAGE.permissionPinsThinned, "1");
  return kept;
}

/** Test hook: reset to a clean slate. */
export function resetForTests() {
  // The wake tests follow what happens when a delegate settles, not the 60 s batch window; the
  // window's own rules are tested on the pure functions (state/orchestration.test.ts).
  useApp.setState({ wakeBatchSeconds: 0 });
  resetWholeLists();
  // A machine's channel and its threads are process-global too: one test file's MockMachine must
  // not answer the next one's `openThread` (machinesThreads.test.ts › findings 1).
  resetMachinesForTests();
  resetFocusList();
  resetRemoteStatusReads();
  clearTimeout(slowTimer);
  resetContinueWaits();
  resetScheduledSends();
  clearPageCache();
  stopPlanPolling();
  resetWaits();
  resetLinkBook();
  resetThreadListGuards();
  resetThreadStatusForTests();
  flushingOutbox.clear();
  useOutbox.setState({ byHost: {} });
  forgetAutoCompact();
  // A lost turn's timers outlive a test file, and its links belong to that file's book.
  resetLostTurns();
  resetRunStatePoll();
  forcingStops.clear();
  resetStops();
  engineWatch?.();
  engineWatch = undefined;
  forgetAskedModels();
  connection = null;
  transport = null;
  setShellTransport(null);
  loading.clear();
  opening.clear();
  autoRepaired.clear();
  set({
    engine: initialEngine,
    remote: null,
    pairing: { phase: "idle" },
    remoteByThread: {},
    remoteError: null,
    engineLog: [],
    sessions: [],
    sessionsCapped: false,
    threads: {},
    engineRunning: {},
    selectedId: null,
    projectCwd: "",
    defaultCwd: "",
    newThread: null,
    newThreadAccount: null,
    newThreadDrafts: {},
    newThreadAccounts: {},
    newThreadHost: LOCAL_HOST,
    remoteHarnesses: {},
    harnesses: null,
    baseCommands: [],
    harnessCommands: {},
    sessionCommands: {},
    drafts: {},
    extras: {},
    queuedEdits: {},
    scheduled: {},
    settings: null,
    switcherOpen: false,
    onboardingOpen: false,
    toasts: [],
    toastsPaused: false,
    connectCode: null,
    limitWaits: {},
    internetWaits: {},
    continueAfterLimit: true,
    agent: undefined,
    pinned: [],
    sidebarOrder: {},
    archived: {},
    editing: {},
    confirm: null,
    panel: null,
    detailsDocked: false,
    infoFits: true,
    infoOverlay: false,
    panelByThread: {},
    agents: {},
    planUsage: {},
    planCache: {},
    signedOutLogins: {},
    orchestration: false,
    orchestrationPending: false,
    trustDelegateAccounts: false,
    readAcrossProjects: false,
    links: { links: [], grants: {}, counters: {}, fanOuts: [] },
    grant: null,
    features: {},
    themes: null,
    themeActive: "rustcode",
    statusMarks: {},
    autoCompact: DEFAULT_AUTO_COMPACT,
    autoCompactOff: {},
    snoozed: {},
    woke: {},
    snoozeAsk: null,
    defaultPermissionMode: "ask",
    projectPermissionModes: {},
    permissionModes: {},
    handedAccess: {},
    newThreadPermissionMode: null,
    view: { kind: "chat" },
    checkpoints: {},
    attempts: {},
    newWorktree: { on: false, branch: "", edited: false },
    pendingSetup: null,
    backgroundSetups: {},
  });
}

/** A command the engine marks as a report (`/status`, `/context`…), sent alone. */
export function isReportCommand(id: string, text: string, extras: ComposeExtras): boolean {
  const name = extras.command?.name ?? text.trim().split(/\s/)[0];
  return (
    !extras.links.length &&
    !extras.attachments.length &&
    commandsFor(get(), id).some((c) => c.name === name && c.report)
  );
}

export function closeReport() {
  set({ report: null });
}

// ---------------------------------------------------------------- app wiring

// The running threads this window follows are written as they change (`state/continueThreads.ts`).
watchRunningThreads();

// What follows the app rather than a moment in it: the Dock badge, and a click on a notification
// opening its thread (state/notify.ts).
startNotifications({ get: () => useApp.getState(), subscribe: useApp.subscribe, open: selectThread });

/** A thread's name as a screen reader and the window's title say it (`state/announceThreads.ts`). */
export function spokenTitleOf(s: AppState, id: string): string {
  return spokenTitle(sessionById(s, id)?.title, s.threads[id]?.title);
}

// What a screen reader hears without reading the transcript (issue 3609): the window's title names
// the open thread and its status, and a thread's major moments are announced once each. The open
// thread says them all; one in the background only what needs the user, and not while it sleeps.
let moments = new Map<string, ThreadMoment>();
let windowTitleShown = "";
function announceThreads(s: AppState, prev?: AppState) {
  const selected = s.selectedId;
  // Review and Settled are the list's own words; the rest the thread's moment says more precisely.
  const listed = selected ? statusOf(s, selected) : "idle";
  const title = selected
    ? windowTitle(
        spokenTitleOf(s, selected),
        windowStatus(
          momentOf(s.threads[selected], s.failed[selected]),
          listed === "review" || listed === "done" ? STATUS_LABEL[listed] : undefined,
        ),
      )
    : windowTitle(undefined);
  if (title !== windowTitleShown) {
    windowTitleShown = title;
    applyWindowTitle(title);
  }
  if (prev && s.threads === prev.threads && s.failed === prev.failed) return;
  const next = new Map<string, ThreadMoment>();
  const quiet = warmingUp();
  for (const id of new Set([...Object.keys(s.threads), ...Object.keys(s.failed)])) {
    const moment = momentOf(s.threads[id], s.failed[id]);
    next.set(id, moment);
    if (quiet) continue;
    const active = id === selected;
    if (!active && id in s.snoozed) continue;
    const said = threadAnnouncement(spokenTitleOf(s, id), moments.get(id), moment, active);
    if (said) announce(said.text, { assertive: said.assertive });
  }
  moments = next;
}
mountAnnouncer();
announceThreads(useApp.getState());
useApp.subscribe(announceThreads);

export {
  cancel,
  forcingStops,
  limitMoveFor,
  runPrompt,
  setConfigOption,
  stopNow,
  type TurnOutcome,
} from "./promptRun";
export {
  connectionFor,
  connectionForThread,
  harnessesOn,
  machineOfThread,
  resetMachinesForTests,
  startMachineRouting,
  threadIsRemote,
  threadOffline,
  useMachineOfThread,
  useThreadOffline,
  watchMachineConnection,
} from "./threadMachines";
