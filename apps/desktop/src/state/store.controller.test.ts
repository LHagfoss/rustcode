import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { AcpConnection, JsonObject } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import { Method, QUESTION_META_VERSION } from "../acp/types";
import { V2Method } from "../acp/v2";
import { type ComposeExtras, emptyExtras } from "./compose";
import { reviewRequest } from "./decisionNavigation";
import { sessionsListed } from "./engine";
import type { AgentUsage } from "./harnessUsage";
import { answerOrchestration, resolveGrant } from "./host";
import {
  DEFAULT_DELEGATES_PER_THREAD,
  DEFAULT_DELEGATES_TOTAL,
  emptyBook,
  isActive,
  type Link,
} from "./orchestration";
import { pendingRequestsOn } from "./pending";
import { QUEUE_REASON } from "./queue";
import { parseQueuedEdits, QUEUED_EDITS_KEY } from "./queuedEditDrafts";
import {
  answerConnectRequest,
  dismissRemoteChallenge,
  pairRemoteDevice,
  refreshRemote,
} from "./remoteAccess";
import {
  addHarnessAccount,
  agentHistory,
  answerPermission,
  answerQuestionOptions,
  backgroundPlansAsk,
  type CachedPlan,
  cancel,
  cancelEdit,
  cancelQueuedEdit,
  closeConfirm,
  closeReport,
  commandsFor,
  commitPlansAnswer,
  completeOnboarding,
  connect,
  createSession,
  DEFAULT_PANEL,
  editMessage,
  enterPanelSheet,
  fetchHarnessModels,
  flushDrafts,
  handleInbound,
  infoCollapsed,
  leaveSettledThreads,
  loadTotalLimit,
  MAX_PANELS,
  moveThread,
  openMachineSettings,
  ownPlanUsageDue,
  PLAN_CACHE_POLL_MS,
  parsePanels,
  peekThread,
  pickNewThreadAccountOn,
  pollPlans,
  prunePanels,
  RESOLVED_APPROVAL_MS,
  RESOLVED_EXIT_MS,
  refreshAgents,
  refreshReadPlanLogins,
  refreshSessions,
  refreshSessionsOnFocus,
  removeQueued,
  renameThread,
  request,
  resetForTests,
  resumeQueue,
  returnToAttempt,
  revokeGrant,
  rewindCheckpoint,
  SETTINGS_DEFAULTS,
  saveQueuedEdit,
  selectThread,
  sendDecisionFor,
  sendQueuedNow,
  setActiveTheme,
  setArchived,
  setDefaultCwd,
  setDefaultHarness,
  setDraft,
  setHarnessEnabled,
  setNewThreadChoice,
  setOrchestration,
  setPanel,
  setPermissionMode,
  setProjectCwd,
  setQueuedEditExtras,
  setQueuedEditText,
  setReduceTransparency,
  setSnoozed,
  setThreadLimit,
  setThreadStatus,
  setTotalLimit,
  settleThread,
  settleThreads,
  setView,
  shownPlan,
  showPanel,
  snoozeThread,
  startNewThread,
  startQueuedEdit,
  statusOf,
  steeringOf,
  steerOrSubmit,
  submit,
  submitEdit,
  switchNewThreadHarness,
  threadCreated,
  threadDeleted,
  togglePin,
  toggleRightPanel,
  trashThread,
  unsettleThreads,
  updateQueued,
  updateThread,
  useApp,
} from "./store";
import { DelayedRemoteStatusTransport, selected, setStaleSteer, testStorage, until } from "./store.testkit";
import { emptyThread, isLoaded, isRunning, turnCompletion } from "./thread";
import type { Toast } from "./toasts";

beforeEach(() => resetForTests());

describe("engine controller with the mock engine", () => {
  test("an old status read cannot restore a connection prompt after Accept", async () => {
    const transport = new DelayedRemoteStatusTransport();
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready");
    try {
      const initial = await refreshRemote();
      const id = initial?.connectRequests[0]?.id;
      if (!id) throw new Error("the mock must seed a connection request");

      transport.holdNextStatus = true;
      const staleRead = refreshRemote();
      await until(() => transport.heldResponse !== null);
      expect(await answerConnectRequest(id, true)).toBe(true);
      expect(useApp.getState().remote?.connectRequests[0]?.state).toBe("approved");

      transport.releaseStatus();
      await staleRead;
      expect(useApp.getState().remote?.connectRequests[0]?.state).toBe("approved");
    } finally {
      await transport.stop();
    }
  });

  test("a status read started before dismiss cannot restore a pairing code", async () => {
    const transport = new DelayedRemoteStatusTransport();
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready");
    try {
      await refreshRemote();
      await pairRemoteDevice();
      expect(useApp.getState().pairing.phase).toBe("showing");
      transport.holdNextStatus = true;
      const staleRead = refreshRemote();
      await until(() => transport.heldResponse !== null);
      dismissRemoteChallenge();
      transport.releaseStatus();
      await staleRead;
      expect(useApp.getState().pairing.phase).toBe("idle");
    } finally {
      await transport.stop();
    }
  });

  test("accepting a phone's request takes down the QR code it replaced", async () => {
    const transport = new MockTransport({ delayMs: 0, remote: "connect" });
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready");
    try {
      const initial = await refreshRemote();
      const id = initial?.connectRequests[0]?.id;
      if (!id) throw new Error("the mock must seed a connection request");
      await pairRemoteDevice();
      expect(useApp.getState().pairing.phase).toBe("showing");

      expect(await answerConnectRequest(id, true)).toBe(true);
      expect(useApp.getState().pairing.phase).not.toBe("showing");
      expect(useApp.getState().connectCode?.requestId).toBe(id);
    } finally {
      await transport.stop();
    }
  });

  test("the migrated delegate total is written once, so a later per-thread change does not move it", () => {
    // An earlier build kept only the per-thread limit; its old twice-it tree ceiling becomes the
    // total. The migration is one-shot: the total is stored, not recomputed on every launch.
    const storage = testStorage({ "rustcode.threadLimit": "16" });
    try {
      expect(loadTotalLimit()).toBe(32);
      expect(storage.data.get("rustcode.totalLimit")).toBe("32");
      storage.data.set("rustcode.threadLimit", "32");
      expect(loadTotalLimit()).toBe(32);
      // Once a total is stored it wins, kept to its own 2..64 range.
      storage.data.set("rustcode.totalLimit", "12");
      expect(loadTotalLimit()).toBe(12);
      storage.data.set("rustcode.totalLimit", "999");
      expect(loadTotalLimit()).toBe(64);
    } finally {
      storage.done();
    }
    // A fresh install starts at the default and keeps it.
    const fresh = testStorage();
    try {
      expect(loadTotalLimit()).toBe(DEFAULT_DELEGATES_TOTAL);
      expect(fresh.data.get("rustcode.totalLimit")).toBe(String(DEFAULT_DELEGATES_TOTAL));
    } finally {
      fresh.done();
    }
  });

  test("a crash shows the error, and the shell's restart takes it away (issue 3911)", async () => {
    let crash: Toast | undefined;
    const stop = useApp.subscribe((s) => {
      crash ??= s.toasts.find((t) => t.id === "engine");
    });
    await connect(new MockTransport({ delayMs: 0, crashAfterMs: 30 }));
    await until(() => sessionsListed(useApp.getState().engine));
    expect(useApp.getState().engine).toEqual({ phase: "ready", sessions: "listed", restarted: false });
    // The mock crashes once and its shell starts it again: closed, then ready as a restart.
    await until(() => {
      const engine = useApp.getState().engine;
      return engine.phase === "ready" && engine.restarted;
    });
    stop();
    expect(crash).toMatchObject({ tone: "error", action: { label: "Restart" } });
    expect(useApp.getState().toasts.filter((t) => t.id === "engine" && !t.leaving)).toEqual([]);
  });

  test("Restart reads as a restart and ends without a toast (issue 3911)", async () => {
    const { restartEngine } = await import("./store");
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => sessionsListed(useApp.getState().engine));
    const restarting = restartEngine();
    expect(useApp.getState().engine).toMatchObject({ phase: "connecting", restart: true });
    await restarting;
    await until(() => sessionsListed(useApp.getState().engine));
    expect(useApp.getState().engine).toEqual({ phase: "ready", sessions: "listed", restarted: true });
    expect(useApp.getState().toasts.filter((t) => t.id === "engine" && !t.leaving)).toEqual([]);
  });

  test("connects, lists threads and replays one", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const s = useApp.getState();
    expect(s.sessions[0]?.title).toBe("Fix the composer focus ring");
    expect(s.projectCwd).toBe("/Users/you/code/rustcode");
    expect(s.harnesses?.onboarded).toBe(true);
    selectThread(s.sessions[0]!.id);
    await until(() => isLoaded(selected()) === true);
    const kinds = selected()!.items.map((i) => i.kind);
    expect(kinds).toEqual([
      "user",
      "thought",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "assistant",
      "turnEnd",
    ]);
    expect(selected()!.configOptions.map((o) => o.id)).toEqual(["model"]);
  });

  test("commands the app answers itself never reach the engine", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const first = useApp.getState().sessions[0]!;
    selectThread(first.id);
    await until(() => isLoaded(selected()) === true);
    await until(() => !!useApp.getState().sessionCommands[first.id]);
    const items = selected()!.items.length;

    expect(await submit("/model")).toBe(true);
    expect(useApp.getState().modelPickerAsk).toEqual({ toggle: false });
    expect(await submit("/resume")).toBe(true);
    expect(useApp.getState().switcherOpen).toBe(true);

    let copied = "";
    const nav = globalThis.navigator as unknown as { clipboard?: unknown };
    const saved = nav.clipboard;
    nav.clipboard = {
      writeText: async (text: string) => {
        copied = text;
      },
    };
    expect(await submit("/copy")).toBe(true);
    await until(() => copied.length > 0);
    nav.clipboard = saved;
    const last = [...selected()!.items].reverse().find((i) => i.kind === "assistant");
    expect(copied).toBe(last?.kind === "assistant" ? last.text : "");
    expect(selected()!.items.length).toBe(items);

    expect(await submit("/clear")).toBe(true);
    const s = useApp.getState();
    expect(s.selectedId).toBeNull();
    expect(s.newThread?.harness).toBe(first.harness ?? "rustcode");
    expect(s.threads[first.id]!.items.length).toBe(items);
  });

  test("a new thread's drawer has commands before it starts, and follows its harness", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    // The catalog is asked for on connect, so a thread with no session has a menu.
    await until(() => commandsFor(useApp.getState(), null).some((c) => c.name === "/status"));
    startNewThread();
    expect(useApp.getState().selectedId).toBeNull();
    expect(commandsFor(useApp.getState(), null).map((c) => c.name)).toContain("/clear");

    // Opening a thread remembers what its harness offered, and its session list is the thread's.
    const first = useApp.getState().sessions[0]!;
    selectThread(first.id);
    await until(() => !!useApp.getState().sessionCommands[first.id]);
    expect(useApp.getState().harnessCommands[first.harness ?? "rustcode"]?.length).toBeGreaterThan(0);

    // Back to a new thread, then to a harness that has not listed anything: only the app's own
    // commands, never the list the last thread's harness left behind.
    startNewThread();
    switchNewThreadHarness("opencode");
    const menu = commandsFor(useApp.getState(), null).map((c) => c.name);
    expect(menu).not.toContain("/status");
    expect(menu).toContain("/clear");
    expect(menu).toContain("/model");
    // The open thread still reads its own session, whatever the new-thread picker shows.
    expect(commandsFor(useApp.getState(), first.id).map((c) => c.name)).toContain("/status");
  });

  test("Codex offers compact before and after its session advertises commands", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    switchNewThreadHarness("codex");
    const compact = commandsFor(useApp.getState()).find((c) => c.name === "/compact");
    expect(compact).toMatchObject({ action: "execute", takesArguments: false });

    threadCreated({ sessionId: "codex-test", cwd: "/tmp/project", harness: "codex" });
    const state = useApp.getState();
    const session = { ...state, sessionCommands: { "codex-test": [] } };
    expect(commandsFor(session, "codex-test")).toContainEqual(compact!);
    const advertised = { ...compact!, description: "Compact with Codex" };
    const updated = { ...state, sessionCommands: { "codex-test": [advertised] } };
    expect(commandsFor(updated, "codex-test").filter((c) => c.name === "/compact")).toEqual([advertised]);
  });

  test("a chip of another harness moves the new thread there, on that account", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    switchNewThreadHarness("codex");
    expect(useApp.getState().newThread?.harness).toBe("codex");
    // The mock's Claude Code lists the `paral-2` login; pressing its chip is
    // the same move the picker makes for a new thread.
    pickNewThreadAccountOn("claude-code", "paral-2");
    const s = useApp.getState();
    expect(s.newThread?.harness).toBe("claude-code");
    expect(s.newThreadAccount).toBe("paral-2");
  });

  test("a full-access request for an unloaded thread is answered, not shown in the parent", async () => {
    const transport = new MockTransport({ delayMs: 0 });
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready");
    useApp.setState((s) => ({
      links: {
        ...s.links,
        links: [
          {
            id: "mock-thread-1/full",
            orchestrator: "mock-thread-1",
            target: "mock-thread-3",
            orchestratorTitle: "Parent",
            targetTitle: "Child",
            message: "do it",
            state: "working",
            createdAt: 1,
          },
        ],
      },
    }));
    setPermissionMode("mock-thread-3", "full");
    expect(useApp.getState().threads["mock-thread-3"]).toBeUndefined();
    const engine = (
      transport as unknown as {
        engine: { ask(method: string, params: JsonObject): Promise<JsonObject> };
      }
    ).engine;
    const answer = await engine.ask("session/request_permission", {
      sessionId: "mock-thread-3",
      toolCall: {
        toolCallId: "call-full",
        title: "bash",
        kind: "execute",
        rawInput: { command: "bun test" },
      },
      options: [
        { optionId: "reject", name: "Reject", kind: "reject_once" },
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
      ],
    });
    // Full access answered it; loading the thread first did not turn it into a card.
    expect(answer).toMatchObject({ outcome: { outcome: "selected", optionId: "allow" } });
    const s = useApp.getState();
    expect(isLoaded(s.threads["mock-thread-3"])).toBe(true);
    expect(s.threads["mock-thread-3"]?.permissions).toEqual([]);
    expect(
      pendingRequestsOn({
        id: "mock-thread-1",
        links: s.links.links,
        requests: (id) => s.threads[id]?.permissions,
        title: (id) => s.threads[id]?.title,
      }),
    ).toEqual([]);
  });

  test("a queued rename keeps the command visible", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    expect(await submit("/rename")).toBe(true);
    expect(useApp.getState().threads[id]!.queue.at(-1)?.text).toBe("/rename");
    await done;
  });

  test("a message with images queues whole while a turn runs, and stays editable", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    const image = (n: number) => ({
      id: `img${n}`,
      kind: "image" as const,
      name: `shot${n}.png`,
      mimeType: "image/png",
      data: "AAAA",
    });
    // ⌘⏎ with images on the built-in harness: the engine reads a steer as text, so the whole
    // prompt queues, in order.
    expect(await steerOrSubmit("look at this", { ...emptyExtras, attachments: [image(1), image(2)] })).toBe(
      true,
    );
    expect(await submit("", { ...emptyExtras, attachments: [image(3)] })).toBe(true);
    expect(await submit("then this")).toBe(true);
    let queue = useApp.getState().threads[id]!.queue;
    expect(queue.map((q) => [q.text, q.extras?.attachments.length ?? 0])).toEqual([
      ["look at this", 2],
      ["", 1],
      ["then this", 0],
    ]);
    // Send now refuses it by the same rule (the built-in harness takes pictures only with a turn),
    // and it stays queued with them, saying why.
    expect(await sendQueuedNow(id, queue[0]!.id)).toBe(false);
    expect(useApp.getState().threads[id]!.queue.length).toBe(3);
    expect(useApp.getState().toasts.at(-1)?.text).toBe(QUEUE_REASON.awaiting);
    // Its text can be edited or emptied; the images stay.
    updateQueued(id, queue[0]!.id, "look at these two");
    updateQueued(id, queue[1]!.id, "");
    queue = useApp.getState().threads[id]!.queue;
    expect(queue[0]).toMatchObject({
      text: "look at these two",
      extras: { attachments: [image(1), image(2)] },
    });
    expect(queue[1]).toMatchObject({ text: "", extras: { attachments: [image(3)] } });
    removeQueued(id, queue[1]!.id);
    expect(useApp.getState().threads[id]!.queue.map((q) => q.text)).toEqual([
      "look at these two",
      "then this",
    ]);
    await cancel();
    await done;
  });

  test("Send now steers pictures where the harness takes them, and a file waits", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    // Codex in the mock steers live and takes images, and is not the built-in harness.
    switchNewThreadHarness("codex");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    expect(selected()!.harness?.id).toBe("codex");
    expect(selected()!.harness?.capabilities.steer).toBe("live");
    const picture = {
      id: "img1",
      kind: "image" as const,
      name: "shot1.png",
      mimeType: "image/png",
      data: "AAAA",
    };
    const file = { id: "file1", kind: "file" as const, name: "notes.txt", path: "/tmp/notes.txt" };
    await submit("look at this", { ...emptyExtras, attachments: [picture] });
    await submit("read that", { ...emptyExtras, attachments: [file] });
    expect(selected()!.queue.map((q) => q.text)).toEqual(["look at this", "read that"]);

    // Send now takes the pictures into the running turn: the transcript shows the steered message
    // with them, and the row leaves the queue.
    expect(await sendQueuedNow(id, selected()!.queue[0]!.id)).toBe(true);
    expect(selected()!.queue.map((q) => q.text)).toEqual(["read that"]);
    const steered = selected()!.items.flatMap((i) =>
      i.kind === "user" && i.steered ? [[i.text, i.attachments?.length ?? 0] as const] : [],
    );
    expect(steered).toEqual([["look at this", 1]]);

    // A file is not steered, and stays queued with its reason.
    expect(await sendQueuedNow(id, selected()!.queue[0]!.id)).toBe(false);
    expect(selected()!.queue.map((q) => q.text)).toEqual(["read that"]);
    expect(useApp.getState().toasts.at(-1)?.text).toBe("Files go with the next turn");
    await cancel();
    await done;
  });

  test("⌘⏎ and the queued row's Send now agree, case by case", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    switchNewThreadHarness("codex");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    const picture = {
      id: "img9",
      kind: "image" as const,
      name: "shot9.png",
      mimeType: "image/png",
      data: "AAAA",
    };
    const file = { id: "file9", kind: "file" as const, name: "notes.txt", path: "/tmp/notes.txt" };
    const cases: { why: string; extras: ComposeExtras }[] = [
      { why: "plain text", extras: emptyExtras },
      { why: "a picture", extras: { links: [], attachments: [picture] } },
      { why: "a file", extras: { links: [], attachments: [file] } },
      {
        why: "a command",
        extras: {
          links: [],
          attachments: [],
          command: {
            name: "/review",
            description: "Review the diff",
            takesArguments: false,
            report: false,
            action: "execute",
          },
        },
      },
      { why: "a link chip", extras: { links: ["https://example.com"], attachments: [] } },
    ];
    const run = async (threadId: string, why: string, extras: ComposeExtras) => {
      const text = `steer ${why}`;
      // The one rule, read here exactly as ⌘⏎ and the row read it.
      const composer = sendDecisionFor(selected()!, extras).action === "steer";
      const steeredBefore = selected()!.items.filter((i) => i.kind === "user" && i.steered).length;
      expect(await steerOrSubmit(text, extras)).toBe(true);
      const steered = selected()!.items.filter((i) => i.kind === "user" && i.steered).length;
      const queued = selected()!.queue.find((q) => q.text === text);
      expect([why, steered - steeredBefore, !!queued]).toEqual([why, composer ? 1 : 0, !composer]);
      if (!queued) return;
      // The row on that same message says the same thing.
      const row = sendDecisionFor(selected()!, extras).action === "steer";
      expect([why, row]).toEqual([why, composer]);
      expect([why, await sendQueuedNow(threadId, queued.id)]).toEqual([why, row]);
      const still = selected()!.queue.some((q) => q.id === queued.id);
      expect([why, still]).toEqual([why, !row]);
      if (still) removeQueued(threadId, queued.id);
    };
    for (const { why, extras } of cases) await run(id, why, extras);
    // A thread started before its harness learned it can steer still reads "none" in its own
    // record, and the snapshot knows better: ⌘⏎ and the row both read the fresh one.
    setStaleSteer(id);
    expect(selected()!.harness?.capabilities.steering.live).toBe(false);
    expect(steeringOf(selected()!).live).toBe(true);
    for (const { why, extras } of cases) await run(id, `${why} (stale thread)`, extras);
    await cancel();
    await done;
  });

  test("⌘⏎ and Send now read the harness's freshest steering record", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    switchNewThreadHarness("codex");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    // The harness learned to steer after this thread started, so the thread's own record still
    // reads "none"; the snapshot does not, and both the composer and the row read the snapshot.
    setStaleSteer(id);
    expect(selected()!.harness?.capabilities.steering.live).toBe(false);
    expect(sendDecisionFor(selected()!, emptyExtras)).toEqual({ action: "steer" });
    expect(await steerOrSubmit("try it anyway")).toBe(true);
    expect(selected()!.queue).toEqual([]);
    expect(selected()!.items.flatMap((i) => (i.kind === "user" && i.steered ? [i.text] : []))).toEqual([
      "try it anyway",
    ]);
    // Send now agrees: a queued message the rule steers goes into the turn too.
    updateThread(id, (t) => ({ ...t, queue: [...t.queue, { id: "queued-stale", text: "still waiting" }] }));
    expect(await sendQueuedNow(id, "queued-stale")).toBe(true);
    expect(selected()!.queue).toEqual([]);
    await cancel();
    await done;
  });

  test("steering a queued message while the turn finishes does not send it a second time", async () => {
    let heldSteer: { id: number; resolve: (accepted: boolean) => void } | undefined;
    let promptCount = 0;
    let steerCount = 0;
    let deliver: ((event: { type: "line"; line: string }) => void) | undefined;
    class HeldSteerTransport extends MockTransport {
      override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
        deliver = (event) => onEvent(event);
        await super.start(onEvent);
      }
      override send(line: string): void {
        const frame = JSON.parse(line) as { id?: number; method?: string };
        if (frame.method === Method.sessionPrompt) promptCount += 1;
        if (frame.method === Method.steer && typeof frame.id === "number") {
          steerCount += 1;
          const id = frame.id;
          heldSteer = {
            id,
            resolve: (accepted) =>
              deliver?.({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", id, result: { accepted } }) }),
          };
          return;
        }
        super.send(line);
      }
    }
    await connect(new HeldSteerTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    switchNewThreadHarness("codex");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    await submit("stop your delegate");
    await submit("yolo after steer");
    expect(selected()!.queue.map((q) => q.text)).toEqual(["stop your delegate", "yolo after steer"]);
    const steering = steerOrSubmit("");
    await until(() => !!heldSteer);
    expect(await steerOrSubmit("")).toBe(false);
    expect(steerCount).toBe(1);
    const permission = selected()!.permissions[0]!;
    answerPermission(permission, permission.options[0]!);
    await done;
    await until(() => !isRunning(selected()!));
    expect(promptCount).toBe(1);
    heldSteer!.resolve(true);
    expect(await steering).toBe(true);
    await until(() => !isRunning(selected()!) && selected()!.queue.length === 0, 5000);
    expect(promptCount).toBe(2);
    const userTexts = selected()!
      .items.filter((i) => i.kind === "user")
      .map((i) => ({ text: i.text, steered: !!i.steered }));
    expect(userTexts).toEqual([
      { text: "change the greeting", steered: false },
      { text: "stop your delegate", steered: true },
      { text: "yolo after steer", steered: false },
    ]);
  });

  test("a refused in-flight queued steer still runs once after the turn finishes", async () => {
    let heldSteer: { resolve: (accepted: boolean) => void } | undefined;
    let promptCount = 0;
    let deliver: ((event: { type: "line"; line: string }) => void) | undefined;
    class HeldSteerTransport extends MockTransport {
      override async start(onEvent: Parameters<MockTransport["start"]>[0]): Promise<void> {
        deliver = (event) => onEvent(event);
        await super.start(onEvent);
      }
      override send(line: string): void {
        const frame = JSON.parse(line) as { id?: number; method?: string };
        if (frame.method === Method.sessionPrompt) promptCount += 1;
        if (frame.method === Method.steer && typeof frame.id === "number") {
          const id = frame.id;
          heldSteer = {
            resolve: (accepted) =>
              deliver?.({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", id, result: { accepted } }) }),
          };
          return;
        }
        super.send(line);
      }
    }
    await connect(new HeldSteerTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    switchNewThreadHarness("codex");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    await submit("yolo fallback");
    const steering = steerOrSubmit("");
    await until(() => !!heldSteer);
    const permission = selected()!.permissions[0]!;
    answerPermission(permission, permission.options[0]!);
    await done;
    await until(() => !isRunning(selected()!));
    expect(promptCount).toBe(1);
    heldSteer!.resolve(false);
    expect(await steering).toBe(true);
    await until(() => !isRunning(selected()!) && selected()!.queue.length === 0, 5000);
    expect(promptCount).toBe(2);
    const userTexts = selected()!
      .items.filter((i) => i.kind === "user")
      .map((i) => ({ text: i.text, steered: !!i.steered }));
    expect(userTexts).toEqual([
      { text: "change the greeting", steered: false },
      { text: "yolo fallback", steered: false },
    ]);
  });

  test("a stopped turn holds the queue, and Resume starts its first message", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    // Two messages wait behind the running turn, in order.
    // (The mock's turns ask for an approval unless the prompt says "yolo": these must run on.)
    await submit("yolo second");
    await submit("yolo third");
    expect(selected()!.queue.map((q) => q.text)).toEqual(["yolo second", "yolo third"]);
    expect(selected()!.queueHeld).toBeFalsy();
    // The user stops the turn: what waited stays where it is, and says why.
    await cancel();
    await done;
    await until(() => !isRunning(selected()!));
    expect(selected()!.queueHeld).toBe(true);
    expect(selected()!.queue.map((q) => q.text)).toEqual(["yolo second", "yolo third"]);
    const sent = () =>
      selected()!
        .items.filter((i) => i.kind === "user")
        .map((i) => (i as { text: string }).text);
    expect(sent()).not.toContain("yolo second");
    // Resume starts the first one where it waits; the rest follow it as each turn completes.
    expect(await resumeQueue(id)).toBe(true);
    expect(selected()!.queueHeld).toBeUndefined();
    await until(() => !isRunning(selected()!) && selected()!.queue.length === 0, 5000);
    expect(sent().slice(-2)).toEqual(["yolo second", "yolo third"]);
  });

  test("a harness that can neither steer nor queue stops the turn, and the message runs next", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    // A harness of that shape: it takes no message mid-turn and has no queue of its own, so the
    // rule's third answer is to stop the turn and send the message in its place.
    const only = {
      live: false,
      attachments: false,
      while_awaiting_user: true,
      interrupt_restart: true,
      queue: false,
    };
    updateThread(id, (t) => ({
      ...t,
      harness: t.harness
        ? {
            ...t.harness,
            capabilities: { ...t.harness.capabilities, steer: "none" as const, steering: only },
          }
        : t.harness,
    }));
    useApp.setState((s) => ({
      harnesses: s.harnesses && {
        ...s.harnesses,
        harnesses: s.harnesses.harnesses.map((h) =>
          h.id === (selected()!.harness?.id ?? "rustcode")
            ? { ...h, capabilities: { ...h.capabilities, steering: only } }
            : h,
        ),
      },
    }));
    expect(sendDecisionFor(selected()!, emptyExtras)).toEqual({ action: "interruptRestart" });
    expect(await steerOrSubmit("do this instead")).toBe(true);
    expect(selected()!.queue.map((q) => [q.text, !!q.restart])).toEqual([["do this instead", true]]);
    // A stopped turn holds the queue for Resume; this message started the stop, so it runs on.
    await done;
    await until(() =>
      selected()!.items.some((i) => i.kind === "user" && (i as { text: string }).text === "do this instead"),
    );
    expect(selected()!.queue.map((q) => q.text)).toEqual([]);
    await cancel();
  });

  test("a message sent while idle goes behind a held queue and resumes it", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    await submit("yolo held message");
    await cancel();
    await done;
    await until(() => !isRunning(selected()!) && selected()!.queue.length === 1);
    expect(selected()!.queueHeld).toBe(true);
    await submit("yolo a new message");
    // Nothing the user wrote is skipped: the held message starts, the new one waits behind it.
    expect(selected()!.queue.map((q) => q.text)).toEqual(["yolo a new message"]);
    await until(() => isRunning(selected()!));
    await until(() => selected()!.queue.length === 0 && !isRunning(selected()!), 5000);
    const sent = selected()!
      .items.filter((i) => i.kind === "user")
      .map((i) => (i as { text: string }).text);
    expect(sent.slice(-2)).toEqual(["yolo held message", "yolo a new message"]);
  });

  test("a queued message is edited in the composer and saved where it waits", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    await submit("second message");
    const item = selected()!.queue[0]!;
    setDraft(id, "my own draft");
    expect(startQueuedEdit(id, item.id)).toBe(true);
    editMessage(id, selected()!.items.find((i) => i.kind === "user")!.id);
    expect(useApp.getState().editing[id]).toBeUndefined();
    expect(useApp.getState().queuedEdits[id]?.text).toBe("second message");
    setQueuedEditText(id, item.id, "second message, edited");
    expect(saveQueuedEdit(id)).toBe(true);
    expect(selected()!.queue[0]!.text).toBe("second message, edited");
    expect(useApp.getState().drafts[id]).toBe("my own draft");
    expect(useApp.getState().queuedEdits[id]).toBeUndefined();
    expect(startQueuedEdit(id, item.id)).toBe(true);
    setQueuedEditText(id, item.id, "thrown away");
    expect(cancelQueuedEdit(id)).toBe(true);
    expect(selected()!.queue[0]!.text).toBe("second message, edited");
    expect(useApp.getState().drafts[id]).toBe("my own draft");
    await cancel();
    await done;
  });

  test("unfinished queued edits survive another thread's edit, reload, and the original leaving", () => {
    const storage = testStorage();
    const first = emptyThread("first", "/project");
    const second = emptyThread("second", "/project");
    first.load = { phase: "loaded" };
    second.load = { phase: "loaded" };
    first.queue = [
      { id: "original", text: "original" },
      { id: "next", text: "next" },
    ];
    second.queue = [{ id: "other", text: "other" }];
    useApp.setState({ threads: { first, second } });

    try {
      setDraft(first.id, "my own draft");
      expect(startQueuedEdit(first.id, "original")).toBe(true);
      setQueuedEditText(first.id, "original", "keep this edit");
      const extras: ComposeExtras = {
        ...emptyExtras,
        attachments: [{ id: "paste", kind: "text", text: "log", at: 4 }],
      };
      setQueuedEditExtras(first.id, "original", () => extras);
      expect(startQueuedEdit(first.id, "next")).toBe(false);
      expect(startQueuedEdit(second.id, "other")).toBe(true);
      setQueuedEditText(second.id, "other", "second thread edit");
      expect(saveQueuedEdit(second.id)).toBe(true);

      removeQueued(first.id, "original");
      flushDrafts();
      const edits = parseQueuedEdits(storage.data.get(QUEUED_EDITS_KEY) ?? null);
      expect(edits[first.id]).toEqual({ queuedId: "original", text: "keep this edit", extras });
      expect(edits[second.id]).toBeUndefined();
      useApp.setState({ queuedEdits: edits });

      updateThread(first.id, (thread) => ({ ...thread, load: { phase: "loading" } }));
      expect(saveQueuedEdit(first.id, true)).toBe(false);
      updateThread(first.id, (thread) => ({ ...thread, load: { phase: "loaded" } }));
      expect(saveQueuedEdit(first.id)).toBe(false);
      expect(useApp.getState().threads[first.id]?.queue.map((item) => item.text)).toEqual(["next"]);
      expect(saveQueuedEdit(first.id, true)).toBe(true);
      expect(useApp.getState().threads[first.id]?.queue).toEqual([
        { id: "next", text: "next" },
        { id: expect.any(String), text: "keep this edit", extras },
      ]);
      expect(useApp.getState().threads[first.id]?.queueHeld).toBe(true);
      expect(useApp.getState().drafts[first.id]).toBe("my own draft");
      expect(useApp.getState().queuedEdits[first.id]).toBeUndefined();
    } finally {
      flushDrafts();
      storage.done();
    }
  });

  test("a report command answers in the panel and leaves the transcript as it was", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    selectThread(useApp.getState().sessions[0]!.id);
    await until(() => isLoaded(selected()) === true);
    await until(() => !!useApp.getState().sessionCommands[useApp.getState().sessions[0]!.id]);
    const items = selected()!.items.length;
    await submit("/status");
    await until(
      () => !isRunning(selected()!) && (useApp.getState().report?.text.includes("Folder") ?? false),
    );
    expect(useApp.getState().report?.text.startsWith("**Status**")).toBe(true);
    expect(selected()!.items.length).toBe(items);
    closeReport();
    expect(useApp.getState().report).toBeNull();
  });

  test("two starts at a limit's edge take one slot, not two", async () => {
    setOrchestration(true);
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 2);
    const [caller, target] = useApp.getState().sessions.map((x) => x.id) as [string, string];
    selectThread(caller);
    await until(() => isLoaded(selected()) === true);
    // Full access answers the approval itself, so both calls reach the book without a user.
    setPermissionMode(caller, "full");
    setThreadLimit(2);
    setTotalLimit(16);
    try {
      const staged: Link = {
        id: `${caller}/staged`,
        orchestrator: caller,
        target,
        orchestratorTitle: "Parent",
        targetTitle: "Child",
        message: "already working",
        state: "working",
        createdAt: Date.now(),
      };
      useApp.setState({ links: { ...emptyBook(), links: [staged], counters: { [caller]: 1 } } });
      const start = (prompt: string) =>
        answerOrchestration({ sessionId: caller, tool: "start_session", args: { prompt, title: prompt } });
      // Both calls check the one free slot before either writes its link.
      const answers = await Promise.all([start("one"), start("two")]);
      const refused = answers.filter((answer) => answer.error);
      expect(refused).toHaveLength(1);
      expect((refused[0]!.error as { code?: string }).code).toBe("busy");
      const live = useApp
        .getState()
        .links.links.filter((link) => link.orchestrator === caller && isActive(link.state));
      expect(live).toHaveLength(2);
    } finally {
      setThreadLimit(DEFAULT_DELEGATES_PER_THREAD);
      setTotalLimit(DEFAULT_DELEGATES_TOTAL);
    }
  });

  test("a delegated thread must name a harness that can run and a model it lists", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const caller = useApp.getState().sessions[0]!.id;
    const start = (args: Record<string, string>) =>
      answerOrchestration({ sessionId: caller, tool: "start_session", args: { prompt: "do it", ...args } });
    const error = (r: Awaited<ReturnType<typeof start>>) =>
      (r.error as { message: string } | undefined)?.message ?? "";

    expect(error(await start({ harness: "nope" }))).toContain("the ones that can run now are rustcode");
    expect(error(await start({ harness: "claude-code" }))).toContain("Claude Code cannot run a thread");
    const wrong = error(await start({ harness: "rustcode", model: "gpt-6" }));
    expect(wrong).toContain("has no model “gpt-6”");
    expect(wrong).toContain("chatgpt/gpt-6-");
    // A named login it cannot have is refused rather than quietly ignored.
    expect(error(await start({ harness: "rustcode", account: "work" }))).toContain(
      "RustCode has no named accounts",
    );
  });

  test("list_harnesses names the accounts start_session can target, and which are signed out", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    const caller = useApp.getState().sessions[0]!.id;
    await addHarnessAccount("codex", "work", "Work");
    // The plan read found this login signed out, so naming it will be refused.
    useApp.setState({ signedOutLogins: { "codex#work": true } });
    const answer = await answerOrchestration({ sessionId: caller, tool: "list_harnesses", args: {} });
    const listed = answer.harnesses as {
      id: string;
      accounts?: { id: string; name: string; signed_out?: boolean }[];
    }[];
    expect(listed.find((h) => h.id === "claude-code")?.accounts?.map((a) => a.id)).toEqual(["paral-2"]);
    expect(listed.find((h) => h.id === "codex")?.accounts?.find((a) => a.id === "work")).toMatchObject({
      id: "work",
      name: "Work",
      signed_out: true,
    });
    // A harness with no named logins says nothing rather than an empty list.
    expect(listed.find((h) => h.id === "rustcode")?.accounts).toBeUndefined();
  });

  test("list_harnesses carries each login's usage windows from the plan cache", async () => {
    const storage = testStorage();
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
      const caller = useApp.getState().sessions[0]!.id;
      type Listed = {
        id: string;
        usage?: AgentUsage;
        accounts?: { id: string; usage?: AgentUsage }[];
      };
      const listed = async () =>
        (await answerOrchestration({ sessionId: caller, tool: "list_harnesses", args: {} }))
          .harnesses as Listed[];
      useApp.setState({ planCache: {} });
      let harnesses = await listed();
      expect(harnesses.find((h) => h.id === "claude-code")?.usage).toBeUndefined();
      expect(harnesses.find((h) => h.id === "rustcode")?.usage).toBeUndefined();

      const fetchedAt = Date.now();
      const resetsAt = fetchedAt + 4 * 3_600_000;
      const entry = (usedPercent: number, account: string | null): CachedPlan => ({
        source: "claude-code",
        harness: "claude-code",
        account,
        name: account ?? "Claude",
        plan: "max",
        windows: [{ label: "5-hour", usedPercent, minutes: 300, resetsAt }],
        fetchedAt,
      });
      useApp.setState({
        planCache: { "claude-code": entry(48, null), "claude-code#paral-2": entry(71, "paral-2") },
      });
      harnesses = await listed();
      const claude = harnesses.find((h) => h.id === "claude-code");
      expect(claude?.usage).toEqual({
        status: "ok",
        as_of: new Date(fetchedAt).toISOString(),
        windows: [
          {
            label: "5-hour",
            used_percent: 48,
            window_minutes: 300,
            resets_at: new Date(resetsAt).toISOString(),
          },
        ],
      });
      expect(claude?.accounts?.find((a) => a.id === "paral-2")?.usage).toMatchObject({
        status: "ok",
        as_of: new Date(fetchedAt).toISOString(),
        windows: [{ label: "5-hour", used_percent: 71 }],
      });
    } finally {
      storage.done();
    }
  });

  test("list_harnesses refreshes the logins it read before, never one it did not, and once per interval", async () => {
    const storage = testStorage();
    try {
      const transport = new MockTransport({ delayMs: 0 });
      type Ask = { claude?: boolean; claudeAccounts?: boolean; claudeAccount?: string; force?: boolean };
      const asked: Ask[] = [];
      const send = transport.send.bind(transport);
      transport.send = (line: string) => {
        if (line.includes("_rustcode/usage/plans")) {
          asked.push(((JSON.parse(line) as { params?: Ask }).params ?? {}) as Ask);
        }
        return send(line);
      };
      await connect(transport);
      await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
      const stale = Date.now() - PLAN_CACHE_POLL_MS - 1_000;
      const entry = (account: string | null, fetchedAt: number, usedPercent: number): CachedPlan => ({
        source: "claude-code",
        harness: "claude-code",
        account,
        name: account ?? "Claude",
        windows: [{ label: "5-hour", usedPercent, minutes: 300 }],
        fetchedAt,
      });
      // The default login was just read, one named login is old, and one is old
      // but a denied Keychain read paused it. A login nothing was read for has
      // no entry at all — reading an unseen item may prompt macOS, so it is
      // never asked for.
      useApp.setState({
        planCache: {
          "claude-code": entry(null, Date.now(), 18),
          "claude-code#paral-2": entry("paral-2", stale, 71),
          "claude-code#paused": entry("paused", stale, 5),
        },
      });
      commitPlansAnswer([
        {
          id: "claude",
          name: "Claude",
          via: "Claude Code",
          harness: "claude-code",
          account: "paused",
          status: "unavailable",
          reason: "denied",
          windows: [],
        },
      ]);
      asked.length = 0;
      const at = Date.now();
      refreshReadPlanLogins(at);
      await until(() => asked.some((p) => p.claudeAccount === "paral-2"));
      // One login at a time, and never every account at once (that is the
      // page's own explicit look, which can read an unseen item).
      expect(asked.filter((p) => p.claudeAccounts)).toEqual([]);
      expect(asked.filter((p) => p.force)).toEqual([]);
      expect(asked.map((p) => p.claudeAccount).filter(Boolean)).toEqual(["paral-2"]);
      // Its numbers land in the cache the answer is drawn from.
      await until(() => useApp.getState().planCache["claude-code#paral-2"]?.windows[0]?.usedPercent === 4);
      // The same call again reads nothing: at most once per poll interval,
      // however often an agent asks.
      const sent = asked.length;
      refreshReadPlanLogins();
      await new Promise((r) => setTimeout(r, 20));
      expect(asked.length).toBe(sent);
      // The app's own ask is rate-limited with the rest: the logins it read are
      // stale again by the next interval, so only the throttle is in question
      // here — a call a moment later reads nothing.
      refreshReadPlanLogins(at + PLAN_CACHE_POLL_MS - 1);
      await new Promise((r) => setTimeout(r, 20));
      expect(asked.length).toBe(sent);
      // The paused login was never asked for.
      expect(asked.some((p) => p.claudeAccount === "paused")).toBe(false);
    } finally {
      storage.done();
    }
  });

  test("startup does not read Claude until a user opens Usage or selects it", async () => {
    resetForTests();
    const storage = testStorage();
    try {
      const transport = new MockTransport({ delayMs: 0 });
      const asks: { claude?: boolean }[] = [];
      const send = transport.send.bind(transport);
      transport.send = (line: string) => {
        if (line.includes("_rustcode/usage/plans")) asks.push(JSON.parse(line).params);
        return send(line);
      };
      await connect(transport);
      await until(() => useApp.getState().engine.phase === "ready" && asks.length > 0);
      expect(asks.every((ask) => !ask.claude)).toBe(true);
      commitPlansAnswer([], true);
      expect(backgroundPlansAsk().claude).toBe(true);
    } finally {
      storage.done();
    }
  });

  test("the page's own interval asks what a background read asks, never every login", async () => {
    const storage = testStorage();
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready");
      // Consent on, nothing paused: the default login and whatever account the
      // thread on screen runs on — never `claudeAccounts`, which is the page's
      // explicit look and can read a login nobody asked about.
      // Opening Usage enables the subsequent background reads.
      commitPlansAnswer([], true);
      expect(backgroundPlansAsk()).toMatchObject({ claude: true });
      expect(backgroundPlansAsk().force).toBeUndefined();
      // A denied Keychain read pauses that login, and the tick follows it.
      commitPlansAnswer([
        {
          id: "claude",
          name: "Claude",
          via: "Claude Code",
          harness: "claude-code",
          status: "unavailable",
          reason: "denied",
          windows: [],
        },
      ]);
      expect(backgroundPlansAsk()).toEqual({ claude: false });
    } finally {
      storage.done();
    }
  });

  test("read_session says why a thread could not be opened instead of reporting no turns", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const s = useApp.getState();
    const caller = s.sessions[0]!;
    // A listed thread the engine cannot load, as one whose folder is gone is.
    const gone = { ...caller, id: "mock-gone-folder", title: "Gone folder" };
    useApp.setState({
      sessions: [...s.sessions, gone],
      permissionModes: { ...s.permissionModes, [caller.id]: "full" },
    });
    const answer = await answerOrchestration({
      sessionId: caller.id,
      tool: "read_session",
      args: { session_id: gone.id },
    });
    const message = (answer.error as { message: string } | undefined)?.message ?? "";
    expect(message).toContain("Could not open this thread");
    expect(message).toContain("Unknown session");
    expect(answer.text).toBeUndefined();
  });

  test("moving off a worktree requires confirmation even without Git status", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const row = useApp.getState().sessions[0]!;
    useApp.setState((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === row.id ? { ...x, worktree: { repo: "/repo", branch: "feature", path: "/wt" } } : x,
      ),
    }));
    expect(await moveThread(row.id, "/elsewhere")).toBe(false);
    expect(useApp.getState().confirm?.message).toContain("/wt");
    expect(useApp.getState().sessions[0]?.cwd).toBe(row.cwd);
    useApp.getState().confirm!.run();
    await until(() => useApp.getState().sessions.find((x) => x.id === row.id)?.cwd === "/elsewhere");
  });

  test("a thread moves to another folder, and a new thread starts in the default one", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const id = useApp.getState().sessions[0]!.id;
    selectThread(id);
    await until(() => isLoaded(selected()) === true);
    expect(await moveThread(id, "/tmp/elsewhere")).toBe(true);
    expect(useApp.getState().sessions.find((x) => x.id === id)?.cwd).toBe("/tmp/elsewhere");
    await until(() => isLoaded(selected()) === true);
    expect(selected()!.cwd).toBe("/tmp/elsewhere");

    // With no default chosen, a new thread from an open one starts in that thread's folder.
    expect(useApp.getState().defaultCwd).toBe("");
    startNewThread();
    expect(useApp.getState().projectCwd).toBe("/tmp/elsewhere");

    // The default wins over the open thread: ⌘N, the sidebar's button and the command palette start
    // where the reader said, not where the thread they were reading lives.
    selectThread(id);
    setDefaultCwd("/tmp/default");
    startNewThread();
    expect(useApp.getState().projectCwd).toBe("/tmp/default");
    // Picking another folder for this one thread keeps the default, and the next new thread starts
    // there again.
    setProjectCwd("/tmp/just-this-one");
    expect(useApp.getState().defaultCwd).toBe("/tmp/default");
    startNewThread();
    expect(useApp.getState().projectCwd).toBe("/tmp/default");
  });

  test("Full access answers the edit approval itself and the turn finishes", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    setPermissionMode(undefined, "full");
    try {
      let asked = false;
      const unsubscribe = useApp.subscribe(() => {
        if (selected()?.permissions.length) asked = true;
      });
      await submit("change the greeting");
      await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
      unsubscribe();
      expect(asked).toBe(false);
      expect(selected()!.items.at(-1)).toMatchObject({ kind: "turnEnd", outcome: "completed" });
    } finally {
      resetForTests();
    }
  });

  test("a timed approval is listed from the engine and can be revoked", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    await until(() => useApp.getState().grants.length > 0);
    const grant = useApp.getState().grants[0]!;
    expect(grant.prefix).toBe("bun test");
    await revokeGrant(grant.id);
    expect(useApp.getState().grants).toEqual([]);
  });

  test("an answered approval settles into one line, then leaves", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const thread = selected()!;
    const once = thread.permissions[0]!.options.find((o) => o.kind === "allow_once")!;
    answerPermission(thread.permissions[0]!, once);
    expect(useApp.getState().resolvedApprovals[thread.id]).toMatchObject({
      text: "Allowed edit src/app.ts",
      allowed: true,
    });
    await done;
    await until(
      () => useApp.getState().resolvedApprovals[thread.id]?.leaving === true,
      RESOLVED_APPROVAL_MS + 1000,
    );
    expect(useApp.getState().resolvedApprovals[thread.id]?.text).toBe("Allowed edit src/app.ts");
    await until(() => !useApp.getState().resolvedApprovals[thread.id], RESOLVED_EXIT_MS + 1000);
  });

  test("a thread's question raises a toast that opens the thread", async () => {
    const thread = { ...emptyThread("a", "/code/app", "Fix the tests"), load: { phase: "loaded" as const } };
    useApp.setState({
      defaultPermissionMode: "ask",
      selectedId: "other",
      view: { kind: "chat" },
      sessions: [{ id: "a", cwd: "/code/app", title: "Fix the tests" }],
      threads: { a: thread },
    });
    const conn = { respond: () => {}, respondError: () => {} } as unknown as AcpConnection;
    await handleInbound(
      {
        type: "request",
        id: 7,
        method: Method.requestPermission,
        params: {
          sessionId: "a",
          toolCall: { toolCallId: "call-1", title: "Which runner?", rawInput: { question: "Which runner?" } },
          options: [{ optionId: "bun", name: "bun test", kind: "allow_once" }],
          _meta: { rustcode: { kind: "question", version: QUESTION_META_VERSION } },
        },
      },
      conn,
    );
    const shown = useApp.getState().toasts.find((t) => t.attention);
    expect(shown).toMatchObject({
      text: "Fix the tests",
      detail: "Which runner?",
      action: { label: "Open", openOnClick: true },
    });
    shown?.action?.run();
    expect(useApp.getState().selectedId).toBe("a");
    expect(useApp.getState().view.kind).toBe("chat");
  });

  test("a new thread streams a turn, asks for approval and finishes", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const thread = selected()!;
    expect(isRunning(thread)).toBe(true);
    expect(thread.permissions[0]?.diffs[0]?.path).toBe("src/app.ts");
    answerPermission(thread.permissions[0]!, thread.permissions[0]!.options[0]!);
    await done;
    await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
    const after = selected()!;
    expect(isRunning(after)).toBe(false);
    expect(after.items.at(-1)).toMatchObject({ kind: "turnEnd", outcome: "completed" });
    expect(
      after.items.some((i) => i.kind === "tool" && i.status === "completed" && i.diffs.length === 1),
    ).toBe(true);
    expect(after.plan.every((p) => p.status === "completed")).toBe(true);
    expect(after.usage?.size).toBe(272_000);
    expect(useApp.getState().sessions[0]?.id).toBe(after.id);
  });

  test("a question is answered with an option, and cancel answers pending requests", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const done = submit("ask me a question");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const question = selected()!.permissions[0]!;
    expect(question.question?.text).toBe("Which test runner should I use?");
    answerQuestionOptions(question, [question.options[0]!]);
    await until(
      () => selected()?.permissions[0]?.question === undefined && (selected()?.permissions.length ?? 0) > 0,
    );
    await cancel();
    await done;
    await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
    expect(selected()!.items.at(-1)).toMatchObject({ kind: "turnEnd", outcome: "cancelled" });
  });

  test("first run: onboarding opens, a harness is enabled, tested and made the default", async () => {
    await connect(new MockTransport({ delayMs: 0, scenario: "onboarding" }));
    await until(() => useApp.getState().harnesses !== null);
    expect(useApp.getState().onboardingOpen).toBe(true);
    await setHarnessEnabled("codex", true);
    await fetchHarnessModels("codex");
    await until(
      () => (useApp.getState().harnesses?.harnesses.find((h) => h.id === "codex")?.models.length ?? 0) > 0,
    );
    await expect(fetchHarnessModels("claude-code")).rejects.toThrow(/sign in/);
    await setDefaultHarness({ harness: "codex", model: "gpt-6-luna", effort: "low" });
    await completeOnboarding();
    const s = useApp.getState();
    expect(s.onboardingOpen).toBe(false);
    expect(s.harnesses?.default).toEqual({ harness: "codex", model: "gpt-6-luna", effort: "low" });
    // A new thread starts on the chosen harness and carries its capabilities.
    setProjectCwd("/tmp/project");
    setNewThreadChoice({ harness: "codex", model: "gpt-6-luna", effort: "low" });
    const done = submit("yolo hello");
    await until(() => selected() !== undefined);
    expect(selected()!.harness?.id).toBe("codex");
    expect(selected()!.harness?.capabilities.steer).toBe("live");
    await done;
    await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
  });

  test("archive refuses a turn running in the engine before the thread loads", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length === 16);
    const id = useApp.getState().sessions[1]!.id;
    useApp.setState({ engineRunning: { [id]: true } });
    setArchived(id, true);
    expect(useApp.getState().archived[id]).toBeUndefined();
    expect(useApp.getState().toasts.at(-1)?.text).toContain("Stop the running turn");
  });

  test("thread actions: pin, archive, rename and trash", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length === 16);
    const id = useApp.getState().sessions[1]!.id;
    togglePin(id);
    expect(useApp.getState().pinned).toEqual([id]);
    setArchived(id, true);
    expect(id in useApp.getState().archived).toBe(true);
    useApp.getState().toasts.at(-1)!.action!.run();
    expect(id in useApp.getState().archived).toBe(false);
    setArchived(id, true);
    expect(await renameThread(id, "  New\n name ")).toBe(true);
    expect(useApp.getState().sessions.find((x) => x.id === id)?.title).toBe("New name");
    expect(await trashThread(id)).toBe(true);
    const s = useApp.getState();
    expect(s.sessions.some((x) => x.id === id)).toBe(false);
    expect(s.pinned).toEqual([]);
    expect(id in s.archived).toBe(false);
  });

  test("themes come from the engine, apply with their mode, and follow a change made elsewhere", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().features.themes === true);
    const names = useApp.getState().themes?.themes.map((t) => t.name);
    expect(names).toEqual(["rustcode", "nightly-black", "oled", "light", "graphite"]);
    await setActiveTheme("light");
    expect(useApp.getState().themeActive).toBe("light");
    expect(useApp.getState().theme).toBe("light");
    // The mock announces `_rustcode/themes/changed` after a set, as the engine does for a CLI change.
    await setActiveTheme("graphite");
    await until(() => useApp.getState().themes?.active === "graphite");
    expect(useApp.getState().theme).toBe("dark");
  });

  test("a thread another client made joins the list once, on its machine", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length > 0);
    // `_rustcode/threads/created`: Remote access started it while a phone asked for a thread.
    threadCreated({
      sessionId: "phone-thread",
      cwd: "/tmp/project",
      harness: "claude-code",
      model: "sonnet",
    });
    const row = useApp.getState().sessions.find((x) => x.id === "phone-thread");
    expect(row?.cwd).toBe("/tmp/project");
    expect(row?.harness).toBe("claude-code");
    expect(row?.model).toBe("sonnet");
    // A second notice, or a notice without a folder, changes nothing.
    threadCreated({ sessionId: "phone-thread", cwd: "/tmp/project" });
    threadCreated({ sessionId: "no-folder" });
    const rows = useApp.getState().sessions.filter((x) => x.id === "phone-thread");
    expect(rows).toHaveLength(1);
    expect(useApp.getState().sessions.some((x) => x.id === "no-folder")).toBe(false);
    // A machine's own id reaches this window as a key, and its row keeps the machine.
    threadCreated({
      sessionId: "gw-7c1d9e4f2a8b6d30/from-studio",
      cwd: "/home/lars/code/rustcode",
      harness: "codex",
    });
    const remote = useApp.getState().sessions.find((x) => x.id === "gw-7c1d9e4f2a8b6d30/from-studio");
    expect(remote?.host).toBe("gw-7c1d9e4f2a8b6d30");
    expect(remote?.harness).toBe("codex");
  });

  test("a just-announced thread keeps its row until the engine lists it, and a deletion takes it", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length > 0);
    // The engine lists a session once it saved history, so this one is not in the list yet.
    threadCreated({ sessionId: "brand-new", cwd: "/tmp/project" });
    await refreshSessions();
    expect(useApp.getState().sessions.some((x) => x.id === "brand-new")).toBe(true);
    // Its folder was trashed before it was ever listed: the engine's notice takes it away.
    threadDeleted({ sessionId: "brand-new" });
    expect(useApp.getState().sessions.some((x) => x.id === "brand-new")).toBe(false);
  });

  test("the thread this window is creating is announced to it once, and another client's waits for the answer", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length > 0);
    // The engine announces the new thread to this client before `session/new` answers; another
    // client's thread announced meanwhile waits too, and joins the list when the creation ends.
    const made = createSession({ cwd: "/tmp/project", harness: "rustcode" });
    threadCreated({ sessionId: "from-phone", cwd: "/tmp/project" });
    expect(useApp.getState().sessions.some((x) => x.id === "from-phone")).toBe(false);
    const id = await made;
    expect(useApp.getState().sessions.filter((x) => x.id === id)).toHaveLength(1);
    expect(useApp.getState().sessions.filter((x) => x.id === "from-phone")).toHaveLength(1);
  });

  test("a thread that runs its first turn for longer than the keep stays listed (issue 3523)", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length > 0);
    threadCreated({ sessionId: "long-first-turn", cwd: "/tmp/project" });
    const status = (running: boolean) =>
      useApp.setState((s) => ({
        sessions: s.sessions.map((x) =>
          x.id === "long-first-turn" ? { ...x, status: running ? "running" : "idle" } : x,
        ),
      }));
    const start = Date.now();
    try {
      // Six minutes in, the engine has still not listed it (no history until the turn ends): it
      // runs, so the keep is renewed and the row stays.
      status(true);
      setSystemTime(new Date(start + 6 * 60_000));
      await refreshSessions();
      expect(useApp.getState().sessions.some((x) => x.id === "long-first-turn")).toBe(true);
      // A thread nobody sees running and no list names is dropped once its keep has run out.
      status(false);
      setSystemTime(new Date(start + 13 * 60_000));
      await refreshSessions();
      expect(useApp.getState().sessions.some((x) => x.id === "long-first-turn")).toBe(false);
    } finally {
      setSystemTime();
    }
  });

  test("a list already in flight when a thread is trashed does not bring its row back", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length > 0);
    // The mock still lists this thread, as an engine does for a read that started before the trash.
    const id = useApp.getState().sessions[0]!.id;
    threadDeleted({ sessionId: id });
    expect(useApp.getState().sessions.some((x) => x.id === id)).toBe(false);
    await refreshSessions();
    expect(useApp.getState().sessions.some((x) => x.id === id)).toBe(false);
    // …and a late announcement of it makes no row either.
    threadCreated({ sessionId: id, cwd: "/tmp/project" });
    expect(useApp.getState().sessions.some((x) => x.id === id)).toBe(false);
  });

  test("returns to the same draft when the thread under decision review is deleted", () => {
    const target = "waiting-delegate";
    threadCreated({ sessionId: target, cwd: "/tmp/other-project" });
    startNewThread("/tmp/project", "", "draft-folder");
    setDraft("new", "Keep this draft");
    reviewRequest(target);
    expect(useApp.getState().selectedId).toBe(target);
    threadDeleted({ sessionId: target });
    reviewRequest(target);
    expect(useApp.getState()).toMatchObject({
      view: { kind: "chat" },
      selectedId: null,
      projectCwd: "/tmp/project",
      newThreadHost: "",
      newThreadFolderKey: "draft-folder",
      drafts: { new: "Keep this draft" },
    });
  });

  test("pins live in the engine when it has them; Settled is threads marked Done", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().features.pins === true && useApp.getState().sessions.length === 16);
    const id = useApp.getState().sessions[2]!.id;
    togglePin(id);
    await new Promise((r) => setTimeout(r, 10));
    await refreshSessions();
    expect(useApp.getState().sessions.find((x) => x.id === id)?.pinned).toBe(true);
    await setThreadStatus(id, "done");
    expect(statusOf(useApp.getState(), id)).toBe("done");
  });

  test("a rewind keeps the turns it leaves as an earlier attempt", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const id = "mock-thread-attempts";
    selectThread(id);
    await until(() => isLoaded(useApp.getState().threads[id]) === true);
    await until(() => (useApp.getState().checkpoints[id]?.length ?? 0) === 3);
    const second = useApp.getState().checkpoints[id]!.find((c) => c.turn === 2)!;

    await rewindCheckpoint(id, second);
    const preview = useApp.getState().confirm;
    expect(preview?.preview).toBeTruthy();
    expect(useApp.getState().attempts[id] ?? []).toHaveLength(0);
    useApp.setState({ confirm: null });
    preview!.run();
    await until(() => (useApp.getState().attempts[id]?.length ?? 0) === 1);
    await until(() => isLoaded(useApp.getState().threads[id]) === true);

    // The live transcript is the turn above the cut; the two it left read as the attempt.
    const live = useApp.getState().threads[id]!;
    expect(live.items.filter((i) => i.kind === "turnEnd")).toHaveLength(1);
    const attempt = useApp.getState().attempts[id]![0]!;
    expect(attempt.turn).toBe(2);
    expect(attempt.items.filter((i) => i.kind === "turnEnd")).toHaveLength(2);
    // Its head was kept, as a checkpoint of its own, and the turns above it are still listed.
    expect(attempt.head).toBe(4);
    const after = useApp.getState().checkpoints[id]!;
    expect(after.map((c) => c.turn)).toEqual([1, 2, 3, 4]);
    expect(after.find((c) => c.turn === 4)?.attempt).toBe(true);

    // Going back puts the files on that attempt, and says the conversation cannot follow.
    returnToAttempt(id, attempt.id);
    const confirm = useApp.getState().confirm;
    expect(confirm?.action).toBe("Restore the Files");
    confirm!.run();
    await until(() => useApp.getState().toasts[0]?.text === "Files restored to the earlier attempt");
    expect(useApp.getState().attempts[id]).toHaveLength(1);
  });

  test("edit and resend rewinds the thread to the message first", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    await submit("yolo first");
    await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
    await submit("yolo second");
    await until(() => selected()?.items.filter((i) => i.kind === "turnEnd").length === 2);
    const thread = selected()!;
    const first = thread.items.find((i) => i.kind === "user")!;
    setDraft(thread.id, "unrelated");
    const draftExtras = {
      ...emptyExtras,
      attachments: [{ kind: "file" as const, id: "draft", name: "private", text: "private" }],
    };
    useApp.setState({ extras: { [thread.id]: draftExtras } });
    editMessage(thread.id, first.id);
    const edit = useApp.getState().editing[thread.id]!;
    expect(edit.text).toBe("yolo first");
    expect(edit.extras).toEqual(emptyExtras);
    useApp.setState({ editing: { [thread.id]: { ...edit, text: "/model" } } });
    expect(await submitEdit(thread.id)).toBe(true);
    expect(useApp.getState().modelPickerAsk).toEqual({ toggle: false });
    expect(useApp.getState().editing[thread.id]).toBeUndefined();
    editMessage(thread.id, first.id);
    const changed = { ...edit, text: "yolo first, edited" };
    useApp.setState({ editing: { [thread.id]: changed } });
    await submitEdit(thread.id);
    closeConfirm();
    expect(useApp.getState().editing[thread.id]).toBe(changed);
    await submitEdit(thread.id);
    // Later messages go too, so it asks first.
    const confirm = useApp.getState().confirm;
    expect(confirm?.action).toBe("Send");
    confirm!.run();
    await until(
      () => selected()?.items.filter((i) => i.kind === "turnEnd").length === 1 && !isRunning(selected()!),
    );
    const users = selected()!
      .items.filter((i) => i.kind === "user")
      .map((i) => (i as { text: string }).text);
    expect(users).toEqual(["yolo first, edited"]);
    expect(useApp.getState().editing[thread.id]).toBeUndefined();
    expect(useApp.getState().drafts[thread.id]).toBe("unrelated");
    expect(useApp.getState().extras[thread.id]).toBe(draftExtras);
    // The turn changed a file: its completion summary says so.
    const end = selected()!.items.findIndex((i) => i.kind === "turnEnd");
    expect(turnCompletion(selected()!.items, end)?.files).toEqual([
      { path: "src/app.ts", added: 1, removed: 1 },
    ]);
    expect(turnCompletion(selected()!.items, end)?.checks[0]?.outcome).toBe("passed");
  });

  test("editing a message sent with a long paste keeps the paste in its text", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    const paste = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const typed = "yolo why does this fail?";
    const extras = {
      ...emptyExtras,
      attachments: [{ id: "p1", kind: "text" as const, text: paste, at: typed.length }],
    };
    await submit(typed, extras);
    await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
    const thread = selected()!;
    const first = thread.items.find((i) => i.kind === "user")!;
    // The message says the paste where it was pasted, as plain text, and keeps no chip for it.
    expect((first as { text: string }).text).toBe(`${typed}\n${paste}`);
    expect(first.attachments).toBeUndefined();
    editMessage(thread.id, first.id);
    expect(useApp.getState().editing[thread.id]?.text).toBe(`${typed}\n${paste}`);
    // The paste is already in the text: the composer does not hold a second copy of it.
    expect(useApp.getState().editing[thread.id]?.extras.attachments).toEqual([]);
    // Editing another message leaves that one's paste behind: it belongs to the message it came with.
    cancelEdit(thread.id);
    await submit("yolo second");
    await until(() => selected()?.items.filter((i) => i.kind === "turnEnd").length === 2);
    const second = selected()!
      .items.filter((i) => i.kind === "user")
      .at(-1)!;
    editMessage(thread.id, second.id);
    expect(useApp.getState().editing[thread.id]?.text).toBe("yolo second");
    expect(useApp.getState().editing[thread.id]?.extras.attachments).toEqual([]);
  });

  test("a turn that starts agents lists them, and their conversation reads", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    await submit("yolo split this between agents");
    await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
    const id = selected()!.id;
    const agents = await refreshAgents(id);
    expect(agents.map((a) => a.agentType)).toEqual(["explorer", "worker"]);
    expect(agents.every((a) => a.status === "completed")).toBe(true);
    const history = await agentHistory(id, 1);
    expect(history.items.map((i) => i.kind)).toEqual(["user", "tool", "assistant"]);
    await until(() => useApp.getState().planUsage[id] !== undefined);
    expect(useApp.getState().planUsage[id]?.windows).toHaveLength(2);
  });

  test("the composer has the new thread's own plan limits while its first turn runs", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    await submit("keep working");
    const id = selected()!.id;
    await until(() => useApp.getState().planUsage[id]?.windows[0]?.usedPercent === 42);
    expect(isRunning(selected())).toBe(true);
    await cancel(id);
  });

  test("the plan poll re-reads the open thread's own limits without a message", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    await submit("yolo hello");
    await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
    const id = selected()!.id;
    await until(() => useApp.getState().planUsage[id] !== undefined);
    const windows = (used: number) => [{ usedPercent: used, minutes: 300 }];
    // The numbers the last turn left, a poll interval old: the footer draws them.
    const old = Date.now() - PLAN_CACHE_POLL_MS - 1_000;
    useApp.setState((s) => ({
      planUsage: { ...s.planUsage, [id]: { source: "codex", windows: windows(5), fetchedAt: old } },
    }));
    expect(shownPlan(useApp.getState().planUsage[id], undefined).plan?.windows[0]?.usedPercent).toBe(5);
    // The timer fires; nobody sends anything.
    pollPlans();
    await until(() => useApp.getState().planUsage[id]?.windows[0]?.usedPercent === 42);
    const fresh = useApp.getState().planUsage[id];
    expect(shownPlan(fresh, undefined).plan?.windows[0]?.usedPercent).toBe(42);
    // The harness's cache moved with it, for the limiter and every thread on that harness.
    expect(useApp.getState().planCache.codex?.windows[0]?.usedPercent).toBe(42);
    // Numbers read a moment ago are left alone: one request per interval, not per tick.
    useApp.setState((s) => ({
      planUsage: { ...s.planUsage, [id]: { source: "codex", windows: windows(9), fetchedAt: Date.now() } },
    }));
    pollPlans();
    await new Promise((r) => setTimeout(r, 30));
    expect(useApp.getState().planUsage[id]?.windows[0]?.usedPercent).toBe(9);
  });

  test("an own-limits read is due when missing, failed or a poll old", () => {
    const now = 10_000_000;
    const own = (fetchedAt: number, stale?: boolean) => ({
      source: "codex",
      windows: [{ usedPercent: 10 }],
      fetchedAt,
      ...(stale ? { stale } : {}),
    });
    expect(ownPlanUsageDue(undefined, now)).toBe(true);
    expect(ownPlanUsageDue(null, now)).toBe(true);
    expect(ownPlanUsageDue(own(now - 1_000), now)).toBe(false);
    // A failed read keeps its numbers, marked stale, and the next tick tries again.
    expect(ownPlanUsageDue(own(now - 1_000, true), now)).toBe(true);
    expect(ownPlanUsageDue(own(now - PLAN_CACHE_POLL_MS), now)).toBe(true);
  });

  test("a new thread gets the chosen effort even when session/new ignores it", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready");
    setProjectCwd("/tmp/project");
    setNewThreadChoice({ harness: "rustcode", model: "chatgpt/gpt-6-luna", effort: "low" });
    const done = submit("yolo hi");
    await until(() => selected()?.configOptions.find((o) => o.id === "effort")?.current === "low");
    await done;
  });

  test("a fan-out asks once, starts a worktree thread per harness and returns their answers", async () => {
    setOrchestration(true);
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.worktrees === true,
    );
    setProjectCwd("/Users/you/code/rustcode");
    await submit("fan out: update the greeting");
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant?.kind).toBe("fan_out");
    resolveGrant("always");
    await until(() => useApp.getState().links.fanOuts.length === 1);
    const fan = useApp.getState().links.fanOuts[0]!;
    expect(fan.links).toHaveLength(2);
    await until(() => !isRunning(selected()), 5000);
    const s = useApp.getState();
    const targets = s.links.links.map((l) => l.target);
    expect(targets.every((t) => s.threads[t]?.worktree?.branch.startsWith("feat/"))).toBe(true);
    expect(s.links.links.every((l) => l.state === "done")).toBe(true);
    const reply = selected()!
      .items.filter((i) => i.kind === "assistant")
      .at(-1);
    expect(reply?.kind === "assistant" && reply.text).toContain("Here is what came back");
    // "Allow for This Thread" is kept: the next start does not ask.
    expect(s.links.grants[selected()!.id]).toContain("start");
  });

  test("a wait_session its ended turn left behind stops swallowing the settled child's wake", async () => {
    setOrchestration(true);
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.worktrees === true,
    );
    setProjectCwd("/Users/you/code/rustcode");
    const parent = useApp.getState().sessions[0]!.id;
    selectThread(parent);
    await until(() => isLoaded(selected()) === true);
    // The turn that asks: it runs, so the wait it opens belongs to one.
    updateThread(parent, (t) => ({ ...t, turn: { kind: "user" as const, startedAt: Date.now() } }));
    const starting = answerOrchestration({
      sessionId: parent,
      tool: "start_session",
      args: { prompt: "do it (yolo)", title: "Child" },
    });
    await until(() => useApp.getState().grant !== null);
    resolveGrant("once");
    const link = String((await starting).link_id);
    const linkOf = () => useApp.getState().links.links.find((l) => l.id === link);
    // A wait that outlives the turn that opened it: the user stopped it, or the harness dropped the call.
    const waited = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      args: { link_ids: [link], timeout_ms: 5000 },
    });
    updateThread(parent, (t) => ({ ...t, turn: undefined }));
    // The child settling is the parent's news, not a wait's answer nobody reads: it is woken with it.
    const woken = () =>
      useApp.getState().threads[parent]!.items.some((i) => i.kind === "user" && !!i.wake) ||
      useApp.getState().threads[parent]!.queue.some((q) => !!q.wake);
    await until(woken, 3000);
    expect(linkOf()?.notifiedAt).toBeDefined();
    await waited;
  });

  test("review and done marks, and the engine's auto-done", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.status === true,
    );
    const id = useApp.getState().sessions[0]!.id;
    await setThreadStatus(id, "review");
    expect(statusOf(useApp.getState(), id)).toBe("review");
    await setThreadStatus(id, "idle");
    expect(statusOf(useApp.getState(), id)).toBe("idle");
    expect(statusOf(useApp.getState(), "mock-thread-4")).toBe("review");
  });

  test("a turn the engine no longer runs stops reading as running after two list reads (issue 3652)", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.status === true,
    );
    const id = useApp.getState().sessions[0]!.id;
    await setThreadStatus(id, "idle");
    selectThread(id);
    await until(() => isLoaded(useApp.getState().threads[id]));
    // The window missed the turn's end: it still says running, the engine's list says idle.
    useApp.setState((s) => ({
      threads: {
        ...s.threads,
        [id]: { ...s.threads[id]!, turn: { kind: "user", startedAt: Date.now() - 60_000 } },
      },
    }));
    expect(statusOf(useApp.getState(), id)).toBe("running");
    await refreshSessions({ quiet: true });
    expect(isRunning(useApp.getState().threads[id])).toBe(true);
    await refreshSessions({ quiet: true });
    expect(isRunning(useApp.getState().threads[id])).toBe(false);
    expect(statusOf(useApp.getState(), id)).not.toBe("running");
  });

  test("a thread the engine runs shows as running, and Stop reaches it (issue 3652)", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.status === true,
    );
    const id = useApp.getState().sessions[0]!.id;
    const state = useApp.getState();
    expect(statusOf({ ...state, engineRunning: { [id]: true } }, id)).toBe("running");
    // A thread no stream is held for reads as the engine's list says.
    const listed = {
      ...state,
      threads: {},
      sessions: state.sessions.map((x) => ({ ...x, status: "running" as const })),
    };
    expect(statusOf(listed, id)).toBe("running");
    // Opened and idle, the window's own state wins over a list that is a few seconds old.
    const opened = {
      ...listed,
      threads: { [id]: { ...emptyThread(id, ""), load: { phase: "loaded" as const } } },
    };
    expect(statusOf(opened, id)).toBe("idle");
  });

  test("sending in a settled thread unsettles it without a toast", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.status === true,
    );
    const id = useApp.getState().sessions[0]!.id;
    await setThreadStatus(id, "done");
    selectThread(id);
    await until(() => isLoaded(useApp.getState().threads[id]));
    expect(statusOf(useApp.getState(), id)).toBe("done");
    await submit("yolo hello");
    // Writing to it puts it back on the active list, and that is all the send has to say.
    expect(useApp.getState().statusMarks[id]).toBeUndefined();
    expect(useApp.getState().sessions.find((s) => s.id === id)?.status).toBe("idle");
    expect(useApp.getState().toasts.map((t) => t.text)).not.toContain("Unsettled");
    await until(() => useApp.getState().sessions.find((s) => s.id === id)?.status === "idle");
    await refreshSessions();
    expect(useApp.getState().sessions.find((s) => s.id === id)?.status).toBe("idle");
  });

  test("a queued, steered or Send now message unsettles a settled thread quietly", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.status === true,
    );
    setProjectCwd("/tmp/project");
    // Codex in the mock steers live, so a busy thread takes both a queue and a steer.
    switchNewThreadHarness("codex");
    const done = submit("change the greeting");
    await until(() => (selected()?.permissions.length ?? 0) > 0);
    const id = selected()!.id;
    const unsettleToasts = () =>
      useApp
        .getState()
        .toasts.filter((t) => t.text.startsWith("Unsettled"))
        .map((t) => t.text);
    // A thread on screen reports its live turn first, so the mark is what says it is unsettled.
    const settledAgain = async () => {
      await setThreadStatus(id, "done");
      expect(useApp.getState().statusMarks[id]).toBe("done");
    };
    const active = () => {
      const s = useApp.getState();
      return [s.statusMarks[id], s.sessions.find((x) => x.id === id)?.status];
    };

    // Queued behind the running turn (the send path that only waits).
    await settledAgain();
    expect(await submit("yolo queued")).toBe(true);
    expect(active()).toEqual([undefined, "idle"]);
    expect(unsettleToasts()).toEqual([]);
    expect(selected()!.queue.map((q) => q.text)).toEqual(["yolo queued"]);

    // Steered into the running turn (⌘⏎'s own route).
    await settledAgain();
    expect(await steerOrSubmit("steer this")).toBe(true);
    expect(active()).toEqual([undefined, "idle"]);
    expect(unsettleToasts()).toEqual([]);
    expect(selected()!.items.flatMap((i) => (i.kind === "user" && i.steered ? [i.text] : []))).toEqual([
      "steer this",
    ]);

    // The queued row's Send now, which steers it without going through either route.
    await settledAgain();
    expect(await sendQueuedNow(id, selected()!.queue[0]!.id)).toBe(true);
    expect(active()).toEqual([undefined, "idle"]);
    expect(unsettleToasts()).toEqual([]);
    expect(selected()!.queue).toEqual([]);

    // The explicit Unsettle action moves the row back, which says it.
    await settledAgain();
    unsettleThreads([id]);
    expect(active()).toEqual([undefined, "idle"]);
    expect(unsettleToasts()).toEqual([]);

    await cancel();
    await done;
  });

  test("unsettling a mixed selection leaves the reviewed threads in review", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.status === true,
    );
    const [a, b, c] = useApp.getState().sessions;
    await setThreadStatus(a!.id, "review");
    await setThreadStatus(b!.id, "done");
    await setThreadStatus(c!.id, "done");
    expect(statusOf(useApp.getState(), a!.id)).toBe("review");

    unsettleThreads([a!.id, b!.id, c!.id]);
    let s = useApp.getState();
    expect(statusOf(s, a!.id)).toBe("review");
    expect(statusOf(s, b!.id)).toBe("idle");
    expect(statusOf(s, c!.id)).toBe("idle");
    expect(s.toasts.filter((t) => t.text.startsWith("Unsettled"))).toEqual([]);

    // The single-thread route moves a settled thread back to idle as well.
    await setThreadStatus(b!.id, "done");
    await setThreadStatus(b!.id, "idle");
    s = useApp.getState();
    expect(statusOf(s, b!.id)).toBe("idle");
  });

  test("a status changed outside the window shows on the next list", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(
      () => useApp.getState().engine.phase === "ready" && useApp.getState().features.status === true,
    );
    const id = useApp.getState().sessions[0]!.id;
    await setThreadStatus(id, "review");
    expect(statusOf(useApp.getState(), id)).toBe("review");

    // `rc threads settle <id>` in a terminal stores the same status.json without a turn, so
    // no update announces it: the app's mark must not outlive the first list that disagrees.
    await request(V2Method.sessionStatus, { session_id: id, status: "done" }, 10_000);
    await refreshSessions();
    expect(useApp.getState().statusMarks[id]).toBeUndefined();
    expect(statusOf(useApp.getState(), id)).toBe("done");

    // A mark for a thread the list does not carry (a starting thread, an older engine) is all
    // there is, so it stays until the list says something about it.
    useApp.setState((s) => ({ statusMarks: { ...s.statusMarks, "mock-thread-unlisted": "review" } }));
    await refreshSessions();
    expect(useApp.getState().statusMarks["mock-thread-unlisted"]).toBe("review");
  });

  test("a window focus re-lists threads at most once per five seconds", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length === 16);
    const at = Date.now();

    // Nothing is listed twice in the gap: a list per focus would read every thread each time.
    useApp.setState({ sessions: [] });
    await refreshSessionsOnFocus(at);
    expect(useApp.getState().sessions.length).toBe(16);
    useApp.setState({ sessions: [] });
    await refreshSessionsOnFocus(at + 4_000);
    expect(useApp.getState().sessions.length).toBe(0);
    await refreshSessionsOnFocus(at + 6_000);
    expect(useApp.getState().sessions.length).toBe(16);
  });

  test("the panel is remembered per thread and never opens on its own", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [a, b] = useApp.getState().sessions;

    // The view ⌘⌥B opens with when a thread has none is the thread's own overview.
    expect(DEFAULT_PANEL).toBe("details");

    // A thread never seen opens closed, and picking it again does not change that.
    selectThread(a!.id);
    expect(useApp.getState().panel).toBeNull();
    setPanel(null);
    expect(useApp.getState().panel).toBeNull();
    selectThread(a!.id);
    expect(useApp.getState().panel).toBeNull();

    // Changes opened on A is kept on A alone: B was never seen, so it opens closed.
    setPanel("changes");
    expect(useApp.getState().panel).toBe("changes");
    selectThread(b!.id);
    expect(useApp.getState().panel).toBeNull();
    selectThread(a!.id);
    expect(useApp.getState().panel).toBe("changes");

    // A close by hand is kept on that thread too: it survives leaving and returning.
    setPanel(null);
    expect(useApp.getState().panel).toBeNull();
    selectThread(b!.id);
    selectThread(a!.id);
    expect(useApp.getState().panel).toBeNull();

    // ⌘⌥B opens the thread's own view; closing it with the key is kept on that
    // thread, and the other thread keeps the view it had.
    setPanel("changes");
    selectThread(b!.id);
    expect(useApp.getState().panel).toBeNull();
    toggleRightPanel();
    expect(useApp.getState().panel).toBe(DEFAULT_PANEL);
    toggleRightPanel();
    expect(useApp.getState().panel).toBeNull();
    selectThread(a!.id);
    expect(useApp.getState().panel).toBe("changes");
    selectThread(b!.id);
    expect(useApp.getState().panel).toBeNull();

    // Each thread keeps its own view, and a view the user closed opens nothing
    // by itself when the thread comes back.
    showPanel("changes");
    selectThread(a!.id);
    showPanel("details");
    selectThread(b!.id);
    expect(useApp.getState().panel).toBe("changes");
    selectThread(a!.id);
    expect(useApp.getState().panel).toBe("details");

    // A stored view this project or thread cannot show opens nothing: once the
    // peek is over, the Thread tab has nothing to show on A.
    peekThread(b!.id);
    expect(useApp.getState().panel).toBe("peek");
    selectThread(b!.id);
    selectThread(a!.id);
    expect(useApp.getState().panel).toBeNull();

    // Opening the thread the Thread tab shows ends the peek, so the panel is
    // not left showing the thread that is now the one on screen, and B opens
    // on the view B had.
    showPanel("changes");
    peekThread(b!.id);
    expect(useApp.getState().panel).toBe("peek");
    selectThread(b!.id);
    expect(useApp.getState().peekId).toBeNull();
    expect(useApp.getState().panel).toBe("changes");

    // A new thread has nothing beside it to show in the Thread tab.
    peekThread(a!.id);
    startNewThread();
    expect(useApp.getState().peekId).toBeNull();
    expect(useApp.getState().panel).toBeNull();
  });

  test("entering sheet width folds an open overlay until the panel toggle opens it again", () => {
    useApp.setState({ panel: "details", detailsDocked: false, infoFits: false, infoOverlay: true });
    enterPanelSheet();
    expect(infoCollapsed(useApp.getState(), true)).toBe(true);
    toggleRightPanel();
    expect(useApp.getState().panel).toBe("details");
    expect(infoCollapsed(useApp.getState(), true)).toBe(false);
    toggleRightPanel();
    expect(useApp.getState().panel).toBeNull();
  });

  test("toggling Thread info docks the full panel and closes back to the peeking card", () => {
    useApp.setState({ panel: "details", detailsDocked: false, infoFits: true, infoOverlay: false });

    toggleRightPanel();
    expect(useApp.getState().panel).toBe("details");
    expect(useApp.getState().detailsDocked).toBe(true);

    toggleRightPanel();
    expect(useApp.getState().panel).toBeNull();
    expect(useApp.getState().detailsDocked).toBe(false);

    toggleRightPanel();
    expect(useApp.getState().panel).toBe("details");
    expect(useApp.getState().detailsDocked).toBe(true);
  });

  test("Reduce transparency defaults off and is kept in storage", () => {
    expect(SETTINGS_DEFAULTS.reduceTransparency).toBe(false);
    const storage = testStorage();
    try {
      setReduceTransparency(true);
      expect(useApp.getState().reduceTransparency).toBe(true);
      expect(storage.data.get("rustcode.reduceTransparency")).toBe("1");
      setReduceTransparency(SETTINGS_DEFAULTS.reduceTransparency);
      expect(useApp.getState().reduceTransparency).toBe(false);
      expect(storage.data.get("rustcode.reduceTransparency")).toBe("0");
    } finally {
      storage.done();
    }
  });

  test("the per-thread panel is kept in storage, bounded to the newest entries", async () => {
    // The app keeps it through `store()`; a test has no window, so it gets one map.
    const data = new Map<string, string>();
    const scope = globalThis as unknown as Record<string, unknown>;
    scope.localStorage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    } as unknown as Storage;
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
      const [a, b] = useApp.getState().sessions;

      selectThread(a!.id);
      setPanel("changes");
      selectThread(b!.id);
      // The close is kept as well, so a thread that was closed does not come back open.
      setPanel(null);
      const kept = JSON.parse(data.get("rustcode.panelByThread") ?? "{}");
      expect(kept[a!.id]).toBe("changes");
      expect(kept[b!.id]).toBeNull();
      // A storage it cannot write to changes nothing: the memory is still in the store.
      expect(parsePanels(kept)).toEqual(useApp.getState().panelByThread);

      // Junk from another build is dropped, and the oldest entries go past the bound.
      expect(parsePanels({ [a!.id]: "changes", junk: "nope", [b!.id]: null })).toEqual({
        [a!.id]: "changes",
        [b!.id]: null,
      });
      expect(parsePanels(null)).toEqual({});
      const many = Object.fromEntries(
        Array.from({ length: MAX_PANELS + 3 }, (_, i) => [`t${i}`, i % 2 ? "changes" : null]),
      );
      const pruned = parsePanels(many);
      expect(Object.keys(pruned)).toHaveLength(MAX_PANELS);
      expect(Object.keys(pruned)[0]).toBe("t3");
      expect(prunePanels(pruned)).toBe(pruned);
    } finally {
      delete scope.localStorage;
    }
  });

  test("trashing the thread in the Thread tab closes that view, and only that view", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().sessions.length > 2);
    const [a, b] = useApp.getState().sessions;

    peekThread(a!.id);
    expect(useApp.getState().panel).toBe("peek");
    expect(await trashThread(a!.id)).toBe(true);
    let s = useApp.getState();
    expect(s.peekId).toBeNull();
    expect(s.panel).toBeNull();

    // A pane that is not the Thread tab stays open when the peeked thread goes.
    peekThread(b!.id);
    showPanel("changes");
    expect(await trashThread(b!.id)).toBe(true);
    s = useApp.getState();
    expect(s.peekId).toBeNull();
    expect(s.panel).toBe("changes");
  });

  test("settling the thread on screen leaves it for a new thread, with an Undo", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 2);
    const [a, b, c] = useApp.getState().sessions;
    selectThread(a!.id);
    await until(() => isLoaded(useApp.getState().threads[a!.id]) === true);
    setPanel("changes");
    expect(useApp.getState().panel).toBe("changes");

    const saving = settleThread(a!.id);
    expect(useApp.getState().toasts.at(-1)).toMatchObject({
      text: "Settled",
      detail: a!.title,
      persist: false,
    });
    expect(useApp.getState().selectedId).toBeNull();
    await saving;
    let s = useApp.getState();
    expect(s.selectedId).toBeNull();
    expect(s.panel).toBeNull();
    expect(statusOf(s, a!.id)).toBe("done");
    // The new thread starts in the folder of the one that was settled.
    expect(s.projectCwd).toBe(a!.cwd);
    // Undo restores the previous thread while the new composer is untouched.
    const settled = s.toasts.at(-1)!;
    expect(settled.text).toContain("Settled");
    expect(settled.action?.label).toBe("Undo");
    settled.action!.run();
    expect(statusOf(useApp.getState(), a!.id)).toBe("idle");
    expect(useApp.getState().selectedId).toBe(a!.id);
    expect(useApp.getState().panel).toBe("changes");

    // An agent or the engine settling the thread on screen does not move it.
    selectThread(b!.id);
    setPanel("changes");
    await setThreadStatus(b!.id, "done");
    s = useApp.getState();
    expect(s.selectedId).toBe(b!.id);
    expect(s.panel).toBe("changes");
    expect(statusOf(s, b!.id)).toBe("done");

    // Settling a thread in the background with the user's action changes
    // nothing on screen either.
    await settleThread(c!.id);
    s = useApp.getState();
    expect(s.selectedId).toBe(b!.id);
    expect(s.panel).toBe("changes");

    // Opening a thread that is already settled does not send the user away.
    selectThread(a!.id);
    expect(useApp.getState().selectedId).toBe(a!.id);
    expect(useApp.getState().panel).toBe("changes");
  });

  test("an agent settling the thread on screen when asked leaves it for a new thread", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [a, b] = useApp.getState().sessions;
    selectThread(a!.id);
    await until(() => isLoaded(useApp.getState().threads[a!.id]) === true);

    // Another thread settled stays off screen: the one on screen is kept.
    await setThreadStatus(b!.id, "done");
    leaveSettledThreads([b!.id]);
    expect(useApp.getState().selectedId).toBe(a!.id);

    // `update_session` settling the thread on screen ("settle this") closes it.
    await setThreadStatus(a!.id, "done");
    leaveSettledThreads([a!.id]);
    const s = useApp.getState();
    expect(s.selectedId).toBeNull();
    expect(s.projectCwd).toBe(a!.cwd);
  });

  test("a thread settling behind machine settings keeps the machine open", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const id = useApp.getState().sessions[0]!.id;
    selectThread(id);
    await until(() => isLoaded(useApp.getState().threads[id]));
    openMachineSettings("vps");
    await setThreadStatus(id, "done");
    leaveSettledThreads([id]);
    expect(useApp.getState()).toMatchObject({ settings: "machines", settingsMachine: "vps", selectedId: id });
    expect(statusOf(useApp.getState(), id)).toBe("done");
  });

  test("an engine self-settle closes only the thread on screen", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [first, second] = useApp.getState().sessions;
    selectThread(first!.id);
    await until(() => isLoaded(useApp.getState().threads[first!.id]));
    setPanel("changes");

    const selfSettle = (sessionId: string) =>
      handleInbound({
        type: "notification",
        method: Method.sessionUpdate,
        params: {
          sessionId,
          update: {
            sessionUpdate: "session_info_update",
            _meta: { rustcode: { status: "done", statusRevision: 1, selfSettled: true } },
          },
        },
      });
    await selfSettle(second!.id);
    expect(statusOf(useApp.getState(), second!.id)).toBe("done");
    expect(useApp.getState().selectedId).toBe(first!.id);

    const staleList = refreshSessions({ quiet: true });
    await selfSettle(first!.id);
    await staleList;
    const state = useApp.getState();
    expect(state.selectedId).toBeNull();
    expect(state.panel).toBeNull();
    expect(state.projectCwd).toBe(first!.cwd);
    expect(statusOf(state, first!.id)).toBe("done");
  });

  test("settling on the dashboard stays on the dashboard, and its Undo restores every status", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [a, b] = useApp.getState().sessions;
    selectThread(a!.id);
    await until(() => isLoaded(useApp.getState().threads[a!.id]) === true);
    setView({ kind: "dashboard" });
    expect(useApp.getState().view.kind).toBe("dashboard");

    await settleThreads([a!.id, b!.id]);
    let s = useApp.getState();
    expect(s.view.kind).toBe("dashboard");
    expect(s.selectedId).toBe(a!.id);
    expect(statusOf(s, a!.id)).toBe("done");
    expect(statusOf(s, b!.id)).toBe("done");
    const settled = s.toasts.at(-1)!;
    expect(settled.text).toBe("Settled 2 threads");
    settled.action!.run();
    s = useApp.getState();
    expect(statusOf(s, a!.id)).not.toBe("done");
    expect(statusOf(s, b!.id)).not.toBe("done");
    expect(s.view.kind).toBe("dashboard");
  });

  test("settling keeps drafts and the turn that is still running", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const a = useApp.getState().sessions[0]!;
    selectThread(a.id);
    await until(() => isLoaded(useApp.getState().threads[a.id]) === true);
    setDraft(a.id, "half-written reply");
    setDraft("new", "the next idea");
    updateThread(a.id, (t) => ({ ...t, turn: { kind: "user" as const, startedAt: Date.now() } }));

    await settleThread(a.id);
    const s = useApp.getState();
    expect(s.selectedId).toBeNull();
    expect(s.drafts[a.id]).toBe("half-written reply");
    expect(s.drafts.new).toBe("the next idea");
    expect(isRunning(s.threads[a.id])).toBe(true);
  });

  test("snoozing the thread on screen leaves it for a new thread in its folder", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [a, b] = useApp.getState().sessions;
    selectThread(a!.id);
    await until(() => isLoaded(useApp.getState().threads[a!.id]) === true);
    setPanel("changes");

    await snoozeThread(a!.id, Date.now() + 3_600_000);
    let s = useApp.getState();
    expect(a!.id in s.snoozed).toBe(true);
    expect(s.selectedId).toBeNull();
    expect(s.panel).toBeNull();
    // The new thread starts in the folder of the one that was snoozed.
    expect(s.projectCwd).toBe(a!.cwd);

    // Waking it, on the thread the user has opened since, does not send them away.
    selectThread(b!.id);
    await snoozeThread(a!.id, null);
    s = useApp.getState();
    expect(a!.id in s.snoozed).toBe(false);
    expect(s.selectedId).toBe(b!.id);
  });

  test("snoozing another thread, or one an agent snoozes, leaves the screen alone", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [a, b] = useApp.getState().sessions;
    selectThread(b!.id);
    await until(() => isLoaded(useApp.getState().threads[b!.id]) === true);
    setPanel("changes");

    await snoozeThread(a!.id, Date.now() + 3_600_000);
    let s = useApp.getState();
    expect(a!.id in s.snoozed).toBe(true);
    expect(s.selectedId).toBe(b!.id);
    expect(s.panel).toBe("changes");

    // An agent's `update_session` writes the time and stays put, as an agent's
    // settle does.
    await setSnoozed(b!.id, Date.now() + 3_600_000);
    s = useApp.getState();
    expect(b!.id in s.snoozed).toBe(true);
    expect(s.selectedId).toBe(b!.id);
    expect(s.panel).toBe("changes");

    // A page view has no new-thread screen, so snoozing there stays on that page.
    selectThread(a!.id);
    setView({ kind: "dashboard" });
    await snoozeThread(a!.id, Date.now() + 3_600_000);
    s = useApp.getState();
    expect(s.view.kind).toBe("dashboard");
    expect(s.selectedId).toBe(a!.id);
  });

  test("the new-thread screen has no panel, and neither does the thread it starts", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    selectThread(useApp.getState().sessions[0]!.id);
    startNewThread();
    expect(useApp.getState().panel).toBeNull();

    await submit("hello there");
    await until(() => !!selected());
    // A thread never seen opens closed: nothing opens the panel on its own.
    expect(useApp.getState().panel).toBeNull();
  });
});
