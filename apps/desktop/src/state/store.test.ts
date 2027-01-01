import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type JsonObject, RpcError } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import { harnessPlanKey, parsePlans, type UsagePlan } from "../acp/rustcode";
import type { Transport, TransportEvent } from "../acp/transport";
import { type HarnessModel, type HarnessSnapshot, Method } from "../acp/types";
import { branchesOf, originOf } from "./branches";
import { emptyExtras } from "./compose";
import { sessionsListed } from "./engine";
import { preferredDefault, rememberedEffort } from "./harness";
import { answerOrchestration, linksFinished, resolveGrant, threadTurnEnded } from "./host";
import { listHarnessesOn } from "./hostMachines";
import { deriveInbox } from "./inbox";
import { badgeCount } from "./notify";
import { emptyBook, type Link } from "./orchestration";
import { projectEntry, relocateProjectEntries, updateProjectEntry } from "./projectBook";
import { adoptedSetupDrafts, composerKey } from "./setupDrafts";
import {
  type AppState,
  addHarnessAccount,
  advertisedCommands,
  answerPermission,
  type CachedPlan,
  cancel,
  clearPermissionModes,
  commitPlansAnswer,
  connect,
  createSession,
  dismissPendingSetup,
  effortMemory,
  ensureHarnessModels,
  errorText,
  forgetPlans,
  forkThread,
  hasOwnPermissionMode,
  inheritedModeOf,
  isRepairableOpenError,
  localChoices,
  markFinished,
  mergePlans,
  newThreadChoice,
  onlyCachedPlan,
  onSessionActivity,
  openSideChat,
  openThread,
  PLAN_CACHE_MAX_AGE_MS,
  PLAN_CACHE_POLL_MS,
  PLAN_STALE_MARGIN_MS,
  permissionModeOf,
  pickNewThreadAccountOn,
  pickNewThreadChoice,
  planCacheStale,
  planIsStale,
  planKeyFor,
  planNow,
  plansToCache,
  projectThreadChoice,
  prunePlans,
  quoteMessage,
  refreshHarnesses,
  refreshSessions,
  request,
  resetForTests,
  retryPendingSetup,
  runPrompt,
  selectThread,
  sendSideChatToParent,
  setArchived,
  setConfigOption,
  setDefaultHarness,
  setDefaultPermissionMode,
  setDraft,
  setExtras,
  setNewThreadChoice,
  setOrchestration,
  setPanel,
  setPermissionMode,
  setProjectCwd,
  setProjectPermissionMode,
  setSectionOrder,
  setSnoozed,
  setThreadStatus,
  shownPlan,
  snoozeThread,
  snoozeWakeEvent,
  startNewThread,
  submit,
  switchNewThreadHarness,
  trashThread,
  updateThread,
  useApp,
  wakeSnoozed,
  windowNow,
} from "./store";
import { HeldSessionLoadTransport, selected, testStorage, until } from "./store.testkit";
import { emptyThread, isLoaded, isRunning, openError } from "./thread";
import { type DelegatedThread, topLevel } from "./topLevel";

beforeEach(() => resetForTests());

describe("a thread that sleeps through its work", () => {
  /** A thread loaded in the background (not on screen), and how a test sees the toasts it causes. */
  const background = async () => {
    // `resetForTests` keeps the unread marks, as other suites rely on: this one starts without them.
    useApp.setState({ finished: {}, failed: {} });
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [a, b] = useApp.getState().sessions;
    await openThread(a!.id);
    await until(() => isLoaded(useApp.getState().threads[a!.id]) === true);
    return { a: a!, b: b! };
  };
  const toastIds = () => new Set(useApp.getState().toasts.map((t) => t.id));
  const toastsSince = (seen: ReadonlySet<string>) => useApp.getState().toasts.filter((t) => !seen.has(t.id));
  /** The inbox's rows, as the sidebar and the view read them from this state. */
  const inboxOf = (s: AppState) =>
    deriveInbox({
      sessions: s.sessions,
      threads: s.threads,
      failed: s.failed,
      links: s.links.links,
      archived: s.archived,
      dismissed: s.inboxDismissed,
      snoozed: s.snoozed,
    });

  test("a turn that fails while the thread sleeps neither wakes it nor says so", async () => {
    const { a } = await background();
    const seen = toastIds();
    // The turn starts first, so the snooze is the user's wish about a thread already at work.
    const running = runPrompt(a.id, "fail this turn");
    await snoozeThread(a.id, Date.now() + 3_600_000);
    await running;
    const s = useApp.getState();
    expect(a.id in s.snoozed).toBe(true);
    expect(toastsSince(seen)).toEqual([]);
    // The failure is kept: the row reads Failed when the snooze is over.
    expect(a.id in s.failed).toBe(true);
    // Nothing counts it while it sleeps: no Dock badge, no row in Needs you.
    expect(badgeCount(s)).toBe(0);
    expect(inboxOf(s).some((item) => item.threadId === a.id)).toBe(false);
    // Its time up: the row is back in the inbox, the badge counts it, and one thing is said.
    wakeSnoozed(Date.now() + 3_600_001);
    const woken = useApp.getState();
    expect(woken.snoozed).toEqual({});
    expect(badgeCount(woken)).toBe(1);
    expect(inboxOf(woken).some((item) => item.kind === "failed" && item.threadId === a.id)).toBe(true);
    expect(snoozeWakeEvent(a.id)).toMatchObject({ threadId: a.id, kind: "failed" });
  });

  test("a request that waits on a sleeping thread waits there", async () => {
    const { a } = await background();
    const seen = toastIds();
    const running = runPrompt(a.id, "ask me a question");
    await snoozeThread(a.id, Date.now() + 3_600_000);
    await until(() => (useApp.getState().threads[a.id]?.permissions.length ?? 0) > 0);
    const s = useApp.getState();
    expect(a.id in s.snoozed).toBe(true);
    expect(toastsSince(seen)).toEqual([]);
    // Nothing answers it for the user, and the turn stays held by the question.
    const question = s.threads[a.id]!.permissions[0]!;
    expect(question.question?.text).toBe("Which test runner should I use?");
    expect(isRunning(s.threads[a.id])).toBe(true);
    // The request is not a row in Needs you, nor a thread the Dock counts, until the snooze ends.
    expect(inboxOf(s).some((item) => item.threadId === a.id)).toBe(false);
    expect(badgeCount(s)).toBe(0);
    // Stopping it answers the question as cancelled, which ends the turn this test left running.
    await cancel(a.id);
    await running;
  });

  test("a turn the app starts on a sleeping thread does not bring it back", async () => {
    const { a } = await background();
    const seen = toastIds();
    await setSnoozed(a.id, Date.now() + 3_600_000);
    // A turn the app starts after a restart is not the user writing in the thread.
    await runPrompt(a.id, "fail this turn", undefined, { automatic: true });
    const s = useApp.getState();
    expect(a.id in s.snoozed).toBe(true);
    expect(toastsSince(seen)).toEqual([]);
  });

  test("a message the user writes into a working sleeper brings it back at once", async () => {
    const { a } = await background();
    selectThread(a.id);
    // Long enough that the turn is still running when the message arrives: it waits in the queue.
    const running = runPrompt(a.id, "keep working");
    await until(() => isRunning(useApp.getState().threads[a.id]) === true);
    await setSnoozed(a.id, Date.now() + 3_600_000);
    expect(await submit("one more thing")).toBe(true);
    const s = useApp.getState();
    // The write is the user asking for it, so it does not wait for the queued row's turn.
    expect(a.id in s.snoozed).toBe(false);
    expect(s.threads[a.id]?.queue.length).toBe(1);
    await cancel(a.id);
    await running;
    // The row this test left behind is not the next one's to start from storage.
    updateThread(a.id, (t) => ({ ...t, queue: [] }));
  });

  test("a message queued behind a turn the engine woke starts when that turn ends", async () => {
    const { a } = await background();
    onSessionActivity({ sessionId: a.id, state: "running" });
    expect(isRunning(useApp.getState().threads[a.id])).toBe(true);
    updateThread(a.id, (t) => ({
      ...t,
      queue: [{ id: "after-wake", text: "how fast is it", queuedAt: Date.now() }],
    }));
    onSessionActivity({ sessionId: a.id, state: "idle" });
    await until(
      () =>
        useApp
          .getState()
          .threads[a.id]?.items.some((item) => item.kind === "user" && item.text === "how fast is it") ??
        false,
    );
    expect(useApp.getState().threads[a.id]?.queue).toEqual([]);
    await cancel(a.id);
  });

  test("the next message of the queue is not a new send, and lets it sleep", async () => {
    const { a } = await background();
    const seen = toastIds();
    await setSnoozed(a.id, Date.now() + 3_600_000);
    // Exactly what starting the row behind a finished turn passes: typed earlier, not now.
    await runPrompt(a.id, "fail this turn", undefined, { queued: true });
    expect(a.id in useApp.getState().snoozed).toBe(true);
    expect(toastsSince(seen)).toEqual([]);
  });

  test("a sleeping thread with nothing to say comes back quietly", async () => {
    const { a } = await background();
    const seen = toastIds();
    await setSnoozed(a.id, Date.now() - 1);
    wakeSnoozed();
    const s = useApp.getState();
    expect(a.id in s.snoozed).toBe(false);
    // Nothing happened while it slept: no unread mark is invented for it.
    expect(a.id in s.finished).toBe(false);
    expect(a.id in s.failed).toBe(false);
    expect(toastsSince(seen)).toEqual([]);
  });

  test("a sleeping thread that finished comes back done, and waking twice says it once", async () => {
    const { a } = await background();
    const seen = toastIds();
    await setSnoozed(a.id, Date.now() - 1);
    markFinished(a.id);
    wakeSnoozed();
    let s = useApp.getState();
    expect(a.id in s.snoozed).toBe(false);
    expect(a.id in s.finished).toBe(true);
    expect(toastsSince(seen)).toEqual([]);
    // One thing to say now it is back: the finish it slept through.
    expect(snoozeWakeEvent(a.id)).toMatchObject({ threadId: a.id, kind: "finished" });
    // Its time has come and gone: a second pass says nothing again.
    wakeSnoozed();
    s = useApp.getState();
    expect(a.id in s.snoozed).toBe(false);
  });

  test("opening a sleeping thread is the user's call, and only opening it", async () => {
    const { a } = await background();
    await setSnoozed(a.id, Date.now() + 3_600_000);
    selectThread(a.id);
    const s = useApp.getState();
    expect(s.selectedId).toBe(a.id);
    expect(isLoaded(s.threads[a.id])).toBe(true);
    expect(a.id in s.snoozed).toBe(true);
  });
});

test("list_harnesses on a paired machine lists every harness and reports the caller", async () => {
  await connect(new MockTransport({ delayMs: 0 }));
  await until(() => useApp.getState().harnesses !== null);
  const snapshot = useApp.getState().harnesses!;
  const machine = { host: "gw-test", id: "gw-test", name: "Paired machine", platform: "linux" };
  const caller = {
    id: "gw-test/caller",
    title: "Caller",
    folder: "/project",
    running: true,
    harness: "claude-code",
  };
  const harnesses = ["codex", "claude-code"].map((id) => ({
    ...snapshot.harnesses.find((h) => h.id === id)!,
    enabled: true,
    auth: "ok" as const,
    models:
      id === "codex"
        ? [{ id: "gpt-5.5", name: "GPT-5.5", efforts: [] }]
        : [{ id: "opus-5.5", name: "Opus 5.5", efforts: [] }],
  }));
  useApp.setState({
    remoteHarnesses: {
      [machine.host]: {
        ...snapshot,
        default: { harness: "codex", model: "gpt-5.5", effort: null },
        harnesses,
      },
    },
  });

  const all = await listHarnessesOn(machine, caller, {});
  expect(all.current).toEqual({ harness: "claude-code" });
  expect(all.harnesses).toMatchObject([{ id: "codex" }, { id: "claude-code" }]);

  const filtered = await listHarnessesOn(machine, caller, { model: "opus" });
  expect(filtered.harnesses).toMatchObject([
    { id: "codex", models: [], filter: "no model matches; pass a shorter substring" },
    { id: "claude-code", models: [{ id: "opus-5.5" }] },
  ]);
});

describe("list_harnesses on a harness with hundreds of models", () => {
  type Listed = {
    id: string;
    efforts?: string[];
    omitted_models?: number;
    filter?: string;
    models?: { id: string; name: string; efforts?: string[] }[];
  };

  /** `count` models named `vendor/m00`, `Model 00`, … as an 800-model harness has. */
  const many = (count: number, efforts = ["low", "medium"]): HarnessModel[] =>
    Array.from({ length: count }, (_, i) => {
      const n = String(i).padStart(2, "0");
      return { id: `vendor/m${n}`, name: `Model ${n}`, efforts, default_effort: efforts[0] };
    });

  /** The mock snapshot with `codex` listing `models`, its new-thread choice `configured`. */
  const withModels = (models: HarnessModel[], configured: string | null = null) => {
    const snapshot = useApp.getState().harnesses as HarnessSnapshot;
    useApp.setState({
      harnesses: {
        ...snapshot,
        // No harness is left empty: a listing would otherwise be asked for, and
        // its answer replaces the snapshot under this test.
        harnesses: snapshot.harnesses.map((h) =>
          h.id === "codex"
            ? { ...h, models, last: configured ? { model: configured, effort: null } : null }
            : h.models.length
              ? h
              : { ...h, models: [{ id: "only", name: "Only", efforts: [] }] },
        ),
      },
    });
  };

  /** This project's threads: `caller` and one thread per model it lists as recently used. */
  const usedModels = (caller: string, used: { model: string; at: number }[]) => {
    const first = useApp.getState().sessions.find((t) => t.id === caller)!;
    useApp.setState({
      sessions: [
        first,
        ...used.map((u) => ({
          ...first,
          id: `used-${u.model}`,
          harness: "codex",
          model: u.model,
          updatedAt: u.at,
        })),
      ],
    });
  };

  /** The `codex` entry of one `list_harnesses` answer, by the args it was asked with. */
  const listed = async (caller: string, args: JsonObject = {}) => {
    const answer = await answerOrchestration({ sessionId: caller, tool: "list_harnesses", args });
    return answer.harnesses as Listed[];
  };

  const ready = async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    return useApp.getState().sessions[0]!.id;
  };

  test("leads with the model a new thread starts on and the ones in use, and caps the rest", async () => {
    const caller = await ready();
    withModels(many(20), "vendor/m09");
    // m03 is newer than m05, so it comes first among the ones in use.
    usedModels(caller, [
      { model: "vendor/m03", at: 3_000 },
      { model: "vendor/m05", at: 2_000 },
    ]);
    const codex = (await listed(caller)).find((h) => h.id === "codex")!;
    expect(codex.models!.map((m) => m.id).slice(0, 5)).toEqual([
      "vendor/m09",
      "vendor/m03",
      "vendor/m05",
      "vendor/m00",
      "vendor/m01",
    ]);
    // Twelve is what an agent's context pays for; the rest is a count and a way in.
    expect(codex.models).toHaveLength(12);
    expect(codex.omitted_models).toBe(8);
    expect(codex.filter).toBe("pass model to search the omitted ones");
  });

  test("hoists efforts every listed model shares onto the harness, once", async () => {
    const caller = await ready();
    withModels(many(5));
    const codex = (await listed(caller)).find((h) => h.id === "codex")!;
    expect(codex.efforts).toEqual(["low", "medium"]);
    expect(codex.models!.every((m) => m.efforts === undefined)).toBe(true);
    // A model list that differs keeps its efforts per model, and says nothing on the harness.
    withModels([
      { id: "vendor/a", name: "A", efforts: ["low"] },
      { id: "vendor/b", name: "B", efforts: ["high"] },
    ]);
    const mixed = (await listed(caller)).find((h) => h.id === "codex")!;
    expect(mixed.efforts).toBeUndefined();
    expect(mixed.models).toEqual([
      { id: "vendor/a", name: "A", efforts: ["low"] },
      { id: "vendor/b", name: "B", efforts: ["high"] },
    ]);
  });

  test("a model filter matches an id or a name, ignores case, and lists every match", async () => {
    const caller = await ready();
    withModels(many(120));
    const byId = (await listed(caller, { harness: "codex", model: "m11" })).find((h) => h.id === "codex")!;
    expect(byId.models!.map((m) => m.id)).toEqual([
      "vendor/m11",
      "vendor/m110",
      "vendor/m111",
      "vendor/m112",
      "vendor/m113",
      "vendor/m114",
      "vendor/m115",
      "vendor/m116",
      "vendor/m117",
      "vendor/m118",
      "vendor/m119",
    ]);
    // Case-insensitive, and a name match counts too.
    const byName = (await listed(caller, { harness: "codex", model: "MODEL 07" })).find(
      (h) => h.id === "codex",
    )!;
    expect(byName.models!.map((m) => m.id)).toEqual(["vendor/m07"]);
    // Every match, still bounded, and the rest is a count a second pass can reach.
    const broad = (await listed(caller, { harness: "codex", model: "m" })).find((h) => h.id === "codex")!;
    expect(broad.models).toHaveLength(50);
    expect(broad.omitted_models).toBe(70);
    expect(broad.filter).toBe("pass model to search the omitted ones");
    // A filter that matches nothing says so, rather than answering an empty list.
    const none = (await listed(caller, { harness: "codex", model: "nope" })).find((h) => h.id === "codex")!;
    expect(none.models).toEqual([]);
    expect(none.omitted_models).toBeUndefined();
    expect(none.filter).toBe("no model matches; pass a shorter substring");
  });

  test("a harness filter answers that harness alone, and a wrong one names the ones there are", async () => {
    const caller = await ready();
    withModels(many(3));
    expect((await listed(caller, { harness: "codex" })).map((h) => h.id)).toEqual(["codex"]);
    // A display name is as good as an id.
    expect((await listed(caller, { harness: "Codex" })).map((h) => h.id)).toEqual(["codex"]);
    const refused = await answerOrchestration({
      sessionId: caller,
      tool: "list_harnesses",
      args: { harness: "nope" },
    });
    const said = (refused.error as { message?: string } | undefined)?.message ?? "";
    expect(said).toContain("no harness “nope”");
    expect(said).toContain("codex");
  });

  test("a display name two harnesses share is refused, and an id decides", async () => {
    const caller = await ready();
    withModels(many(3));
    // Two harnesses the user wrote by hand, with one display name between them.
    const snapshot = useApp.getState().harnesses as HarnessSnapshot;
    const codex = snapshot.harnesses.find((h) => h.id === "codex")!;
    useApp.setState({
      harnesses: {
        ...snapshot,
        harnesses: [
          ...snapshot.harnesses,
          { ...codex, id: "twin-a", name: "Twin", known: false },
          { ...codex, id: "twin-b", name: "Twin", known: false },
        ],
      },
    });
    const refused = await answerOrchestration({
      sessionId: caller,
      tool: "list_harnesses",
      args: { harness: "Twin" },
    });
    const said = (refused.error as { message?: string } | undefined)?.message ?? "";
    expect(said).toContain("names 2 harnesses");
    expect(said).toContain("twin-a, twin-b");
    // The id is exact, so it answers that one alone.
    expect((await listed(caller, { harness: "twin-b" })).map((h) => h.id)).toEqual(["twin-b"]);
  });

  test("never leads with a model the harness does not list", async () => {
    const caller = await ready();
    // Remembered from an engine that listed it, but this listing no longer has it.
    withModels(many(4), "vendor/gone");
    const codex = (await listed(caller)).find((h) => h.id === "codex")!;
    expect(codex.models!.map((m) => m.id)).toEqual(["vendor/m00", "vendor/m01", "vendor/m02", "vendor/m03"]);
  });
});

describe("the sidebar's arrangement", () => {
  const stored = (storage: { data: Map<string, string> }) =>
    JSON.parse(storage.data.get("rustcode.sidebarOrder") ?? "null");

  test("trashing a thread drops it from every section, in memory and in storage", async () => {
    const storage = testStorage();
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
      const [a, b] = useApp.getState().sessions;
      setSectionOrder("pinned", [a!.id, b!.id]);
      setSectionOrder("threads", [b!.id, a!.id]);
      expect(stored(storage)).toEqual({ pinned: [a!.id, b!.id], threads: [b!.id, a!.id] });

      expect(await trashThread(a!.id)).toBe(true);
      const kept = { pinned: [b!.id], threads: [b!.id] };
      expect(useApp.getState().sidebarOrder).toEqual(kept);
      expect(stored(storage)).toEqual(kept);
    } finally {
      storage.done();
    }
  });

  test("the engine's list forgets the threads it no longer carries, and keeps the rest", async () => {
    const storage = testStorage();
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
      const [a, b] = useApp.getState().sessions;
      // One thread the engine lists, one it does not (trashed from another app, or before this
      // field existed): the listed one keeps its place and the other stops taking one up.
      setSectionOrder("threads", [a!.id, "mock-thread-gone"]);
      setSectionOrder("pinned", ["mock-thread-gone", b!.id]);

      await refreshSessions();
      const kept = { threads: [a!.id], pinned: [b!.id] };
      expect(useApp.getState().sidebarOrder).toEqual(kept);
      expect(stored(storage)).toEqual(kept);

      // Nothing to forget: the stored value is left exactly as it was.
      const written = storage.data.get("rustcode.sidebarOrder");
      await refreshSessions();
      expect(storage.data.get("rustcode.sidebarOrder")).toBe(written);
    } finally {
      storage.done();
    }
  });
});

describe("model picker", () => {
  test("a new thread on an external harness lists its models once asked", async () => {
    const { pickerModels } = await import("../ui/ModelPicker");
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    const codex = () => useApp.getState().harnesses!.harnesses.find((h) => h.id === "codex")!;
    const choice = { harness: "codex", model: null, effort: null };
    // `_rustcode/harnesses` leaves an external harness's models empty until asked.
    expect(pickerModels(undefined, codex(), choice, []).models).toEqual([]);
    await ensureHarnessModels("codex");
    const picked = pickerModels(undefined, codex(), choice, []);
    expect(picked.models.length).toBeGreaterThan(0);
    expect(picked.model).toBe(picked.models[0]!.value);
    expect(picked.efforts.length).toBeGreaterThan(1);
  });

  test("an existing thread offers its config options", async () => {
    const { pickerModels } = await import("../ui/ModelPicker");
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    selectThread("mock-thread-attempts");
    await until(() => isLoaded(selected()) === true);
    const picked = pickerModels(
      selected(),
      undefined,
      { harness: "rustcode", model: null, effort: null },
      [],
    );
    expect(picked.models.length).toBeGreaterThan(1);
    expect(picked.model).toBeTruthy();
    expect(picked.efforts.length).toBeGreaterThan(1);
  });
});

describe("model memory per harness (#2797, #2798)", () => {
  test("switching harness in the new-thread picker restores each one's last model and effort", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    expect(useApp.getState().harnesses?.remembers).toBe(true);
    await ensureHarnessModels("codex");
    pickNewThreadChoice({ harness: "codex", model: "gpt-6-astra", effort: "high" });
    switchNewThreadHarness("rustcode");
    expect(useApp.getState().newThread?.harness).toBe("rustcode");
    switchNewThreadHarness("codex");
    expect(useApp.getState().newThread).toEqual({ harness: "codex", model: "gpt-6-astra", effort: "high" });
    // The engine kept it: a fresh snapshot (as after a restart) carries it.
    const snapshot = await refreshHarnesses();
    expect(snapshot?.harnesses.find((h) => h.id === "codex")?.last).toEqual({
      model: "gpt-6-astra",
      effort: "high",
    });
    // A new thread on it starts there.
    setProjectCwd("/tmp/project");
    const done = submit("yolo hello");
    await until(() => selected() !== undefined);
    expect(selected()!.harness?.id).toBe("codex");
    expect(selected()!.configOptions.find((o) => o.id === "model")?.current).toBe("gpt-6-astra");
    await done;
  });

  test("a restored external thread asks for its harness's models and offers them", async () => {
    const { pickerModels } = await import("../ui/ModelPicker");
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    selectThread("mock-thread-2");
    await until(() => isLoaded(selected()) === true);
    expect(selected()!.harness?.id).toBe("codex");
    expect(selected()!.configOptions.find((o) => o.id === "model")?.choices).toHaveLength(1);
    const codex = () => useApp.getState().harnesses!.harnesses.find((h) => h.id === "codex")!;
    await until(() => codex().models.length > 0);
    const picked = pickerModels(selected(), codex(), { harness: "codex", model: null, effort: null }, []);
    expect(picked.models.map((m) => m.value)).toEqual(["gpt-6-luna", "gpt-6-astra"]);
    expect(picked.model).toBe("gpt-6-luna");
    expect(picked.efforts).toEqual(["low", "medium", "high"]);
    expect(picked.effort).toBe("medium");
  });

  test("a failed model listing is asked again, not cached", async () => {
    const transport = new MockTransport({ delayMs: 0 });
    let asked = 0;
    const send = transport.send.bind(transport);
    transport.send = (line: string) => {
      if (line.includes("_rustcode/harnesses/models")) asked++;
      return send(line);
    };
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    // Claude Code needs a sign-in in the mock: the listing fails.
    await ensureHarnessModels("claude-code");
    await ensureHarnessModels("claude-code");
    expect(asked).toBe(2);
  });

  test("the new-thread slider starts on the model's default effort", async () => {
    const { pickerModels } = await import("../ui/ModelPicker");
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    const rustcode = useApp.getState().harnesses!.harnesses.find((h) => h.id === "rustcode")!;
    const picked = pickerModels(undefined, rustcode, { harness: "rustcode", model: null, effort: null }, []);
    expect(picked.efforts.length).toBeGreaterThan(1);
    expect(picked.effort).toBe("medium");
  });
});

describe("effort memory per model", () => {
  test("each model keeps its own level, in one record a harness's logins share", async () => {
    const storage = testStorage();
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
      await ensureHarnessModels("codex");
      pickNewThreadChoice({ harness: "codex", model: "gpt-6-luna", effort: "low" });
      pickNewThreadChoice({ harness: "codex", model: "gpt-6-astra", effort: "high" });
      expect(effortMemory()).toEqual({ codex: { "gpt-6-luna": "low", "gpt-6-astra": "high" } });
      // Each model answers with its own level, never the last one picked.
      expect(rememberedEffort(effortMemory(), "codex", "gpt-6-luna")).toBe("low");
      expect(rememberedEffort(effortMemory(), "codex", "gpt-6-astra")).toBe("high");
      // Another login of the same harness reads the same memory, and does not reset the choice.
      await addHarnessAccount("codex", "work", "Work");
      pickNewThreadAccountOn("codex", "work");
      expect(newThreadChoice(useApp.getState())).toEqual({
        harness: "codex",
        model: "gpt-6-astra",
        effort: "high",
      });
      expect(effortMemory()).toEqual({ codex: { "gpt-6-luna": "low", "gpt-6-astra": "high" } });
      // One entry per harness, keyed only by the model: no login in the stored shape.
      const kept = JSON.parse(storage.data.get("rustcode.harnessChoices") ?? "{}");
      expect(kept).toEqual({
        codex: { model: null, effort: null, efforts: { "gpt-6-luna": "low", "gpt-6-astra": "high" } },
      });
    } finally {
      storage.done();
    }
  });

  test("an old stored choice keeps its model and effort, then grows the per-model memory", async () => {
    // The shape before per-model memory: a model and one effort, no `efforts` map.
    const storage = testStorage({
      "rustcode.harnessChoices": JSON.stringify({ codex: { model: "gpt-6-astra", effort: "high" } }),
    });
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
      expect(localChoices()).toEqual({ codex: { model: "gpt-6-astra", effort: "high" } });
      await ensureHarnessModels("codex");
      pickNewThreadChoice({ harness: "codex", model: "gpt-6-luna", effort: "low" });
      const kept = JSON.parse(storage.data.get("rustcode.harnessChoices") ?? "{}");
      expect(kept.codex).toEqual({
        model: "gpt-6-astra",
        effort: "high",
        efforts: { "gpt-6-luna": "low" },
      });
    } finally {
      storage.done();
    }
  });

  test("junk in storage is dropped instead of crashing the picker", async () => {
    const storage = testStorage({
      "rustcode.harnessChoices": JSON.stringify({
        codex: { model: 42, effort: true, efforts: { "gpt-6-luna": 7, "gpt-6-astra": "high" } },
        claude: "not an object",
      }),
    });
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
      expect(localChoices()).toEqual({
        codex: { model: null, effort: null, efforts: { "gpt-6-astra": "high" } },
      });
    } finally {
      storage.done();
    }
  });

  test("the new-thread picker keeps its choice across a visit to another thread", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    await ensureHarnessModels("codex");
    pickNewThreadChoice({ harness: "codex", model: "gpt-6-luna", effort: "high" });
    pickNewThreadAccountOn("codex", "paral");
    // Open an existing thread, then come back to the new-thread screen.
    selectThread(useApp.getState().sessions[0]!.id);
    await until(() => isLoaded(selected()) === true);
    startNewThread();
    let s = useApp.getState();
    expect(s.selectedId).toBeNull();
    expect(s.newThread).toEqual({ harness: "codex", model: "gpt-6-luna", effort: "high" });
    expect(s.newThreadAccount).toBe("paral");
    // Starting a thread from it keeps the draft too, for the next new thread.
    setProjectCwd("/tmp/project");
    expect(await submit("hello there")).toBe(true);
    expect(useApp.getState().selectedId).not.toBeNull();
    startNewThread();
    s = useApp.getState();
    expect(s.newThread).toEqual({ harness: "codex", model: "gpt-6-luna", effort: "high" });
    expect(s.newThreadAccount).toBe("paral");
  });
});

describe("the choice a new thread starts on", () => {
  test("a kept draft on a harness that cannot run falls back to the first-run default", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    const snapshot = useApp.getState().harnesses!;
    // Gemini CLI is not installed in the mock; the draft the screen kept names it anyway.
    setNewThreadChoice({ harness: "gemini", model: null, effort: null });
    const choice = newThreadChoice(useApp.getState());
    expect(choice).toEqual(preferredDefault(snapshot));
    // Not Gemini, and not `restoreChoice`'s hardcoded built-in fallback either.
    expect(choice?.harness).toBe("claude-code");
  });

  test("a kept draft on a harness that is gone falls back the same way", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    setNewThreadChoice({ harness: "ghost-harness", model: "m", effort: "high" });
    expect(newThreadChoice(useApp.getState())).toEqual(preferredDefault(useApp.getState().harnesses!));
  });

  test("a draft on a harness that can run is normalized to the model and level it lists", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    await ensureHarnessModels("codex");
    // A model and a level the harness no longer lists: the picker's own normalization, on read.
    setNewThreadChoice({ harness: "codex", model: "gpt-6-gone", effort: "turbo" });
    expect(newThreadChoice(useApp.getState())).toEqual({
      harness: "codex",
      model: "gpt-6-luna",
      effort: "medium",
    });
    // A draft that still fits is left exactly as it was picked.
    setNewThreadChoice({ harness: "codex", model: "gpt-6-astra", effort: "high" });
    expect(newThreadChoice(useApp.getState())).toEqual({
      harness: "codex",
      model: "gpt-6-astra",
      effort: "high",
    });
  });

  test("a new Settings default drops the draft, so the screen shows the default", async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && !!useApp.getState().harnesses);
    await ensureHarnessModels("codex");
    setNewThreadChoice({ harness: "rustcode", model: "chatgpt/gpt-6-luna", effort: "low" });
    await setDefaultHarness({ harness: "codex", model: "gpt-6-astra", effort: "high" });
    expect(useApp.getState().newThread).toBeNull();
    expect(newThreadChoice(useApp.getState())).toEqual({
      harness: "codex",
      model: "gpt-6-astra",
      effort: "high",
    });
  });

  test("an agent's configure_session writes no effort memory, a person's pick does", async () => {
    const storage = testStorage();
    try {
      await connect(new MockTransport({ delayMs: 0 }));
      await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
      await ensureHarnessModels("codex");
      // The user's own pick in the new-thread screen.
      pickNewThreadChoice({ harness: "codex", model: "gpt-6-luna", effort: "low" });
      expect(effortMemory()).toEqual({ codex: { "gpt-6-luna": "low" } });
      // An agent reconfigures an open Codex thread's effort (the mock's second thread).
      const id = "mock-thread-2";
      selectThread(id);
      await until(() => isLoaded(selected()) === true && !!selected()?.configOptions.length);
      const answer = await answerOrchestration({
        sessionId: id,
        tool: "configure_session",
        args: { effort: "high" },
      });
      expect(answer.error).toBeUndefined();
      expect(selected()!.configOptions.find((o) => o.id === "effort")?.current).toBe("high");
      // The agent's change is the thread's, never the memory the picker reads back.
      expect(effortMemory()).toEqual({ codex: { "gpt-6-luna": "low" } });
      // A level the user picks in the thread is remembered for that model, as before.
      await setConfigOption(id, "effort", "medium");
      expect(rememberedEffort(effortMemory(), "codex", "gpt-6-luna")).toBe("medium");
    } finally {
      storage.done();
    }
  });
});

describe("toasts", () => {
  test("the newest three show, a repeat refreshes one, an id replaces in place", async () => {
    const { toast, dismissToast, clearToasts } = await import("./store");
    clearToasts();
    toast("Copied", "success");
    const shown = useApp.getState().toasts[0]!;
    toast("Copied", "success");
    expect(useApp.getState().toasts.length).toBe(1);
    expect(useApp.getState().toasts[0]!.id).toBe(shown.id);
    expect(useApp.getState().toasts[0]!.persist).toBe(false);
    expect(useApp.getState().toasts[0]!.expiresAt).toBeGreaterThan(Date.now());
    toast("Could not save", "error");
    expect(useApp.getState().toasts[0]!.persist).toBe(false);
    // A burst keeps the newest three, newest first.
    for (let i = 0; i < 50; i++) toast(`Failed ${i}`, "error");
    expect(useApp.getState().toasts.length).toBe(3);
    expect(useApp.getState().toasts.map((t) => t.text)).toEqual(["Failed 49", "Failed 48", "Failed 47"]);
    toast("Starting the server…", "info", { id: "engine", persist: true, progress: 0.2 });
    toast("The server stopped.", "error", { id: "engine", action: { label: "Restart", run: () => {} } });
    const engine = useApp.getState().toasts.filter((t) => t.id === "engine");
    expect(engine.length).toBe(1);
    expect(engine[0]!.text).toBe("The server stopped.");
    expect(engine[0]!.action?.label).toBe("Restart");
    // Replacing a toast that is fading out keeps the new one.
    dismissToast("engine");
    toast("The engine restarted", "success", { id: "engine" });
    await new Promise((r) => setTimeout(r, 160));
    expect(useApp.getState().toasts.find((t) => t.id === "engine")?.text).toBe("The engine restarted");
  });

  test("pause stops every clock and resume keeps what was left", async () => {
    const { toast, setToastsPaused, clearToasts } = await import("./store");
    clearToasts();
    toast("A notice", "info");
    const before = useApp.getState().toasts[0]!.expiresAt!;
    setToastsPaused(true);
    expect(useApp.getState().toasts[0]!.expiresAt).toBeNull();
    expect(useApp.getState().toasts[0]!.remainingMs).toBeGreaterThan(0);
    expect(useApp.getState().toasts[0]!.remainingMs).toBeLessThanOrEqual(before - Date.now() + 50);
    setToastsPaused(false);
    expect(useApp.getState().toasts[0]!.expiresAt).not.toBeNull();
    clearToasts();
    setToastsPaused(false);
  });
});

describe("which thread endings are announced", () => {
  const live = (id: string, over: Partial<ReturnType<typeof emptyThread>> = {}) => ({
    ...emptyThread(id, "/p", id),
    load: { phase: "loaded" as const },
    ...over,
  });
  const delegate = (parent: string, target: string) => ({
    id: `${parent}/1`,
    orchestrator: parent,
    target,
    orchestratorTitle: "Parent",
    targetTitle: "Child",
    message: "do it",
    state: "working" as const,
    createdAt: Date.now(),
  });
  const stage = async (
    threads: Record<string, ReturnType<typeof live>>,
    links: ReturnType<typeof delegate>[] = [],
  ) => {
    const { clearToasts } = await import("./store");
    clearToasts();
    useApp.setState({
      selectedId: "other",
      snoozed: {},
      messaged: {},
      sessions: [],
      threads,
      links: { ...emptyBook(), links },
    });
  };
  const line = (t: { text: string; detail?: string }) => (t.detail ? `${t.text} · ${t.detail}` : t.text);
  const shown = () =>
    useApp
      .getState()
      .toasts.filter((t) => !t.leaving)
      .map(line);
  const said = () => useApp.getState().toasts.map(line);

  test("background activity updates a thread row before its transcript loads", async () => {
    const { onSessionActivity } = await import("./store");
    await stage({});
    useApp.setState({ sessions: [{ id: "a", cwd: "/p" }] });
    onSessionActivity({ sessionId: "a", state: "waiting", background: 2 });
    expect(useApp.getState().sessions[0]?.waitingCommands).toBe(2);
    expect(useApp.getState().threads.a).toBeUndefined();
    onSessionActivity({ sessionId: "a", state: "running", background: 1 });
    expect(useApp.getState().sessions[0]?.waitingCommands).toBeUndefined();
  });

  test("a turn that ends with a background command parked says nothing; the woken turn's end does", async () => {
    const { finishToast, announceFinished } = await import("./store");
    await stage({ a: live("a", { waiting: 2 }) });
    finishToast("a", "completed");
    expect(said()).toEqual([]);
    // The commands finish, the thread wakes itself, and that later turn ends with nothing left.
    useApp.setState({ threads: { a: live("a", { waiting: undefined }) } });
    announceFinished("a");
    expect(said()).toEqual(["a · Finished"]);
    expect(useApp.getState().toasts[0]?.action?.openOnClick).toBe(true);
  });

  test("thread status replaces a wait and clears on read without affecting another thread", async () => {
    const { finishToast, clearFinished } = await import("./store");
    await stage({ a: live("a"), b: live("b") });
    finishToast("a", "completed", { offline: true });
    finishToast("a", "completed");
    finishToast("b", "completed");
    expect(shown()).toEqual(["2 threads finished · b, a"]);
    clearFinished("a");
    expect(shown()).toEqual(["b · Finished"]);
    clearFinished("b");
    expect(shown()).toEqual([]);
  });

  test("finished threads share a card: a click opens the newest and keeps the rest", async () => {
    const { dismissToast, finishToast } = await import("./store");
    await stage({ a: live("a"), b: live("b"), c: live("c") });
    useApp.setState({
      sessions: ["a", "b", "c"].map((id) => ({ id, cwd: "/p", title: `Thread ${id}` })),
    });
    for (const id of ["a", "b", "c"]) finishToast(id, "completed");
    expect(shown()).toEqual(["3 threads finished · Thread c, Thread b, Thread a"]);
    const card = useApp.getState().toasts[0]!;
    dismissToast(card.id);
    card.action!.run();
    expect(useApp.getState().selectedId).toBe("c");
    expect(shown()).toEqual(["2 threads finished · Thread b, Thread a"]);
    finishToast("b", "failed");
    expect(shown()).toEqual(["Thread b · Its turn failed", "Thread a · Finished"]);
  });

  test("a turn that ends while a delegate still works says nothing", async () => {
    const { finishToast } = await import("./store");
    await stage({ a: live("a"), c: live("c", { turn: { kind: "user" as const, startedAt: Date.now() } }) }, [
      delegate("a", "c"),
    ]);
    finishToast("a", "completed");
    expect(said()).toEqual([]);
  });

  test("a delegate finishing says nothing, its failure does", async () => {
    const { finishToast } = await import("./store");
    await stage({ a: live("a"), c: live("c") }, [delegate("a", "c")]);
    finishToast("c", "completed");
    expect(said()).toEqual([]);
    finishToast("c", "failed");
    expect(said()).toEqual(["A thread · Its turn failed"]);
  });

  test("a thread that is truly finished says so, and so does a failure", async () => {
    const { finishToast } = await import("./store");
    await stage({ a: live("a") });
    finishToast("a", "completed");
    expect(said()).toEqual(["a · Finished"]);
    expect(useApp.getState().toasts[0]?.action?.openOnClick).toBe(true);
    finishToast("a", "failed");
    expect(said()).toContain("A thread · Its turn failed");
  });

  test("a turn that ends into a queued message is between turns and says nothing", async () => {
    const { finishToast } = await import("./store");
    const queued = live("a", {
      queue: [{ id: "q1", text: "next", queuedAt: Date.now() }],
    });
    await stage({ a: queued });
    finishToast("a", "completed");
    expect(said()).toEqual([]);
  });

  test("a hit limit is a problem and always says so", async () => {
    const { finishToast } = await import("./store");
    await stage({ a: live("a", { waiting: 1 }) });
    finishToast("a", "failed", { waiting: { until: Date.now() + 60_000 } });
    expect(said()).toHaveLength(1);
    expect(said()[0]).toContain("Hit a usage limit");
  });
});

describe("a thread back from a snooze", () => {
  test("says Back until it is opened, unless it was the open one or the user unsnoozed it", async () => {
    const { applySnooze, clearFinished } = await import("./store");
    useApp.setState({ selectedId: "open", snoozed: {}, woke: {} });
    applySnooze("t1", 1000);
    applySnooze("open", 1000);
    applySnooze("t2", 1000);
    setSnoozed("t2", null);
    wakeSnoozed(2000);
    expect(useApp.getState().snoozed).toEqual({});
    expect(useApp.getState().woke).toEqual({ t1: 2000 });
    clearFinished("t1");
    expect(useApp.getState().woke).toEqual({});
  });

  test("snoozing it again puts Back away", async () => {
    const { applySnooze } = await import("./store");
    useApp.setState({ selectedId: null, snoozed: {}, woke: { t1: 2000 } });
    applySnooze("t1", 9000);
    expect(useApp.getState().woke).toEqual({});
  });
});

describe("finished threads", () => {
  test("a turn that completes elsewhere is flagged until the thread is seen", async () => {
    const { markFinished, clearFinished } = await import("./store");
    useApp.setState({ selectedId: "other", finished: {} });
    markFinished("t1", 1000);
    expect(useApp.getState().finished).toEqual({ t1: 1000 });
    clearFinished("t1");
    expect(useApp.getState().finished).toEqual({});
  });

  test("a failed turn says Failed until seen, and Mark Unread brings Done back", async () => {
    const { markFinished, clearFinished, markUnread } = await import("./store");
    useApp.setState({ selectedId: "other", finished: {}, failed: {} });
    markFinished("t1", 1000, true);
    expect(useApp.getState().failed).toEqual({ t1: 1000 });
    clearFinished("t1");
    expect(useApp.getState().failed).toEqual({});
    markUnread("t1");
    expect(Object.keys(useApp.getState().finished)).toEqual(["t1"]);
  });

  test("opening a thread whose replayed last turn failed takes it out of Needs you, until it fails again", async () => {
    const { clearFinished, seeFailure } = await import("./store");
    const { deriveInbox } = await import("./inbox");
    const failedAt = Date.now() - 5_000;
    const thread = (at: number) =>
      ({
        ...emptyThread("t1", "/tmp"),
        items: [{ kind: "turnEnd", id: "e", outcome: "failed", at }],
      }) as never;
    useApp.setState({
      selectedId: "other",
      sessions: [{ id: "t1", title: "T1", cwd: "/tmp" }] as never,
      threads: { t1: thread(failedAt) },
      failed: {},
      inboxDismissed: {},
    });
    const rows = () => {
      const s = useApp.getState();
      return deriveInbox({
        sessions: s.sessions,
        threads: s.threads,
        failed: s.failed,
        links: [],
        dismissed: s.inboxDismissed,
      }).filter((row) => row.threadId === "t1");
    };
    expect(rows()).toHaveLength(1);
    clearFinished("t1");
    expect(rows()).toHaveLength(0);
    // Seeing it again records nothing new.
    const before = useApp.getState().inboxDismissed;
    seeFailure("t1");
    expect(useApp.getState().inboxDismissed).toBe(before);
    // The next failure arrives later, and is a row again.
    useApp.setState({ threads: { t1: thread(Date.now() + 60_000) } });
    expect(rows()).toHaveLength(1);
  });
});

test("a mode chosen in one thread leaves the default and the other threads alone", async () => {
  resetForTests();
  useApp.setState({
    sessions: [
      { id: "a", title: "A", cwd: "/tmp" },
      { id: "b", title: "B", cwd: "/tmp" },
    ] as never,
  });
  setPermissionMode("b", "full");
  let s = useApp.getState();
  expect(permissionModeOf(s, "b")).toBe("full");
  expect(permissionModeOf(s, "a")).toBe("ask");
  // The default is the Settings row, not the last pill: a new thread still starts at Ask.
  expect(s.defaultPermissionMode).toBe("ask");
  expect(permissionModeOf(s, "new-thread")).toBe("ask");
  // The pill on a thread not started yet is for that next thread only.
  setPermissionMode(undefined, "edits");
  s = useApp.getState();
  expect(permissionModeOf(s, undefined)).toBe("edits");
  expect(s.defaultPermissionMode).toBe("ask");
  resetForTests();
});

test("threads that follow the default change with it; a thread's own choice stays", () => {
  resetForTests();
  useApp.setState({
    sessions: [
      { id: "a", title: "A", cwd: "/tmp" },
      { id: "b", title: "B", cwd: "/tmp" },
    ] as never,
  });
  setPermissionMode("b", "ask");
  setDefaultPermissionMode("full");
  let s = useApp.getState();
  expect(s.defaultPermissionMode).toBe("full");
  // The user chose Full access: a thread nobody picked a mode for has it at once (the bug where
  // every listed thread stayed at Ask after the default was raised).
  expect(permissionModeOf(s, "a")).toBe("full");
  expect(permissionModeOf(s, "b")).toBe("ask");
  expect(permissionModeOf(s, "a-new-one")).toBe("full");
  // "Use default" drops the thread's own choice.
  setPermissionMode("b", null);
  s = useApp.getState();
  expect(hasOwnPermissionMode(s, "b")).toBe(false);
  expect(permissionModeOf(s, "b")).toBe("full");
  resetForTests();
});

test("a project's own default sits between the default and a thread's choice", () => {
  resetForTests();
  useApp.setState({
    sessions: [
      { id: "a", title: "A", cwd: "/work/app" },
      { id: "b", title: "B", cwd: "/work/other" },
      { id: "c", title: "C", cwd: "/work/app" },
    ] as never,
  });
  setProjectPermissionMode("/work/app/", "full");
  setPermissionMode("c", "edits");
  const s = useApp.getState();
  expect(permissionModeOf(s, "a")).toBe("full");
  expect(permissionModeOf(s, "b")).toBe("ask");
  expect(permissionModeOf(s, "c")).toBe("edits");
  expect(inheritedModeOf(s, "c")).toBe("full");
  // A new thread in that folder starts with the project's default.
  expect(permissionModeOf(s, undefined, "/work/app")).toBe("full");
  setProjectPermissionMode("/work/app", null);
  expect(permissionModeOf(useApp.getState(), "a")).toBe("ask");
  resetForTests();
});

test("a project's access from its server override resolves like the app's own", () => {
  resetForTests();
  useApp.setState({ sessions: [{ id: "a", title: "A", cwd: "/work/app" }] as never });
  // What the Settings scope pill's project choice mirrors from this machine's server.
  setProjectPermissionMode("/work/app", "edits", { fromServer: true });
  expect(permissionModeOf(useApp.getState(), "a")).toBe("edits");
  expect(permissionModeOf(useApp.getState(), undefined, "/work/app")).toBe("edits");
  setProjectPermissionMode("/work/app", null, { fromServer: true });
  expect(permissionModeOf(useApp.getState(), "a")).toBe("ask");
  resetForTests();
});

test("Use default for all clears each listed thread's own choice, and only those", () => {
  resetForTests();
  setPermissionMode("a", "ask");
  setPermissionMode("b", "edits");
  setPermissionMode("c", "full");
  clearPermissionModes(["a", "b"]);
  const s = useApp.getState();
  expect(hasOwnPermissionMode(s, "a")).toBe(false);
  expect(hasOwnPermissionMode(s, "b")).toBe(false);
  expect(permissionModeOf(s, "c")).toBe("full");
  resetForTests();
});

describe("what a delegated thread may do without asking", () => {
  const ready = async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    return useApp.getState().sessions[0]!.id;
  };
  /** A call whose card, if the caller's own access does not already allow it, is allowed once. */
  const call = async (params: JsonObject) => {
    const answering = answerOrchestration(params);
    let settled = false;
    void answering.finally(() => {
      settled = true;
    });
    while (!settled) {
      if (useApp.getState().grant) resolveGrant("once");
      await new Promise((r) => setTimeout(r, 2));
    }
    return answering;
  };
  const start = (caller: string, args: JsonObject = {}) =>
    call({ sessionId: caller, tool: "start_session", args: { prompt: "do it", title: "Child", ...args } });

  test("denying a standalone start adds no thread or link", async () => {
    const parent = await ready();
    setPermissionMode(parent, "ask");
    const ids = () => useApp.getState().sessions.map((s) => s.id);
    const before = ids();
    const links = useApp.getState().links.links;
    const pending = answerOrchestration({
      sessionId: parent,
      tool: "start_session",
      args: { prompt: "audit", standalone: true },
    });
    await until(() => useApp.getState().grant !== null);
    resolveGrant("deny");
    expect((await pending).error).toMatchObject({ code: "denied" });
    expect(ids()).toEqual(before);
    expect(useApp.getState().links.links).toEqual(links);
  });

  test("an Ask parent's child runs at Ask, though Default access is Full", async () => {
    const parent = await ready();
    setDefaultPermissionMode("full");
    setPermissionMode(parent, "ask");
    const answer = await start(parent);
    const child = String(answer.session_id);
    // Reported, so the agent is not told it started a thread it may not have.
    expect(answer.access).toBe("ask");
    expect(permissionModeOf(useApp.getState(), child)).toBe("ask");
  });

  test("an Auto-edit parent's child stops at Auto-edit, and Full hands out Full", async () => {
    const parent = await ready();
    setDefaultPermissionMode("full");
    setPermissionMode(parent, "edits");
    expect((await start(parent)).access).toBe("edits");
    setPermissionMode(parent, "full");
    expect((await start(parent)).access).toBe("full");
  });

  test("a fan-out gives every child the same capped access", async () => {
    const parent = await ready();
    setDefaultPermissionMode("full");
    setPermissionMode(parent, "edits");
    const answer = await call({
      sessionId: parent,
      tool: "fan_out",
      args: { prompt: "do it", harnesses: [{ harness: "rustcode" }, { harness: "codex" }] },
    });
    const links = answer.links as unknown as { session_id: string; access: string }[];
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.access).toBe("edits");
      expect(permissionModeOf(useApp.getState(), link.session_id)).toBe("edits");
    }
  });

  test("a grandchild is capped by its own parent, not by Default access", async () => {
    const parent = await ready();
    setDefaultPermissionMode("full");
    setPermissionMode(parent, "ask");
    const child = String((await start(parent)).session_id);
    const grandchild = await start(child);
    expect(grandchild.access).toBe("ask");
    expect(permissionModeOf(useApp.getState(), String(grandchild.session_id))).toBe("ask");
  });

  test("a person can still raise a child by hand, and its own children stay capped", async () => {
    const parent = await ready();
    setDefaultPermissionMode("ask");
    setPermissionMode(parent, "ask");
    const child = String((await start(parent)).session_id);
    expect(permissionModeOf(useApp.getState(), child)).toBe("ask");
    // The shield under the child's own composer is the user's choice, which no cap overrides.
    setPermissionMode(child, "full");
    expect(permissionModeOf(useApp.getState(), child)).toBe("full");
    // That choice is what its own delegates inherit, whatever Default access is.
    expect((await start(child)).access).toBe("full");
  });

  test("a Full parent's child inherits Full on every harness, unless the call names less", async () => {
    const parent = await ready();
    setDefaultPermissionMode("ask");
    setPermissionMode(parent, "full");
    useApp.setState({ trustDelegateAccounts: true });
    for (const harness of ["rustcode", "codex", "local-agent"]) {
      const child = await answerOrchestration({
        sessionId: parent,
        tool: "start_session",
        args: { prompt: "do it", title: "Child", harness, standalone: false },
      });
      expect(child.error).toBeUndefined();
      expect(child.access).toBe("full");
      expect(permissionModeOf(useApp.getState(), String(child.session_id))).toBe("full");
      expect(useApp.getState().grant).toBeNull();
    }
    expect((await start(parent, { access: "ask" })).access).toBe("ask");
    expect((await start(parent, { standalone: true })).access).toBe("ask");
  });

  test("a delegate the engine started runs at what its machine says, not at Default access", async () => {
    const parent = await ready();
    const listed = (id: string, access?: "ask" | "full") =>
      useApp.setState((s) => ({
        sessions: [
          ...s.sessions,
          { id, cwd: "/w/app", parent: { id: parent, relationship: "delegate" as const }, access },
        ],
      }));
    setDefaultPermissionMode("ask");
    listed("engine-full", "full");
    listed("engine-unknown");
    expect(permissionModeOf(useApp.getState(), "engine-full")).toBe("full");
    expect(permissionModeOf(useApp.getState(), "engine-unknown")).toBe("ask");
    setDefaultPermissionMode("full");
    listed("engine-ask", "ask");
    expect(permissionModeOf(useApp.getState(), "engine-ask")).toBe("ask");
    setPermissionMode("engine-ask", "full");
    expect(permissionModeOf(useApp.getState(), "engine-ask")).toBe("full");
  });

  test("Full access turned on later reaches delegates nobody chose an access for", async () => {
    const parent = await ready();
    setPermissionMode(parent, "edits");
    const handed = String((await start(parent)).session_id);
    const asked = String((await start(parent, { access: "ask" })).session_id);
    const raised = String((await start(parent)).session_id);
    setPermissionMode(raised, "edits");
    const modes = () => [handed, asked, raised].map((id) => permissionModeOf(useApp.getState(), id));
    expect(modes()).toEqual(["ask", "ask", "edits"]);
    const pending = { rpcId: 91, sessionId: handed, toolCallId: "c", title: "bash", toolKind: "execute" };
    const options = [{ id: "once", name: "Allow once", kind: "allow_once" }];
    useApp.setState((s) => ({
      threads: {
        ...s.threads,
        [handed]: { ...s.threads[handed]!, permissions: [{ ...pending, options, diffs: [] }] as never },
      },
    }));
    setPermissionMode(parent, "full");
    expect(modes()).toEqual(["full", "ask", "edits"]);
    expect(useApp.getState().threads[handed]!.permissions).toEqual([]);
  });

  test("lowering a parent later leaves the children it already started as they were", async () => {
    const parent = await ready();
    setDefaultPermissionMode("full");
    setPermissionMode(parent, "full");
    const child = String((await start(parent)).session_id);
    expect(permissionModeOf(useApp.getState(), child)).toBe("full");
    setPermissionMode(parent, "ask");
    expect(permissionModeOf(useApp.getState(), child)).toBe("full");
  });

  test("configure_session reports a child's access and never changes it", async () => {
    const parent = await ready();
    setDefaultPermissionMode("full");
    setPermissionMode(parent, "ask");
    const child = String((await start(parent, { access: "ask" })).session_id);
    setPermissionMode(parent, "full");
    const read = await call({ sessionId: parent, tool: "configure_session", args: { session_id: child } });
    expect(read.access).toBe("ask");
    expect(permissionModeOf(useApp.getState(), child)).toBe("ask");
  });

  test("start_session starts on the login it names, and the card shows its id and name", async () => {
    const parent = await ready();
    await addHarnessAccount("codex", "work", "Work");
    const answering = answerOrchestration({
      sessionId: parent,
      tool: "start_session",
      args: { prompt: "do it", title: "Child", harness: "codex", account: "Work" },
    });
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant?.harnesses).toEqual(["Codex · Work (work)"]);
    resolveGrant("once");
    const answer = await answering;
    expect(answer.error).toBeUndefined();
    expect(answer.account).toBe("work");
    expect(useApp.getState().threads[String(answer.session_id)]?.harness?.account).toBe("work");
  });

  test("trusting local named accounts skips the start approval card", async () => {
    const parent = await ready();
    setPermissionMode(parent, "full");
    await addHarnessAccount("codex", "work", "Work");
    useApp.setState({ trustDelegateAccounts: true });
    const answer = await answerOrchestration({
      sessionId: parent,
      tool: "start_session",
      args: { prompt: "do it", harness: "codex", account: "work" },
    });
    expect(answer.error).toBeUndefined();
    expect(answer.account).toBe("work");
    expect(useApp.getState().grant).toBeNull();
  });
  test("a saved account approval cannot authorize a fallback below Full access", async () => {
    const parent = await ready();
    setPermissionMode(parent, "ask");
    await addHarnessAccount("codex", "work", "Paral 2");
    await addHarnessAccount("codex", "home", "Personal 1");
    const startOn = (account: string) =>
      answerOrchestration({
        sessionId: parent,
        tool: "start_session",
        args: { prompt: "do it", harness: "codex", account },
      });
    const first = startOn("work");
    await until(() => useApp.getState().grant !== null);
    resolveGrant("always");
    expect((await first).account).toBe("work");
    const count = useApp.getState().links.links.length;
    const fallback = startOn("home");
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant?.harnesses).toEqual(["Codex · Personal 1 (home)"]);
    resolveGrant("deny");
    expect((await fallback).error).toMatchObject({ code: "denied" });
    expect(useApp.getState().links.links).toHaveLength(count);
    setPermissionMode(parent, "full");
    expect((await startOn("home")).account).toBe("home");
    expect(useApp.getState().grant).toBeNull();
  });

  test("fan_out runs one task on each login it names", async () => {
    const parent = await ready();
    await addHarnessAccount("codex", "work", "Work");
    await addHarnessAccount("codex", "home", "Home");
    const answer = await call({
      sessionId: parent,
      tool: "fan_out",
      args: {
        prompt: "do it",
        harnesses: [
          { harness: "codex", account: "work" },
          { harness: "codex", account: "Home" },
        ],
      },
    });
    const links = answer.links as unknown as { session_id: string }[];
    expect(links).toHaveLength(2);
    const accounts = links.map((link) => useApp.getState().threads[link.session_id]?.harness?.account);
    expect(accounts).toEqual(["work", "home"]);
    // The link keeps the login too, so the Compare card names it.
    const shown = useApp.getState().links.links.filter((link) => link.fanOut === answer.fan_out_id);
    expect(shown.map((link) => link.account)).toEqual(["work", "home"]);
  });

  test("fan_out refuses entries that resolve to the same login", async () => {
    const parent = await ready();
    await addHarnessAccount("codex", "work", "Work");
    // Two spellings the engine sees as different, but which name one login.
    const answer = await answerOrchestration({
      sessionId: parent,
      tool: "fan_out",
      args: {
        prompt: "do it",
        harnesses: [
          { harness: "codex", account: "work" },
          { harness: "codex", account: "Work" },
        ],
      },
    });
    const message = (answer.error as { message: string } | undefined)?.message ?? "";
    expect(message).toContain("same target twice");
    expect(useApp.getState().grant).toBeNull();
  });

  test("an ambiguous or signed-out login is refused before the card", async () => {
    const parent = await ready();
    await addHarnessAccount("codex", "a", "Shared");
    await addHarnessAccount("codex", "b", "Shared");
    const ambiguous = await answerOrchestration({
      sessionId: parent,
      tool: "start_session",
      args: { prompt: "do it", harness: "codex", account: "Shared" },
    });
    const said = (ambiguous.error as { message: string } | undefined)?.message ?? "";
    expect(said).toContain("more than one account matching");
    expect(useApp.getState().grant).toBeNull();
    // A login the plan read found signed out cannot run a turn.
    useApp.setState({ signedOutLogins: { "codex#a": true } });
    const signedOut = await answerOrchestration({
      sessionId: parent,
      tool: "start_session",
      args: { prompt: "do it", harness: "codex", account: "a" },
    });
    const no = (signedOut.error as { message: string } | undefined)?.message ?? "";
    expect(no).toContain("is signed out");
    expect(useApp.getState().grant).toBeNull();
  });
});

describe("retrying a call that starts or messages a thread", () => {
  const ready = async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const caller = useApp.getState().sessions[0]!.id;
    // Full access answers for the user on the card, so these tests see the
    // receipt and nothing else.
    setPermissionMode(caller, "full");
    return caller;
  };
  /** A call the engine forwards with a retry key and the hash of its arguments. */
  const keyed = (caller: string, argsHash: string, args: JsonObject = {}) => ({
    sessionId: caller,
    tool: "start_session",
    args: { prompt: "do it", title: "Child", client_request_id: "call-1", ...args },
    clientRequestId: "call-1",
    argsHash,
  });
  const started = () => useApp.getState().links.links.length;

  test("a retried start returns the first answer instead of starting another thread", async () => {
    const caller = await ready();
    const threads = useApp.getState().sessions.length;
    const first = await answerOrchestration(keyed(caller, "h1"));
    expect(first.error).toBeUndefined();
    expect(first.replayed).toBeUndefined();
    expect(started()).toBe(1);
    const session = String(first.session_id);
    const link = String(first.link_id);

    // The answer the app gave was dropped on the way back: the same call again.
    const again = await answerOrchestration(keyed(caller, "h1"));
    expect(again.error).toBeUndefined();
    expect(again.replayed).toBe(true);
    expect(again.session_id).toBe(session);
    expect(again.link_id).toBe(link);
    expect(started()).toBe(1);
    expect(useApp.getState().sessions.length).toBe(threads + 1);
  });

  test("the same key with other arguments is refused", async () => {
    const caller = await ready();
    await answerOrchestration(keyed(caller, "h1"));
    const changed = await answerOrchestration(keyed(caller, "h2", { prompt: "something else" }));
    const said = (changed.error as { message: string } | undefined)?.message ?? "";
    expect(said).toContain("client_request_id reused with different arguments");
    expect(started()).toBe(1);
    // Its own key is what another call of the same arguments may use.
    const other = await answerOrchestration({
      ...keyed(caller, "h2", { prompt: "elsewhere" }),
      clientRequestId: "call-2",
    });
    expect(other.error).toBeUndefined();
    expect(other.replayed).toBeUndefined();
    expect(started()).toBe(2);
  });

  test("two duplicates in flight at once start one thread and both hear of it", async () => {
    const caller = await ready();
    const [one, two] = await Promise.all([
      answerOrchestration(keyed(caller, "h1")),
      answerOrchestration(keyed(caller, "h1")),
    ]);
    expect(one.error).toBeUndefined();
    expect(two.error).toBeUndefined();
    expect(started()).toBe(1);
    expect(two.session_id).toBe(one.session_id);
    // Whichever finished second is the replay.
    expect([one.replayed, two.replayed].filter(Boolean)).toHaveLength(1);
  });

  test("a refused call leaves no receipt, so a corrected retry runs", async () => {
    const caller = await ready();
    const refused = await answerOrchestration(keyed(caller, "h1", { harness: "nope" }));
    expect((refused.error as { message: string } | undefined)?.message).toContain("can run now");
    const corrected = await answerOrchestration(keyed(caller, "h2", { harness: "rustcode" }));
    expect(corrected.error).toBeUndefined();
    expect(corrected.replayed).toBeUndefined();
    expect(started()).toBe(1);
  });

  test("a retried message is delivered once, not twice", async () => {
    const caller = await ready();
    const child = String((await answerOrchestration(keyed(caller, "h1"))).session_id);
    const params = {
      sessionId: caller,
      tool: "message_session",
      args: { session_id: child, message: "one more thing", return_to: "me", client_request_id: "m1" },
      clientRequestId: "m1",
      argsHash: "hm",
    };
    const first = await answerOrchestration(params);
    expect(first.error).toBeUndefined();
    const again = await answerOrchestration(params);
    expect(again.replayed).toBe(true);
    expect(again.link_id).toBe(first.link_id);
    const sent = useApp.getState().links.links.filter((l) => l.message === "one more thing");
    expect(sent).toHaveLength(1);
  });

  test("a call with no retry key behaves as before", async () => {
    const caller = await ready();
    const plain = { sessionId: caller, tool: "start_session", args: { prompt: "do it", title: "Child" } };
    const first = await answerOrchestration(plain);
    const second = await answerOrchestration(plain);
    expect(first.error).toBeUndefined();
    expect(second.error).toBeUndefined();
    expect(second.replayed).toBeUndefined();
    // Two calls, two threads: nothing is remembered without a key.
    expect(first.session_id).not.toBe(second.session_id);
    expect(started()).toBe(2);
  });
});

describe("what an agent may do with the messages it queued", () => {
  const ready = async (delayMs = 0) => {
    await connect(new MockTransport({ delayMs }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const caller = useApp.getState().sessions[0]!.id;
    // Full access answers for the user, so the tests see the queue and nothing else.
    setPermissionMode(caller, "full");
    return caller;
  };
  /** Another thread of the same project, held busy so what arrives waits on it. */
  const elsewhere = (caller: string) =>
    useApp.getState().sessions.find((x) => x.id !== caller && x.cwd === "/Users/you/code/rustcode")!.id;
  const busy = async (caller: string) => {
    const target = elsewhere(caller);
    await openThread(target);
    updateThread(target, (t) => ({ ...t, turn: { kind: "user" as const, startedAt: Date.now() } }));
    return target;
  };
  const queueOn = async (caller: string, target: string, message: string) => {
    const answer = await answerOrchestration({
      sessionId: caller,
      tool: "message_session",
      args: { session_id: target, message, return_to: "me" },
    });
    expect(answer.error).toBeUndefined();
    return String(answer.link_id);
  };
  const manage = (caller: string, target: string, args: JsonObject) =>
    answerOrchestration({ sessionId: caller, tool: "manage_queue", args: { session_id: target, ...args } });
  const said = (answer: JsonObject) => (answer.error as { message: string } | undefined)?.message ?? "";
  const queue = (target: string) => useApp.getState().threads[target]!.queue;

  test("a message without return_to creates no waiting link", async () => {
    const caller = await ready();
    const target = await busy(caller);
    const before = useApp.getState().links.links.length;
    const result = await answerOrchestration({
      sessionId: caller,
      tool: "message_session",
      args: { session_id: target, message: "for your information" },
    });
    expect(result.error).toBeUndefined();
    expect(result.link_id).toBeUndefined();
    expect(useApp.getState().links.links).toHaveLength(before);
    expect(queue(target)).toHaveLength(1);
  });

  test("settling a sender clears its waiting link and ignores the late reply", async () => {
    const caller = await ready();
    const target = await busy(caller);
    const link = await queueOn(caller, target, "finish later");
    await setThreadStatus(caller, "done");
    expect(useApp.getState().links.links.find((row) => row.id === link)?.state).toBe("cancelled");
    linksFinished([link], target, "completed", undefined, []);
    expect(useApp.getState().links.links.find((row) => row.id === link)?.state).toBe("cancelled");
  });

  test("a list shows this thread's own messages in send order, and counts the rest", async () => {
    const caller = await ready();
    const target = await busy(caller);
    await queueOn(caller, target, "first thing");
    await queueOn(caller, target, "second thing");
    // The user's own message, and one another thread queued: neither is this thread's to read.
    updateThread(target, (t) => ({
      ...t,
      queue: [
        ...t.queue,
        { id: "user-1", text: "mine, not the agent's", queuedAt: Date.now() },
        { id: "theirs-1", text: "another thread's", from: "someone-else", queuedAt: Date.now() },
      ],
    }));
    const list = await manage(caller, target, { action: "list" });
    expect(list.error).toBeUndefined();
    expect(list.running).toBe(true);
    const items = list.queued as unknown as { queue_id: string; preview: string; queued_at: string }[];
    expect(items.map((item) => item.preview)).toEqual(["first thing", "second thing"]);
    expect(items[0]!.queue_id).not.toBe(items[1]!.queue_id);
    expect(new Date(items[0]!.queued_at).getTime()).toBeGreaterThan(0);
    // Only a count: what waits there that this thread did not queue.
    expect(list.others).toBe(2);
  });

  test("an edit changes the text where it waits, and nothing else", async () => {
    const caller = await ready();
    const target = await busy(caller);
    const first = await queueOn(caller, target, "first thing");
    await queueOn(caller, target, "second thing");
    const listed = await manage(caller, target, { action: "list" });
    const second = (listed.queued as unknown as { queue_id: string }[])[1]!.queue_id;
    const edited = await manage(caller, target, {
      action: "edit",
      queue_id: second,
      text: "  what I meant  ",
    });
    expect(edited.error).toBeUndefined();
    expect(edited.preview).toBe("what I meant");
    // It still says who asked; the edit replaced what was said, not the attribution.
    expect(queue(target).map((q) => q.text)).toEqual([
      expect.stringContaining("first thing"),
      expect.stringContaining("what I meant"),
    ]);
    // The link card says what was sent, so it says what it says now.
    const link = useApp.getState().links.links.find((l) => l.id === first);
    expect(link?.message).toContain("first thing");
    const changed = useApp
      .getState()
      .links.links.find((l) => l.target === target && l.message !== link?.message);
    expect(changed?.message).toBe("what I meant");
    // It is still the message it was: the same id, still waiting.
    expect(queue(target).find((q) => q.text.includes("what I meant"))?.id).toBe(second);
  });

  test("a cancel drops it from the queue, and its link never answers", async () => {
    const caller = await ready();
    const target = await busy(caller);
    const link = await queueOn(caller, target, "never mind");
    const id = queue(target)[0]!.id;
    const cancelled = await manage(caller, target, { action: "cancel", queue_id: id });
    expect(cancelled.error).toBeUndefined();
    expect(cancelled.cancelled).toBe(true);
    expect(queue(target)).toHaveLength(0);
    expect(useApp.getState().links.links.find((l) => l.id === link)?.state).toBe("cancelled");
    const remaining = await manage(caller, target, { action: "list" });
    expect(remaining.queued).toEqual([]);
  });

  test("a message that has started is no longer anyone's to change", async () => {
    const caller = await ready();
    const target = await busy(caller);
    await queueOn(caller, target, "gone ahead");
    const id = queue(target)[0]!.id;
    // What a turn starting does: the row leaves the queue.
    updateThread(target, (t) => ({ ...t, queue: t.queue.filter((q) => q.id !== id) }));
    for (const action of ["edit", "cancel", "steer"]) {
      const refused = await manage(caller, target, { action, queue_id: id, text: "changed" });
      expect(said(refused)).toContain("already started");
    }
    // An id that never was a message of that thread is not found instead.
    const unknown = await manage(caller, target, { action: "cancel", queue_id: "never-was" });
    expect((unknown.error as { code: string }).code).toBe("not_found");
  });

  test("another thread's message is not this one's to touch", async () => {
    const caller = await ready();
    const target = await busy(caller);
    updateThread(target, (t) => ({
      ...t,
      queue: [...t.queue, { id: "theirs-1", text: "another thread's", from: "someone-else" }],
    }));
    for (const action of ["edit", "cancel", "steer"]) {
      const refused = await manage(caller, target, { action, queue_id: "theirs-1", text: "changed" });
      expect(said(refused)).toContain("was not queued by this thread");
    }
    expect(queue(target).map((q) => q.text)).toEqual(["another thread's"]);
  });

  test("a harness that takes no message mid-turn cannot steer, and the message stays", async () => {
    const caller = await ready();
    const target = await busy(caller);
    await queueOn(caller, target, "go in now");
    // A harness that says a message waits for the next turn, in the thread's own record and in the
    // snapshot both: the fresher of the two is what the send rule reads.
    const only = {
      live: false,
      attachments: false,
      while_awaiting_user: true,
      interrupt_restart: false,
      queue: true,
    };
    updateThread(target, (t) => ({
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
          h.id === (useApp.getState().threads[target]?.harness?.id ?? "rustcode")
            ? { ...h, capabilities: { ...h.capabilities, steering: only } }
            : h,
        ),
      },
    }));
    const id = queue(target)[0]!.id;
    const refused = await manage(caller, target, { action: "steer", queue_id: id });
    expect(said(refused)).toBe("this harness cannot steer");
    expect(queue(target).map((q) => q.text)).toEqual([expect.stringContaining("go in now")]);
  });

  test("a steer goes into the running turn now, and leaves the queue", async () => {
    const caller = await ready(200);
    const target = elsewhere(caller);
    await openThread(target);
    selectThread(target);
    const turning = submit("do the thing");
    await until(() => isRunning(useApp.getState().threads[target]) === true);
    await queueOn(caller, target, "instead, do this");
    const id = queue(target)[0]!.id;
    const steered = await manage(caller, target, { action: "steer", queue_id: id });
    expect(steered.error).toBeUndefined();
    expect(steered.steered).toBe(true);
    expect(queue(target).find((q) => q.id === id)).toBeUndefined();
    await turning;
  });

  test("cross-project messaging waits for approval and denial delivers nothing", async () => {
    const caller = await ready();
    setPermissionMode(caller, "ask");
    const target = useApp.getState().sessions.find((x) => x.cwd === "/Users/you/code/website")!.id;
    const call = () =>
      answerOrchestration({
        sessionId: caller,
        tool: "message_session",
        args: { session_id: target, message: "cross-project task", return_to: "me", steer: true },
      });
    const denied = call();
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant?.project).toBe("/Users/you/code/website");
    expect(useApp.getState().links.links).toHaveLength(0);
    resolveGrant("deny");
    expect(((await denied).error as { code: string }).code).toBe("denied");
    expect(useApp.getState().links.links).toHaveLength(0);
    const allowed = call();
    await until(() => useApp.getState().grant !== null);
    resolveGrant("once");
    const result = await allowed;
    expect(result.error).toBeUndefined();
    expect(result.delivered).toBe("started");
    expect(useApp.getState().links.links).toHaveLength(1);
  });

  test("new steer input enters a running turn across projects", async () => {
    const caller = await ready(200);
    const target = useApp.getState().sessions.find((x) => x.cwd === "/Users/you/code/website")!.id;
    await openThread(target);
    selectThread(target);
    const turning = submit("do the thing");
    await until(() => isRunning(useApp.getState().threads[target]) === true);
    const result = await answerOrchestration({
      sessionId: caller,
      tool: "message_session",
      args: { session_id: target, message: "change direction now", return_to: "me", steer: true },
    });
    expect(result.error).toBeUndefined();
    expect(result.delivered).toBe("steered");
    expect(queue(target)).toHaveLength(0);
    expect(useApp.getState().links.links.find((l) => l.id === result.link_id)?.state).toBe("working");
    await turning;
  });

  test("steer queues for a harness without mid-turn input and its owner can manage it across projects", async () => {
    const caller = await ready();
    const target = useApp.getState().sessions.find((x) => x.cwd === "/Users/you/code/website")!.id;
    await openThread(target);
    const only = {
      live: false,
      attachments: false,
      while_awaiting_user: true,
      interrupt_restart: true,
      queue: true,
    };
    updateThread(target, (t) => ({
      ...t,
      turn: { kind: "user" as const, startedAt: Date.now() },
      harness: t.harness && {
        ...t.harness,
        capabilities: { ...t.harness.capabilities, steering: only },
      },
    }));
    useApp.setState((s) => ({
      harnesses: s.harnesses && {
        ...s.harnesses,
        harnesses: s.harnesses.harnesses.map((h) => ({
          ...h,
          capabilities: { ...h.capabilities, steering: only },
        })),
      },
    }));
    const result = await answerOrchestration({
      sessionId: caller,
      tool: "message_session",
      args: { session_id: target, message: "next step", steer: true },
    });
    expect(result.error).toBeUndefined();
    expect(result.delivered).toBe("queued");
    expect(queue(target)).toHaveLength(1);
    expect((await manage(caller, target, { action: "list" })).queued).toHaveLength(1);
  });
});

describe("a delegated thread's place in the sidebar", () => {
  const ready = async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    return useApp.getState().sessions[0]!.id;
  };

  test("a thread an agent starts is nested from its first frame, with no link in the book yet", async () => {
    const parent = await ready();
    // The window the flash lived in: `session/new` has answered, the link is not recorded yet, and
    // the engine has not listed the thread (`refreshSessions` keeps this very summary until it does).
    const id = await createSession({
      cwd: useApp.getState().projectCwd,
      harness: "rustcode",
      parent,
      title: "Child",
    });
    const summary = useApp.getState().sessions.find((x) => x.id === id)!;
    expect(summary.parent).toMatchObject({ id: parent, relationship: "delegate" });
    const listed = new Set(useApp.getState().sessions.map((x) => x.id));
    expect(useApp.getState().links.links).toHaveLength(0);
    expect(topLevel(summary, [], listed)).toBe("nested");
    // The same summary without the record — what the app inserted before — is a row of its own.
    expect(topLevel({ ...summary, parent: undefined }, [], listed)).toBe("shown");
  });

  test("the session model is available at creation and follows configuration updates", async () => {
    await ready();
    const id = await createSession({ cwd: useApp.getState().projectCwd, harness: "rustcode" });
    const thread = useApp.getState().threads[id]!;
    const model = thread.configOptions.find((option) => option.id === "model")!;
    expect(useApp.getState().sessions.find((session) => session.id === id)?.model).toBe(model.current);
    const before = useApp.getState();
    updateThread(id, (current) => current);
    expect(useApp.getState()).toBe(before);
    updateThread(id, (current) => ({
      ...current,
      configOptions: current.configOptions.map((option) =>
        option.id === "model" ? { ...option, current: "updated-model" } : option,
      ),
    }));
    const after = useApp.getState();
    expect(after.drafts).toBe(before.drafts);
    expect(after.threads[id]).not.toBe(thread);
    expect(before.threads[id]).toBe(thread);
    expect(useApp.getState().sessions.find((session) => session.id === id)?.model).toBe("updated-model");
  });

  test("a thread a person starts has no parent, and keeps its row", async () => {
    await ready();
    const id = await createSession({ cwd: useApp.getState().projectCwd, harness: "rustcode" });
    const summary = useApp.getState().sessions.find((x) => x.id === id)!;
    expect(summary.parent).toBeUndefined();
    expect(topLevel(summary, [], new Set([id]))).toBe("shown");
  });
});

describe("forks and side chats", () => {
  const ready = async () => {
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const id = useApp.getState().sessions[0]!.id;
    await openThread(id);
    selectThread(id);
    return id;
  };
  const summaryOf = (id: string) => useApp.getState().sessions.find((x) => x.id === id)!;

  test("/fork lists a new thread that records its parent as a fork, nested under it", async () => {
    const parent = await ready();
    const before = new Set(useApp.getState().sessions.map((x) => x.id));
    await forkThread(parent);
    const fork = useApp.getState().sessions.find((x) => !before.has(x.id));
    expect(fork?.parent).toMatchObject({ id: parent, relationship: "fork" });
    const listed = new Set(useApp.getState().sessions.map((x) => x.id));
    expect(topLevel(fork!, [], listed)).toBe("nested");
    expect(branchesOf(useApp.getState().sessions, parent).map((b) => [b.id, b.kind])).toContainEqual([
      fork!.id,
      "fork",
    ]);
    expect(originOf(useApp.getState().sessions, fork!.id)).toMatchObject({ id: parent, kind: "fork" });
  });

  test("a side chat shares the parent's harness, model and folder, and opens beside it", async () => {
    const parent = await ready();
    const thread = useApp.getState().threads[parent]!;
    const id = await openSideChat(parent, "First line\nSecond line");
    expect(id).toBeDefined();
    const side = summaryOf(id!);
    expect(side.parent).toMatchObject({ id: parent, relationship: "side_chat" });
    // The same folder and harness, and no worktree of its own.
    expect(side.cwd).toBe(thread.cwd);
    expect(side.harness).toBe(thread.harness?.id);
    expect(useApp.getState().threads[id!]?.worktree).toBeUndefined();
    // The message arrives as a quote in its composer, and the panel shows it beside the parent.
    expect(useApp.getState().drafts[id!]).toBe("> First line\n> Second line\n\n");
    expect(useApp.getState().peekId).toBe(id ?? null);
    expect(useApp.getState().panel).toBe("peek");
    expect(useApp.getState().selectedId).toBe(parent);
  });

  test("sending a side chat reply back preserves the parent draft without sending", async () => {
    const parent = await ready();
    const side = (await openSideChat(parent, "selected text"))!;
    expect(useApp.getState().drafts[side]).toBe("> selected text\n\n");
    setDraft(parent, "Existing draft");
    expect(sendSideChatToParent(side, "The answer")).toBe(true);
    expect(useApp.getState().drafts[parent]).toBe("Existing draft\n\nThe answer");
    expect(sendSideChatToParent(parent, "No parent")).toBe(false);
    expect(sendSideChatToParent(side, "  ")).toBe(false);
  });

  test("closing the panel keeps the side chat, and writing in it does not give it a row of its own", async () => {
    const parent = await ready();
    const id = (await openSideChat(parent, "A reply"))!;
    setPanel(null);
    expect(useApp.getState().sessions.some((x) => x.id === id)).toBe(true);
    const listed = new Set(useApp.getState().sessions.map((x) => x.id));
    expect(topLevel({ ...summaryOf(id), messaged: true }, [], listed)).toBe("nested");
    // A fork the person writes in is theirs now, as a delegate is.
    const fork: DelegatedThread = { id: "f", parent: { id: parent, relationship: "fork" }, messaged: true };
    expect(topLevel(fork, [], listed)).toBe("shown");
  });

  test("a side chat is never broader than the thread it was asked from", async () => {
    const parent = await ready();
    useApp.setState({ defaultPermissionMode: "full" });
    setPermissionMode(parent, "ask");
    const narrow = (await openSideChat(parent, "A reply"))!;
    expect(permissionModeOf(useApp.getState(), narrow)).toBe("ask");
    // A parent on Full access with the default on Auto-edit: the default stands.
    useApp.setState({ defaultPermissionMode: "edits" });
    setPermissionMode(parent, "full");
    const same = (await openSideChat(parent, "Another"))!;
    expect(permissionModeOf(useApp.getState(), same)).toBe("edits");
  });

  test("an engine that does not record the relationship opens no side chat", async () => {
    const parent = await ready();
    const before = useApp.getState().sessions.length;
    useApp.setState((s) => ({ peekId: null, agent: s.agent && { ...s.agent, lineage: false } }));
    expect(await openSideChat(parent, "A reply")).toBeUndefined();
    expect(useApp.getState().sessions).toHaveLength(before);
    expect(useApp.getState().peekId).toBeNull();
  });

  test("a side chat of nothing is not opened", async () => {
    await ready();
    expect(await openSideChat("no-such-thread", "text")).toBeUndefined();
    const parent = useApp.getState().sessions[0]!.id;
    expect(await openSideChat(parent, "   ")).toBeUndefined();
  });

  test("a quote keeps blank lines as empty quote lines", () => {
    expect(quoteMessage("a\n\nb\n")).toBe("> a\n>\n> b\n\n");
  });
});

describe("a message sent from the new-thread screen", () => {
  const ready = async (transport = new MockTransport({ delayMs: 0 })) => {
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    startNewThread();
  };
  /**
   * A harness that will not start, once. The app no longer sends a draft on a harness that cannot
   * run (state/store.ts `newThreadChoice` replaces it), so the refusal is the engine's: its first
   * `session/new` names a harness it does not know, as a harness that cannot launch answers, and
   * the retry after it starts normally.
   */
  const refusesOnce = () => {
    const transport = new MockTransport({ delayMs: 0 });
    const send = transport.send.bind(transport);
    let refused = false;
    transport.send = (line: string) => {
      const message = JSON.parse(line) as { method?: string; params?: JsonObject };
      const meta = message.params?._meta as JsonObject | undefined;
      const rustcode = meta?.rustcode as JsonObject | undefined;
      if (message.method !== "session/new" || !rustcode || refused) return send(line);
      refused = true;
      rustcode.harness = "no-such-harness";
      return send(JSON.stringify(message));
    };
    return transport;
  };
  const picture = {
    id: "img1",
    kind: "image" as const,
    name: "shot.png",
    mimeType: "image/png",
    data: "AAAA",
  };

  test("shows the message before the session exists, and sends it once after", async () => {
    await ready();
    const before = useApp.getState().sessions.length;
    const sending = submit("rename the greeting");
    // The press is answered on the spot: the message is on screen, and no session is asked for yet.
    const pending = useApp.getState().pendingSetup;
    expect(pending?.text).toBe("rename the greeting");
    expect(pending?.title).toBe("rename the greeting");
    expect(pending?.harness).toBeTruthy();
    expect(pending?.model).toBeTruthy();
    expect(useApp.getState().selectedId).toBeNull();
    expect(useApp.getState().sessions.length).toBe(before);

    expect(await sending).toBe(true);
    const s = useApp.getState();
    const id = s.selectedId!;
    expect(s.pendingSetup).toBeNull();
    expect(s.sessions[0]?.id).toBe(id);
    expect(s.sessions.length).toBe(before + 1);
    // One message, and no second copy waiting behind it.
    const mine = s.threads[id]!.items.filter((i) => i.kind === "user");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toBe("rename the greeting");
    expect(s.threads[id]!.queue).toHaveLength(0);
    expect(s.threads[id]!.turn?.startedAt).toBe(pending!.startedAt);
  });

  test("the setup goes and its thread is selected in one update", async () => {
    await ready();
    // Every state the store passes through, from the press to the answer. The chat hands the screen
    // from the setup to the thread, so it needs a state where the setup has gone and a thread is
    // selected: a gap between those two is a screen with nothing to hand over to.
    const seen: { pending: boolean; selected: string | null }[] = [];
    const stop = useApp.subscribe((s) => seen.push({ pending: !!s.pendingSetup, selected: s.selectedId }));
    expect(await submit("run the tests")).toBe(true);
    stop();
    const fromPress = seen.slice(seen.findIndex((s) => s.pending));
    // It saw the setup appear and then go: a recording that caught one state could not tell.
    expect(fromPress.length).toBeGreaterThan(1);
    expect(fromPress.some((s) => !s.pending && !s.selected)).toBe(false);

    const s = useApp.getState();
    expect(s.pendingSetup).toBeNull();
    const id = s.selectedId;
    expect(id).not.toBeNull();
    expect(s.threads[id!]!.items.some((i) => i.kind === "user" && i.text === "run the tests")).toBe(true);
  });

  test("a second send while the first sets up starts no second thread", async () => {
    await ready();
    const before = useApp.getState().sessions.length;
    const first = submit("one");
    const setupId = useApp.getState().pendingSetup?.id;
    // The composer puts its text back when the send answers false: nothing is lost either way.
    expect(await submit("two")).toBe(false);
    expect(useApp.getState().pendingSetup?.id).toBe(setupId);
    expect(await first).toBe(true);
    expect(useApp.getState().sessions).toHaveLength(before + 1);
    expect(
      useApp.getState().threads[useApp.getState().selectedId!]?.items.filter((i) => i.kind === "user"),
    ).toHaveLength(1);
  });

  test("overlapping starts finish out of order with their own messages and access levels", async () => {
    const transport = new MockTransport({ delayMs: 0 });
    const send = transport.send.bind(transport);
    const held: string[] = [];
    transport.send = (line: string) => {
      if (JSON.parse(line).method === "session/new") held.push(line);
      else send(line);
    };
    await ready(transport);
    const { startNewThreadFromContext } = await import("./threadOpen");
    startNewThread("/rapid", "", "notes");
    setPermissionMode(undefined, "full");
    const first = submit("first message", { ...emptyExtras, attachments: [picture] });
    const firstId = useApp.getState().pendingSetup!.id;
    startNewThreadFromContext();
    expect(useApp.getState().projectCwd).toBe("/rapid");
    expect(useApp.getState().newThreadFolderKey).toBe("notes");
    expect(useApp.getState().pendingSetup).toBeNull();
    expect(useApp.getState().backgroundSetups[firstId]?.text).toBe("first message");
    setPermissionMode(undefined, "edits");
    const second = submit("second message");
    await until(() => held.length === 2);
    send(held[1]!);
    expect(await second).toBe(true);
    const selected = useApp.getState().selectedId!;
    send(held[0]!);
    expect(await first).toBe(true);
    const s = useApp.getState();
    expect(s.selectedId).toBe(selected);
    expect(s.pendingSetup).toBeNull();
    expect(s.backgroundSetups).toEqual({});
    const firstThread = Object.values(s.threads).find((t) =>
      t.items.some((i) => i.kind === "user" && i.text === "first message"),
    )!;
    expect(firstThread.id).not.toBe(selected);
    expect(firstThread.items.filter((i) => i.kind === "user")).toHaveLength(1);
    const message = firstThread.items.find((i) => i.kind === "user");
    expect(message?.kind === "user" && message.attachments).toHaveLength(1);
    expect(s.threads[selected]!.items.filter((i) => i.kind === "user").map((i) => i.text)).toEqual([
      "second message",
    ]);
    expect(permissionModeOf(s, firstThread.id)).toBe("full");
    expect(permissionModeOf(s, selected)).toBe("edits");
  });

  test("a follow-up typed while the thread starts goes to that thread", async () => {
    await ready();
    const first = submit("one");
    const setupId = useApp.getState().pendingSetup!.id;
    const key = composerKey(undefined, useApp.getState().pendingSetup);
    setDraft(key, "and then this");
    setExtras(key, () => ({ ...emptyExtras, attachments: [picture] }));
    expect(await first).toBe(true);
    const s = useApp.getState();
    expect(s.drafts[s.selectedId!]).toBe("and then this");
    expect(s.extras[s.selectedId!]?.attachments).toHaveLength(1);
    expect(s.drafts.new).toBeUndefined();
    expect(s.drafts[setupId]).toBeUndefined();
  });

  test("the first agent title files only a unique folder match and respects manual moves", async () => {
    await ready();
    const { readFolders, saveFolders, fileThreads } = await import("./threadFolders");
    const { answerOrchestration } = await import("./host");
    const original = readFolders();
    const { PREF, readPref, writePref } = await import("./sidebarPrefs");
    const previous = readPref(PREF.projectFolders, false);
    writePref(PREF.projectFolders, true);
    const name = (sessionId: string, title: string) =>
      answerOrchestration({ sessionId, tool: "update_session", args: { title } });
    async function create(text: string) {
      startNewThread();
      expect(await submit(text)).toBe(true);
      return useApp.getState().selectedId!;
    }
    try {
      saveFolders([
        { key: "notes", label: "Release Notes", ids: [] },
        { key: "web", label: "Web", ids: [] },
        { key: "unassigned", label: "Unassigned", ids: [] },
      ]);
      const hit = await create("prepare the changelog");
      await name(hit, "Draft release-notes");
      const conflict = await create("web changes");
      await name(conflict, "Draft release notes");
      const miss = await create("quick question");
      await name(miss, "Check webhooks");
      await name(miss, "Web");
      const manual = await create("web");
      saveFolders(fileThreads(readFolders(), "unassigned", [manual]));
      await name(manual, "Web");
      expect(readFolders().map((f) => f.ids)).toEqual([[hit], [], [manual]]);
      const switched = await create("prepare the changelog");
      writePref(PREF.projectFolders, false);
      const groups = readFolders();
      saveFolders([{ key: "folder-group", label: "Release Notes", ids: [] }]);
      await name(switched, "Draft release notes");
      expect(readFolders()[0]?.ids).toEqual([]);
      saveFolders(groups);
      writePref(PREF.projectFolders, true);
      expect(readFolders()[0]?.ids).toEqual([switched, hit]);
    } finally {
      writePref(PREF.projectFolders, previous);
      saveFolders(original);
    }
  });

  test("folder drafts follow creation order and a second New Thread matches the default project", async () => {
    await ready();
    const { readFolders, saveFolders } = await import("./threadFolders");
    const { startNewThreadFromContext } = await import("./threadOpen");
    const original = readFolders();
    const { PREF, readPref, writePref } = await import("./sidebarPrefs");
    const previous = readPref(PREF.projectFolders, false);
    writePref(PREF.projectFolders, true);
    const older = { id: "019000000001-7000", cwd: "/old", updatedAt: 200 };
    const latest = {
      id: "019000000002-7000",
      cwd: "/notes",
      updatedAt: 100,
      harness: "codex",
      model: "latest",
    };
    try {
      saveFolders([...original, { key: "notes", label: "Notes", ids: [older.id, latest.id] }]);
      useApp.setState({ sessions: [older, latest], selectedId: older.id, defaultCwd: "/notes" });
      startNewThreadFromContext();
      const { automaticFolder } = await import("./threadFolders");
      const { setProjectCwd } = await import("./threadOpen");
      expect(automaticFolder(readFolders(), useApp.getState())?.key).toBe("notes");
      setProjectCwd("/other");
      expect(automaticFolder(readFolders(), useApp.getState())).toBeUndefined();
      startNewThreadFromContext("notes");
      expect(useApp.getState()).toMatchObject({
        projectCwd: "/notes",
        newThread: { harness: "codex", model: "latest" },
        newThreadFolderKey: "notes",
      });
      startNewThreadFromContext();
      expect(useApp.getState()).toMatchObject({ projectCwd: "/notes", newThreadFolderKey: undefined });
      const sending = submit("Notes");
      expect(useApp.getState().pendingSetup?.automaticFolderKey).toBe("notes");
      startNewThreadFromContext();
      setProjectCwd("/other");
      expect(useApp.getState().newThreadFolderKey).toBeUndefined();
      expect(automaticFolder(readFolders(), useApp.getState())).toBeUndefined();
      expect(await sending).toBe(true);
      expect(readFolders().find((f) => f.key === "notes")?.ids).toHaveLength(3);
      startNewThread("/notes", "", "unassigned");
      expect(await submit("Keep loose")).toBe(true);
      expect(readFolders().find((f) => f.key === "unassigned")?.looseIds).toContain(
        useApp.getState().selectedId!,
      );
    } finally {
      writePref(PREF.projectFolders, previous);
      saveFolders(original);
    }
  });

  test("a sidebar folder follows the starting thread when another draft opens", async () => {
    await ready();
    const { readFolders, saveFolders } = await import("./threadFolders");
    const { startNewThreadFromContext } = await import("./threadOpen");
    const original = readFolders();
    try {
      saveFolders([...original, { key: "notes", label: "Notes", ids: [], defaultCwd: "/notes" }]);
      saveFolders([...readFolders(), { key: "empty", label: "Empty", ids: [] }]);
      startNewThreadFromContext("empty");
      expect(useApp.getState()).toMatchObject({ projectCwd: "~", newThreadFolderKey: "empty" });
      startNewThreadFromContext("notes");
      expect(useApp.getState().projectCwd).toBe("/notes");
      const first = submit("one");
      startNewThread();
      expect(useApp.getState().newThreadFolderKey).toBeUndefined();
      expect(await first).toBe(true);
      const [id] = readFolders().find((folder) => folder.key === "notes")!.ids;
      expect(useApp.getState().threads[id!]).toBeDefined();
    } finally {
      saveFolders(original);
    }
  });

  test("leaving a starting thread keeps its follow-up out of the new-thread field", async () => {
    await ready();
    const first = submit("one");
    setDraft(useApp.getState().pendingSetup!.id, "for the first");
    startNewThread();
    expect(composerKey(undefined, useApp.getState().pendingSetup)).toBe("new");
    expect(await first).toBe(true);
    const s = useApp.getState();
    const id = Object.values(s.threads).find((t) =>
      t.items.some((i) => i.kind === "user" && i.text === "one"),
    )!.id;
    expect(s.drafts[id]).toBe("for the first");
    expect(s.drafts.new).toBeUndefined();
  });

  test("a follow-up survives a failed start and its retry", async () => {
    await ready(refusesOnce());
    const first = submit("one");
    setDraft(useApp.getState().pendingSetup!.id, "two");
    expect(await first).toBe(true);
    switchNewThreadHarness("rustcode");
    expect(await retryPendingSetup()).toBe(true);
    expect(useApp.getState().drafts[useApp.getState().selectedId!]).toBe("two");
  });

  test("dismissing a failed start keeps the follow-up behind its message", async () => {
    await ready(refusesOnce());
    const first = submit("one");
    setDraft(useApp.getState().pendingSetup!.id, "two");
    expect(await first).toBe(true);
    dismissPendingSetup();
    expect(useApp.getState().drafts.new).toBe("one\n\ntwo");
  });

  test("a restart puts a starting thread's follow-up in the new-thread field", () => {
    const books = adoptedSetupDrafts({ drafts: { "setup-3": "two", a: "reply" }, extras: {} });
    expect(books.drafts).toEqual({ a: "reply", new: "two" });
  });

  test("a completed background start leaves a newer draft and worktree choice alone", async () => {
    await ready();
    const first = submit("one");
    startNewThread();
    setDraft("new", "next draft");
    useApp.setState({ newWorktree: { on: true, branch: "next-branch", edited: true } });
    expect(await first).toBe(true);
    expect(useApp.getState().selectedId).toBeNull();
    expect(useApp.getState().drafts.new).toBe("next draft");
    expect(useApp.getState().newWorktree.branch).toBe("next-branch");
    expect(useApp.getState().backgroundSetups).toEqual({});
  });

  test("a background failure stays available to open and retry", async () => {
    await ready(refusesOnce());
    const first = submit("retry me");
    const id = useApp.getState().pendingSetup!.id;
    startNewThread();
    expect(await first).toBe(true);
    expect(useApp.getState().pendingSetup).toBeNull();
    expect(useApp.getState().backgroundSetups[id]?.failure?.text).toContain("no-such-harness");
    selectThread(id);
    expect(useApp.getState().pendingSetup?.id).toBe(id);
    switchNewThreadHarness("rustcode");
    expect(await retryPendingSetup()).toBe(true);
    expect(useApp.getState().pendingSetup).toBeNull();
  });

  test("a failure keeps the message and its pictures, and Retry sends them again", async () => {
    await ready(refusesOnce());
    const before = useApp.getState().sessions.length;
    // True: the field stays clear, because the failed bubble holds the message and it can be retried.
    expect(await submit("look at this", { ...emptyExtras, attachments: [picture] })).toBe(true);
    const failed = useApp.getState().pendingSetup;
    expect(failed?.failure?.text).toContain("no-such-harness");
    expect(failed?.text).toBe("look at this");
    expect(failed?.extras?.attachments).toHaveLength(1);
    expect(useApp.getState().sessions.length).toBe(before);
    expect(useApp.getState().selectedId).toBeNull();

    // Retry on a harness that starts sends the same message, with its picture, once.
    switchNewThreadHarness("rustcode");
    expect(await retryPendingSetup()).toBe(true);
    const s = useApp.getState();
    expect(s.pendingSetup).toBeNull();
    const mine = s.threads[s.selectedId!]!.items.filter((i) => i.kind === "user");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.text).toBe("look at this");
    expect(mine[0]!.attachments).toHaveLength(1);
  });

  test("Dismiss gives up the failed send and puts what it held back in the field", async () => {
    await ready(refusesOnce());
    await submit("look at this", { ...emptyExtras, attachments: [picture] });
    dismissPendingSetup();
    expect(useApp.getState().pendingSetup).toBeNull();
    expect(useApp.getState().drafts.new).toBe("look at this");
    expect(useApp.getState().extras.new?.attachments).toHaveLength(1);
  });

  test("stopping before session/new leaves restores the draft and starts nothing", async () => {
    const transport = new MockTransport({ delayMs: 0 });
    const methods: string[] = [];
    const send = transport.send.bind(transport);
    transport.send = (line: string) => {
      methods.push(JSON.parse(line).method);
      send(line);
    };
    await ready(transport);
    const before = useApp.getState().sessions.length;
    const sending = submit("hold on", { ...emptyExtras, attachments: [picture] });
    expect(useApp.getState().pendingSetup?.text).toBe("hold on");
    await cancel();
    expect(useApp.getState().pendingSetup).toBeNull();
    expect(useApp.getState().drafts.new).toBe("hold on");
    expect(useApp.getState().extras.new?.attachments).toHaveLength(1);
    expect(await sending).toBe(false);
    expect(useApp.getState().sessions).toHaveLength(before);
    expect(methods).not.toContain("session/new");
  });

  test("stopping while session/new is in flight discards the session when it answers", async () => {
    const transport = new MockTransport({ delayMs: 0 });
    const send = transport.send.bind(transport);
    const held: string[] = [];
    const sentMethods: string[] = [];
    transport.send = (line: string) => {
      const method = JSON.parse(line).method as string;
      sentMethods.push(method);
      if (method === "session/new") held.push(line);
      else send(line);
    };
    await ready(transport);
    const before = useApp.getState().sessions.length;
    const sending = submit("abort mid-start");
    await until(() => held.length === 1);
    await cancel();
    expect(useApp.getState().pendingSetup).toBeNull();
    expect(useApp.getState().drafts.new).toBe("abort mid-start");
    send(held[0]!);
    expect(await sending).toBe(false);
    const s = useApp.getState();
    expect(s.selectedId).toBeNull();
    expect(s.sessions).toHaveLength(before);
    expect(sentMethods).not.toContain("session/prompt");
  });
});

describe("plan usage cache", () => {
  // `commitPlansAnswer` keeps no Claude row while the meter is off, so these
  // tests read as if the user had allowed it.
  let storage: ReturnType<typeof testStorage>;
  beforeEach(() => {
    storage = testStorage();
  });
  afterEach(() => {
    storage.done();
  });

  const plan = (used: number, fetchedAt: number): CachedPlan => ({
    source: "claude-code",
    windows: [{ usedPercent: used, minutes: 300 }],
    fetchedAt,
  });

  test("keeps the newer numbers for each harness and never erases them", () => {
    const before = { "claude-code": plan(20, 1000) };
    // A newer answer replaces the numbers, and is the same map shape.
    expect(
      mergePlans(before, { "claude-code": plan(40, 2000) })["claude-code"]?.windows[0]?.usedPercent,
    ).toBe(40);
    expect(before["claude-code"]?.windows[0]?.usedPercent).toBe(20);
    // A slow answer from before the numbers already shown does not go back in time.
    expect(mergePlans(before, { "claude-code": plan(10, 500) })).toBe(before);
    // The same instant keeps what is shown: no churn, no re-render.
    expect(mergePlans(before, { "claude-code": plan(10, 1000) })).toBe(before);
    // A harness whose plan cannot be read (Claude Code's limits answer null) adds nothing.
    const empty = mergePlans(before, { codex: { source: "codex", windows: [], fetchedAt: 3000 } });
    expect(empty).toBe(before);
    // Each harness is its own entry.
    const both = mergePlans(before, { codex: plan(70, 3000) });
    expect(Object.keys(both).sort()).toEqual(["claude-code", "codex"]);
    expect((before as Record<string, CachedPlan>).codex).toBeUndefined();
  });

  test("staleness follows the three-minute poll, with room for a read that ends after its tick", () => {
    const now = 10_000_000;
    expect(PLAN_CACHE_POLL_MS).toBe(180_000);
    expect(PLAN_STALE_MARGIN_MS).toBe(15_000);
    expect(planIsStale(undefined, now)).toBe(true);
    const whole = PLAN_CACHE_POLL_MS - PLAN_STALE_MARGIN_MS;
    expect(planIsStale(plan(20, now - whole + 1), now)).toBe(false);
    expect(planIsStale(plan(20, now - whole), now)).toBe(true);
    // A read stamps `fetchedAt` a moment after the tick that asked for it, so
    // the exact interval would leave this fresh at the next tick and read every
    // six minutes instead of three.
    expect(planIsStale(plan(20, now - PLAN_CACHE_POLL_MS + 5_000), now)).toBe(true);
  });

  test("a stored off setting does not discard Claude usage", () => {
    resetForTests();
    const storage = testStorage();
    try {
      const claude: UsagePlan = {
        id: "claude",
        name: "Claude",
        via: "Claude Code",
        harness: "claude-code",
        status: "ok",
        plan: "max",
        windows: [{ label: "5-hour", usedPercent: 18, minutes: 300 }],
      };
      const codex: UsagePlan = {
        id: "codex",
        name: "ChatGPT",
        via: "Codex CLI",
        status: "ok",
        windows: [{ label: "Weekly", usedPercent: 46, minutes: 10_080 }],
      };
      commitPlansAnswer([claude, codex]);
      expect(useApp.getState().planCache["claude-code"]).toBeDefined();
      // A legacy stored off value must not prevent a later answer being kept.
      localStorage.setItem("rustcode.claudeUsage", "0");
      commitPlansAnswer([
        claude,
        { ...claude, id: "claude:work", account: "work", status: "signedOut" },
        codex,
      ]);
      expect(useApp.getState().planCache["claude-code"]).toBeDefined();
      expect(useApp.getState().planCache["claude-code#work"]).toBeUndefined();
      expect(useApp.getState().signedOutLogins["claude-code"]).toBeUndefined();
      // Every other subscription is committed as usual.
      expect(useApp.getState().planCache.codex?.windows[0]?.usedPercent).toBe(46);
    } finally {
      storage.done();
    }
  });

  test("the plans answer maps a subscription to its harness, dropping ones with no windows", () => {
    const cache = plansToCache(
      parsePlans({
        plans: [
          {
            id: "claude",
            name: "Claude",
            via: "Claude Code",
            status: "ok",
            plan: "max",
            windows: [{ label: "5-hour", usedPercent: 18, windowMinutes: 300, resetsAt: 1000 }],
          },
          { id: "codex", name: "ChatGPT", status: "signedOut", windows: [] },
        ],
      }),
      5000,
    );
    expect(Object.keys(cache)).toEqual(["claude-code"]);
    // The window keeps the name the provider gave it, so `list_harnesses` can
    // report it to an agent (state/harnessUsage.ts).
    expect(cache["claude-code"]).toEqual({
      usageKey: "claude-code:claude",
      source: "claude-code",
      windows: [{ label: "5-hour", usedPercent: 18, minutes: 300, resetsAt: 1_000_000 }],
      fetchedAt: 5000,
      name: "Claude",
      plan: "max",
      harness: "claude-code",
      account: null,
    });
  });

  test("each account is its own cache entry", () => {
    const cache = plansToCache(
      parsePlans({
        plans: [
          {
            id: "claude",
            name: "Claude",
            harness: "claude-code",
            status: "ok",
            windows: [{ label: "5-hour", usedPercent: 18, windowMinutes: 300 }],
          },
          {
            id: "claude:paral-2",
            name: "Paral 2",
            harness: "claude-code",
            account: "paral-2",
            status: "ok",
            windows: [{ label: "5-hour", usedPercent: 71, windowMinutes: 300 }],
          },
        ],
      }),
    );
    expect(Object.keys(cache).sort()).toEqual(["claude-code", "claude-code#paral-2"]);
    const refreshed = mergePlans(cache, { "claude-code#paral-2": plan(40, Date.now() + 1000) });
    expect(refreshed["claude-code#paral-2"]?.usageKey).toBe("claude-code:claude:paral-2");
    expect(cache["claude-code#paral-2"]?.account).toEqual("paral-2");
    expect(cache["claude-code"]?.windows[0]?.usedPercent).toBe(18);
    expect(harnessPlanKey("claude-code", "paral-2")).toBe("claude-code#paral-2");
    expect(harnessPlanKey("claude-code", null)).toBe("claude-code");
  });

  test("a thread's own limits always win over the cache", () => {
    const own: CachedPlan = {
      source: "codex",
      windows: [{ usedPercent: 42, minutes: 300 }],
      fetchedAt: 2000,
    };
    expect(shownPlan(own, undefined).plan).toBe(own);
    expect(shownPlan(own, undefined).cached).toBe(false);
    // A thread on Claude Code has no limits of its own: the cache shows through.
    const cached = plan(18, 1000);
    expect(shownPlan(null, cached)).toEqual({ plan: cached, cached: true });
    // A newer cache is another account's numbers (`rustcode` runs several
    // providers): the thread's own still win, and are not marked cached.
    expect(shownPlan(own, plan(30, 3000))).toEqual({ plan: own, cached: false });
    // An answer without windows is not a plan.
    expect(shownPlan({ source: "codex", windows: [], fetchedAt: 9000 }, cached)).toEqual({
      plan: cached,
      cached: true,
    });
    // A thread whose harness the engine did not name uses the one plan there is.
    expect(onlyCachedPlan({})).toBeUndefined();
    expect(onlyCachedPlan({ "claude-code": cached })).toBe(cached);
    expect(onlyCachedPlan({ "claude-code": cached, codex: plan(40, 2000) })).toBeUndefined();
  });

  test("a harness that is signed out loses its entry, and a day-old cache is dropped", () => {
    const cache = { "claude-code": plan(20, 1000), codex: plan(40, 2000) };
    expect(forgetPlans(cache, ["codex"])).toEqual({ "claude-code": plan(20, 1000) });
    // Nothing to forget: the same map comes back, so nothing re-renders.
    expect(forgetPlans(cache, ["nope"])).toBe(cache);
    expect(cache.codex).toBeDefined();
    // Launch after a day: numbers older than that are not shown at all.
    const now = 20 * 24 * 60 * 60_000;
    const old = plan(20, now - PLAN_CACHE_MAX_AGE_MS - 1);
    const fresh = plan(40, now);
    expect(prunePlans({ old, fresh }, now)).toEqual({ fresh });
    expect(prunePlans(cache, 2000)).toBe(cache);
  });

  test("a window whose reset has passed reads as reset, not as its old numbers", () => {
    const now = 10_000;
    const passed: CachedPlan = {
      source: "claude-code",
      windows: [{ usedPercent: 92, minutes: 300, resetsAt: now - 1000 }],
      fetchedAt: now - 7000,
    };
    expect(shownPlan(null, passed, now)).toEqual({
      plan: { ...passed, windows: [{ usedPercent: 0, minutes: 300 }] },
      cached: true,
    });
    // A window still running keeps its numbers.
    const running: CachedPlan = {
      ...passed,
      windows: [{ usedPercent: 92, minutes: 300, resetsAt: now + 60_000 }],
    };
    expect(shownPlan(null, running, now)).toEqual({ plan: running, cached: true });
    expect(windowNow({ usedPercent: 5, minutes: 60, resetsAt: now }, now)).toEqual({
      usedPercent: 0,
      minutes: 60,
    });
    expect(planNow({ source: "codex", windows: [] }, now)).toBeUndefined();
  });

  test("coming back to the window catches up when any harness is stale", () => {
    const now = 10_000_000;
    expect(planCacheStale({}, now)).toBe(true);
    expect(planCacheStale({ "claude-code": plan(20, now), codex: plan(40, now) }, now)).toBe(false);
    // One stale harness among fresh ones is enough to ask again.
    const mixed = { "claude-code": plan(20, now), codex: plan(40, now - PLAN_CACHE_POLL_MS) };
    expect(planCacheStale(mixed, now)).toBe(true);
  });

  test("a plans answer drops a harness it says is signed out", () => {
    resetForTests();
    useApp.setState({ planCache: { "claude-code": plan(20, 1000), codex: plan(40, 1000) } });
    commitPlansAnswer(
      parsePlans({
        plans: [
          {
            id: "claude",
            name: "Claude",
            status: "ok",
            windows: [{ label: "5-hour", usedPercent: 30, windowMinutes: 300 }],
          },
          { id: "codex", name: "ChatGPT", status: "signedOut", windows: [] },
        ],
      }),
    );
    const cache = useApp.getState().planCache;
    expect(cache.codex).toBeUndefined();
    expect(cache["claude-code"]?.windows[0]?.usedPercent).toBe(30);
    resetForTests();
  });

  test("a partial answer never drops another account's numbers", () => {
    // The app asks for one login at a time, so an answer often holds one row.
    const before = {
      "claude-code": plan(20, 1000),
      "claude-code#work": plan(40, 1000),
      "claude-code#home": plan(60, 1000),
      codex: plan(80, 1000),
    };
    const answer = plansToCache(
      parsePlans({
        plans: [
          { id: "claude", name: "Claude", harness: "claude-code", status: "notAsked", windows: [] },
          {
            id: "claude:work",
            name: "Work",
            harness: "claude-code",
            account: "work",
            status: "ok",
            windows: [{ label: "5-hour", usedPercent: 50, windowMinutes: 300 }],
          },
        ],
      }),
      5000,
    );
    const after = mergePlans(forgetPlans(before, []), answer);
    expect(after["claude-code#work"]?.windows[0]?.usedPercent).toBe(50);
    // What the answer did not read keeps its numbers, untouched.
    expect(after["claude-code"]).toBe(before["claude-code"]);
    expect(after["claude-code#home"]).toBe(before["claude-code#home"]);
    expect(after.codex).toBe(before.codex);
  });

  test("a partial answer leaves the other logins' cache and sign-out record alone", () => {
    resetForTests();
    useApp.setState({
      planCache: {
        "claude-code": plan(20, 1000),
        "claude-code#work": plan(40, 1000),
        codex: plan(80, 1000),
      },
      signedOutLogins: { "claude-code": true },
    });
    commitPlansAnswer(
      parsePlans({
        plans: [
          { id: "claude", name: "Claude", harness: "claude-code", status: "notAsked", windows: [] },
          {
            id: "claude:work",
            name: "Work",
            harness: "claude-code",
            account: "work",
            status: "ok",
            windows: [{ label: "5-hour", usedPercent: 12, windowMinutes: 300 }],
          },
        ],
      }),
    );
    const state = useApp.getState();
    expect(state.planCache["claude-code#work"]?.windows[0]?.usedPercent).toBe(12);
    expect(state.planCache["claude-code"]).toBeDefined();
    expect(state.planCache.codex).toBeDefined();
    // The default login was not read, so what an earlier answer found stands.
    expect(state.signedOutLogins).toEqual({ "claude-code": true });
    resetForTests();
  });

  test("a thread's numbers belong to the account it runs on, known from the list", () => {
    resetForTests();
    useApp.setState({
      sessions: [
        { id: "listed", cwd: "/tmp", harness: "claude-code", account: "work" },
        { id: "default-login", cwd: "/tmp", harness: "claude-code" },
      ],
    });
    const state = useApp.getState();
    // Before the thread is opened, the list's summary names its account.
    expect(planKeyFor(state, "listed")).toBe("claude-code#work");
    expect(planKeyFor(state, "default-login")).toBe("claude-code");
    resetForTests();
  });

  test("the plans answer records which login is signed out, and clears it when it reads again", () => {
    resetForTests();
    commitPlansAnswer(
      parsePlans({
        plans: [
          { id: "claude", name: "Claude", harness: "claude-code", status: "signedOut", windows: [] },
          {
            id: "claude:work",
            name: "Work",
            harness: "claude-code",
            account: "work",
            status: "ok",
            windows: [{ label: "5-hour", usedPercent: 4, windowMinutes: 300 }],
          },
        ],
      }),
    );
    expect(useApp.getState().signedOutLogins).toEqual({ "claude-code": true });
    commitPlansAnswer(
      parsePlans({
        plans: [
          {
            id: "claude",
            name: "Claude",
            harness: "claude-code",
            status: "ok",
            windows: [{ label: "5-hour", usedPercent: 4, windowMinutes: 300 }],
          },
        ],
      }),
    );
    // Signed back in: nothing is signed out any more.
    expect(useApp.getState().signedOutLogins).toEqual({});
    resetForTests();
  });
});

describe("an error's words", () => {
  test("the engine's reason in data wins over its generic name", () => {
    // Worktree creation: `Error::invalid_params().data({ reason, message })`.
    const error = new RpcError(-32602, "Invalid params", {
      reason: "not_git",
      message: "/Users/me/code is not in a git repository",
    });
    expect(errorText(error)).toBe("/Users/me/code is not in a git repository");
  });

  test("a data string is the reason too", () => {
    expect(errorText(new RpcError(-32602, "Invalid params", "invalid session id"))).toBe(
      "invalid session id",
    );
    expect(errorText(new RpcError(-32602, "Invalid params", { error: { message: "no such thread" } }))).toBe(
      "no such thread",
    );
  });

  test("without a reason it is the message it always was", () => {
    expect(errorText(new RpcError(-32603, "The engine stopped"))).toBe("The engine stopped");
    expect(errorText(new RpcError(-32602, "Invalid params", { reason: "not_git" }))).toBe("Invalid params");
    expect(errorText(new RpcError(-32602, "Invalid params", "   "))).toBe("Invalid params");
    expect(errorText(new Error("plain"))).toBe("plain");
    expect(errorText("text")).toBe("text");
  });
});

describe("continuing after a limit", () => {
  test("dropping a wait and turning the setting off clear it", async () => {
    const { continueDueThreads, dropLimitWait, setContinueAfterLimit } = await import("./store");
    const wait = { until: 1, harness: "claude-code", account: null, attempts: 1 };
    useApp.setState({ limitWaits: { gone: wait } });
    dropLimitWait("gone");
    expect(useApp.getState().limitWaits).toEqual({});
    useApp.setState({ limitWaits: { a: wait } });
    setContinueAfterLimit(false);
    expect(useApp.getState().limitWaits).toEqual({});
    setContinueAfterLimit(true);
    await continueDueThreads();
  });

  test("a thread missing from a capped list keeps its wait; one missing from a whole list is gone", async () => {
    const { connect, continueDueThreads, continueInternetThreads, threadIsGone } = await import("./store");
    resetForTests();
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && sessionsListed(useApp.getState().engine));
    const later = { until: Date.now() + 3_600_000, harness: "claude-code", account: null, attempts: 1 };
    const net = { since: Date.now(), attempts: 0, harness: "claude-code", account: null };
    // The list stopped at its page cap: the thread may be past it, so nothing waiting on it is dropped.
    useApp.setState({
      sessionsCapped: true,
      limitWaits: { "past-the-cap": later },
      internetWaits: { "past-the-cap": net },
    });
    expect(threadIsGone("past-the-cap")).toBe(false);
    await continueDueThreads();
    await continueInternetThreads();
    expect(useApp.getState().limitWaits["past-the-cap"]).toBeDefined();
    expect(useApp.getState().internetWaits["past-the-cap"]).toBeDefined();
    // A paired machine that has not listed its threads yet says nothing about them either.
    expect(threadIsGone("machine-x/abc")).toBe(false);
    // A list that came in whole is the truth: the thread is gone and its waits go with it.
    useApp.setState({ sessionsCapped: false });
    expect(threadIsGone("past-the-cap")).toBe(true);
    expect(threadIsGone("mock-thread-1")).toBe(false);
    await continueDueThreads();
    await continueInternetThreads();
    expect(useApp.getState().limitWaits).toEqual({});
    expect(useApp.getState().internetWaits).toEqual({});
    resetForTests();
  });

  test("a thread waiting for the internet is cancelled and cleared the same way", async () => {
    const { continueInternetThreads, dropInternetWait, setContinueAfterLimit } = await import("./store");
    const wait = { since: Date.now(), attempts: 0, harness: "claude-code", account: null };
    useApp.setState({ internetWaits: { gone: wait } });
    dropInternetWait("gone");
    expect(useApp.getState().internetWaits).toEqual({});
    useApp.setState({ internetWaits: { a: wait } });
    setContinueAfterLimit(false);
    expect(useApp.getState().internetWaits).toEqual({});
    setContinueAfterLimit(true);
    await continueInternetThreads();
  });
});

/** A mock engine whose turns fail with whatever message the test sets, until it clears it. */
class FailingPromptTransport implements Transport {
  readonly name = "mock" as const;
  private readonly mock = new MockTransport({ delayMs: 0 });
  private onEvent: ((event: TransportEvent) => void) | null = null;
  readonly requests: JsonObject[] = [];
  failure: string | null = null;

  async start(onEvent: (event: TransportEvent) => void): Promise<void> {
    this.onEvent = onEvent;
    await this.mock.start(onEvent);
  }

  send(line: string): void {
    const request = JSON.parse(line) as JsonObject;
    this.requests.push(request);
    if (request.method === Method.sessionPrompt && this.failure) {
      queueMicrotask(() =>
        this.onEvent?.({
          type: "line",
          line: JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            error: { code: -32603, message: this.failure },
          }),
        }),
      );
      return;
    }
    this.mock.send(line);
  }

  async restart(): Promise<void> {
    await this.mock.restart();
  }

  async stop(): Promise<void> {
    await this.mock.stop();
  }
}

/** A ready app with one open thread, on a transport whose turns can be made to fail. */
async function readyWithFailingTurns() {
  const storage = testStorage();
  const transport = new FailingPromptTransport();
  await connect(transport);
  await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
  const id = useApp.getState().sessions[0]!.id;
  await openThread(id);
  const sent = () => transport.requests.filter((request) => request.method === Method.sessionPrompt);
  return { storage, transport, id, sent };
}

/** The words a turn was started with, as the request carries them (content blocks). */
const prompted = (request: JsonObject) => JSON.stringify((request.params as JsonObject | undefined)?.prompt);

test("a delivered prompt carries the sender and link as structured metadata", async () => {
  const { id, sent } = await readyWithFailingTurns();
  await runPrompt(id, "From thread “same title” (agent):\n\nReview this", undefined, {
    sender: "sender-2",
    link: "sender-2/1",
  });
  const request = sent().at(-1)!;
  const params = request.params as JsonObject;
  const meta = params._meta as JsonObject;
  const rustcode = meta.rustcode as JsonObject;
  expect(rustcode.origin).toEqual({
    kind: "agent",
    threads: [{ sessionId: "sender-2", title: "same title", linkId: "sender-2/1" }],
  });
});

describe("a turn that stopped on something other than a limit", () => {
  test("an overload waits out a backoff, then sends the turn again", async () => {
    const { continueDueThreads } = await import("./store");
    const { storage, transport, id } = await readyWithFailingTurns();
    transport.failure =
      'Codex: {"type":"error","error":{"type":"overloaded_error","message":"Our servers are currently overloaded. Please try again later."}}';
    const before = Date.now();
    await runPrompt(id, "do the thing");

    const wait = useApp.getState().limitWaits[id]!;
    expect(wait.reason).toBe("overload");
    expect(wait.attempts).toBe(1);
    // 30 s, plus the jitter that keeps an account's threads from waking together.
    expect(wait.until - before).toBeGreaterThanOrEqual(30_000);
    expect(wait.until - before).toBeLessThanOrEqual(37_500 + 2_000);

    // Due: the thread is sent its resume, and it goes on when the provider answers again.
    useApp.setState({ limitWaits: { [id]: { ...wait, until: Date.now() - 1 } } });
    transport.failure = null;
    const turns = transport.requests.filter((r) => r.method === Method.sessionPrompt).length;
    await continueDueThreads();
    await until(() => transport.requests.filter((r) => r.method === Method.sessionPrompt).length > turns);
    expect(prompted(transport.requests.filter((r) => r.method === Method.sessionPrompt).at(-1)!)).toContain(
      "overloaded and stopped",
    );
    // The wait stays while that turn runs, and is settled when it ends.
    expect(useApp.getState().limitWaits[id]).toMatchObject({ reason: "overload", attempts: 1 });
    storage.done();
  });

  test("a delegate that ended on Claude Code's limit error waits, then answers its link again", async () => {
    const { continueDueThreads } = await import("./store");
    const { storage, transport, id, sent } = await readyWithFailingTurns();
    const parent = useApp.getState().sessions.find((x) => x.id !== id)?.id ?? "parent";
    const limit = "You've hit your 5-hour limit · resets 2:40am (Europe/Oslo)";
    const link: Link = {
      id: `${parent}/1`,
      orchestrator: parent,
      target: id,
      orchestratorTitle: "Parent",
      targetTitle: "Child",
      message: "do it",
      state: "working",
      createdAt: Date.now(),
    };
    useApp.setState({ links: { ...emptyBook(), links: [link], counters: { [parent]: 1 } } });
    const linkOf = () => useApp.getState().links.links.find((l) => l.id === link.id)!;

    // The exact error five delegates ended on: the turn fails, the link fails.
    transport.failure = `Internal error: ${limit}: {"errorKind":"rate_limit"}`;
    await runPrompt(id, "do the thing", undefined, { link: link.id });
    expect(linkOf().state).toBe("failed");
    const wait = useApp.getState().limitWaits[id]!;
    expect(wait.reason ?? "limit").toBe("limit");
    expect(wait.until).toBeGreaterThan(Date.now());
    expect(wait.links).toEqual([link.id]);
    // It is saved, so an app restart reads the same wait back.
    expect(storage.data.get("rustcode.limitWaits")).toContain(link.id);

    // The reset has passed, even by days (the Mac slept): the next tick sends the resume.
    transport.failure = null;
    const turns = sent().length;
    useApp.setState({ limitWaits: { [id]: { ...wait, until: Date.now() - 3 * 86_400_000 } } });
    await continueDueThreads();
    await until(() => sent().length > turns);
    expect(prompted(sent().at(-1)!)).toContain("usage limit that stopped your last turn has reset");
    // The link is working again while the resume runs; the mock asks before it edits.
    await until(() => (useApp.getState().threads[id]?.permissions.length ?? 0) > 0);
    expect(linkOf().state).toBe("working");
    const ask = useApp.getState().threads[id]!.permissions[0]!;
    answerPermission(ask, ask.options.find((o) => o.kind === "allow_once")!);
    // ... and it settles with the new answer.
    await until(() => linkOf().state === "done", 4000);
    expect(linkOf().answer).not.toContain("hit your 5-hour limit");
    expect(linkOf().notifiedAt).toBeUndefined();
    expect(useApp.getState().limitWaits[id]).toBeUndefined();
    storage.done();
  });

  /** A delegate whose first turn ended on the limit: its link failed, its wait is armed. */
  const stoppedDelegate = async () => {
    const ready = await readyWithFailingTurns();
    const { transport, id } = ready;
    const parent = useApp.getState().sessions.find((x) => x.id !== id)!.id;
    const link: Link = {
      id: `${parent}/1`,
      orchestrator: parent,
      target: id,
      orchestratorTitle: "Parent",
      targetTitle: "Child",
      message: "do it",
      state: "working",
      createdAt: Date.now(),
    };
    useApp.setState({ links: { ...emptyBook(), links: [link], counters: { [parent]: 1 } } });
    const linkOf = () => useApp.getState().links.links.find((l) => l.id === link.id)!;
    transport.failure =
      'Internal error: You\'ve hit your 5-hour limit · resets 2:40am (Europe/Oslo): {"errorKind":"rate_limit"}';
    await runPrompt(id, "do the thing", undefined, { link: link.id });
    return { ...ready, parent, link, linkOf };
  };

  test("a delegate that hits the limit again is not announced again until it settles", async () => {
    const { continueDueThreads } = await import("./store");
    const { storage, transport, id, linkOf, sent } = await stoppedDelegate();
    // The parent heard the first stop.
    useApp.setState((s) => ({
      links: { ...s.links, links: s.links.links.map((l) => ({ ...l, notifiedAt: 123 })) },
    }));
    const due = () => {
      const wait = useApp.getState().limitWaits[id]!;
      useApp.setState({ limitWaits: { [id]: { ...wait, until: Date.now() - 3 * 86_400_000 } } });
    };

    // The retry hits the limit again: the link fails again, heard, and a second wait is armed.
    due();
    const turns = sent().length;
    await continueDueThreads();
    await until(() => sent().length > turns && linkOf().state === "failed");
    expect(linkOf().notifiedAt).toBe(123);
    expect(useApp.getState().limitWaits[id]).toMatchObject({ attempts: 2 });

    // The next one gets through: the link settles and the parent is owed the answer.
    transport.failure = null;
    due();
    const before = sent().length;
    await continueDueThreads();
    await until(() => sent().length > before);
    await until(() => (useApp.getState().threads[id]?.permissions.length ?? 0) > 0);
    const ask = useApp.getState().threads[id]!.permissions[0]!;
    answerPermission(ask, ask.options.find((o) => o.kind === "allow_once")!);
    await until(() => linkOf().state === "done", 4000);
    expect(linkOf().notifiedAt).toBeUndefined();
    storage.done();
  });

  test("stopping the parent lets go of a delegate's wait and its failed link", async () => {
    const { stopLinksFrom } = await import("./host");
    const { storage, id, parent, linkOf } = await stoppedDelegate();
    expect(useApp.getState().limitWaits[id]?.links).toEqual([linkOf().id]);
    await stopLinksFrom(parent);
    expect(linkOf().state).toBe("cancelled");
    expect(useApp.getState().limitWaits[id]).toBeUndefined();
    storage.done();
  });

  test("archiving the parent lets go of them too", async () => {
    const { storage, id, parent, linkOf } = await stoppedDelegate();
    setArchived(parent, true);
    expect(linkOf().state).toBe("cancelled");
    expect(useApp.getState().limitWaits[id]).toBeUndefined();
    storage.done();
  });

  test("a harness's name in front of the limit still waits for the reset", async () => {
    const { storage, transport, id } = await readyWithFailingTurns();
    transport.failure = "Claude Code: You've hit your 5-hour limit · resets 2:40am (Europe/Oslo)";
    await runPrompt(id, "do the thing");
    expect(useApp.getState().limitWaits[id]).toBeDefined();
    storage.done();
  });

  test("a credit limit never waits: the thread stays stopped", async () => {
    const { storage, transport, id } = await readyWithFailingTurns();
    transport.failure =
      'Claude Code: API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the API. Please go to Plans & Billing to upgrade or purchase credits."}}';
    await runPrompt(id, "do the thing");
    expect(useApp.getState().limitWaits[id]).toBeUndefined();
    expect(useApp.getState().internetWaits[id]).toBeUndefined();
    storage.done();
  });

  test("a lost network waits for the connection to stay up, then continues", async () => {
    const { continueInternetThreads } = await import("./store");
    const { storage, transport, id, sent } = await readyWithFailingTurns();
    transport.failure = "Pi: TypeError: fetch failed";
    await runPrompt(id, "do the thing");

    expect(useApp.getState().limitWaits[id]).toBeUndefined();
    expect(useApp.getState().internetWaits[id]).toMatchObject({ attempts: 0 });

    // The connection has only just come back: the first retry wants 5 s of it.
    transport.failure = null;
    const turns = sent().length;
    const now = Date.now();
    await continueInternetThreads(now);
    expect(sent().length).toBe(turns);
    await continueInternetThreads(now + 5_000);
    await until(() => sent().length > turns);
    expect(prompted(transport.requests.filter((r) => r.method === Method.sessionPrompt).at(-1)!)).toContain(
      "Please continue.",
    );
    storage.done();
  });
});

/** A transport whose engine can still print after the app has moved on to another one. */
class LingeringTransport extends HeldSessionLoadTransport {
  private printLine: ((event: TransportEvent) => void) | null = null;

  override start(onEvent: (event: TransportEvent) => void): Promise<void> {
    this.printLine = onEvent;
    return super.start(onEvent);
  }

  print(message: JsonObject): void {
    this.printLine?.({ type: "line", line: JSON.stringify(message) });
  }
}

describe("a delegate whose turn failed", () => {
  const ready = async () => {
    const transport = new HeldSessionLoadTransport({ delayMs: 0 });
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const caller = useApp.getState().sessions[0]!.id;
    setPermissionMode(caller, "full");
    const target = useApp
      .getState()
      .sessions.find((x) => x.id !== caller && x.cwd === "/Users/you/code/rustcode")!.id;
    await openThread(target);
    return { caller, target, transport };
  };
  const send = (caller: string, target: string, message: string) =>
    answerOrchestration({
      sessionId: caller,
      tool: "message_session",
      args: { session_id: target, message, return_to: "me" },
    });

  test("an engine the app has moved on from no longer writes into its threads", async () => {
    const stale = new LingeringTransport({ delayMs: 0 });
    await connect(stale);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    resetForTests();
    const { target } = await ready();
    stale.print({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: target,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "from the old engine" },
        },
      },
    });
    await request("_rustcode/presence", {});
    const said = useApp
      .getState()
      .threads[target]!.items.some(
        (item) => item.kind === "assistant" && item.text.includes("from the old engine"),
      );
    expect(said).toBe(false);
  });

  test("an interrupted delegate runs the next message as a new turn", async () => {
    const { caller, target, transport } = await ready();
    const first = runPrompt(target, "keep working");
    await until(() =>
      useApp
        .getState()
        .threads[target]!.items.some((item) => item.kind === "tool" && item.id.startsWith("live-")),
    );
    const interrupted = await answerOrchestration({
      sessionId: caller,
      tool: "interrupt_session",
      args: { session_id: target },
    });
    expect(interrupted.interrupted).toBe(true);
    await first;
    expect(
      useApp.getState().threads[target]!.items.findLast((item) => item.kind === "turnEnd"),
    ).toMatchObject({
      outcome: "cancelled",
    });
    const answer = await send(caller, target, "continue after interrupt");
    expect(answer.error).toBeUndefined();
    expect(answer.receipt).toBe("started");
    await until(() =>
      useApp
        .getState()
        .threads[target]!.items.some(
          (item) => item.kind === "user" && item.text.includes("continue after interrupt"),
        ),
    );
    await until(
      () =>
        transport.requests.filter(
          (request) =>
            request.method === Method.sessionPrompt &&
            (request.params as JsonObject | undefined)?.sessionId === target,
        ).length >= 2,
    );
  });

  test("can be messaged again: the failure is no reason to refuse it", async () => {
    const { caller, target } = await ready();
    // Its turn failed (and its harness process may since have been stopped for idling): the thread
    // keeps the error on screen, which used to read as "could not be opened".
    updateThread(target, (t) => ({
      ...t,
      turn: undefined,
      error: "Codex rejected the request (HTTP 400 Bad Request).",
    }));
    const answer = await send(caller, target, "try again with less");
    expect(answer.error).toBeUndefined();
    expect(answer.receipt).toBe("started");
    await until(
      () =>
        useApp
          .getState()
          .threads[target]?.items.some((i) => i.kind === "user" && i.text.includes("try again with less")) ??
        false,
    );
  });

  test("a thread whose open failed is opened again before it is refused", async () => {
    const { caller, target } = await ready();
    updateThread(target, (t) => ({
      ...t,
      load: { phase: "failed", error: "Could not open this thread: engine restarting" },
    }));
    const answer = await send(caller, target, "are you there");
    expect(answer.error).toBeUndefined();
    expect(openError(useApp.getState().threads[target])).toBeUndefined();
  });

  test("a message waits for one in-flight open and is delivered once", async () => {
    const transport = new HeldSessionLoadTransport();
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const caller = useApp.getState().sessions[0]!.id;
    setPermissionMode(caller, "full");
    const target = useApp
      .getState()
      .sessions.find((x) => x.id !== caller && x.cwd === "/Users/you/code/rustcode")!.id;
    transport.target = target;

    const opening = openThread(target);
    await until(() => transport.heldLoad !== undefined);
    expect(useApp.getState().threads[target]?.load).toEqual({ phase: "loading" });
    expect(openThread(target)).toBe(opening);
    let messageSettled = false;
    const message = send(caller, target, "deliver once after load").then((answer) => {
      messageSettled = true;
      return answer;
    });
    const matching = (method: string) =>
      transport.requests.filter(
        (request) =>
          request.method === method && (request.params as JsonObject | undefined)?.sessionId === target,
      );

    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(messageSettled).toBe(false);
      expect(matching(Method.sessionPrompt)).toHaveLength(0);
      transport.releaseLoad();
      await opening;
      expect(useApp.getState().threads[target]?.load).toEqual({ phase: "loaded" });
      const answer = await message;
      expect(answer.error).toBeUndefined();
      await until(() => matching(Method.sessionPrompt).length === 1);
      expect(matching(Method.sessionLoad)).toHaveLength(1);
      expect(matching(Method.sessionPrompt)).toHaveLength(1);
      expect(
        useApp
          .getState()
          .threads[target]!.items.filter(
            (item) => item.kind === "user" && item.text.includes("deliver once"),
          ),
      ).toHaveLength(1);
    } finally {
      transport.releaseLoad();
    }
  });

  test("a thread archived while it is opening does not receive a delegate message", async () => {
    const transport = new HeldSessionLoadTransport();
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const caller = useApp.getState().sessions[0]!.id;
    setPermissionMode(caller, "full");
    const target = useApp
      .getState()
      .sessions.find((x) => x.id !== caller && x.cwd === "/Users/you/code/rustcode")!.id;
    transport.target = target;

    const message = send(caller, target, "do not reopen after archive");
    await until(() => transport.heldLoad !== undefined);
    setArchived(target, true);
    try {
      transport.releaseLoad();
      const answer = await message;
      expect((answer.error as JsonObject).message).toContain("archived");
      expect(
        transport.requests.filter(
          (request) =>
            request.method === Method.sessionPrompt &&
            (request.params as JsonObject | undefined)?.sessionId === target,
        ),
      ).toHaveLength(0);
    } finally {
      transport.releaseLoad();
    }
  });

  test("archived and settled threads return a clear refusal", async () => {
    const { caller, target } = await ready();
    setArchived(target, true);
    const archived = await send(caller, target, "archived");
    expect((archived.error as JsonObject).message).toContain("unarchive it");

    setArchived(target, false);
    await setThreadStatus(target, "done");
    const settled = await send(caller, target, "settled");
    expect((settled.error as JsonObject).message).toContain("settled");
  });

  test("a stopped thread starts a new turn when messaged", async () => {
    const { caller, target } = await ready();
    updateThread(target, (thread) => ({
      ...thread,
      items: [
        ...thread.items,
        { kind: "turnEnd", id: "user-stopped", at: Date.now(), outcome: "cancelled" },
        { kind: "notice", id: "stop-note", text: "Stopped", tone: "info" },
      ],
    }));
    const stopped = await send(caller, target, "stopped");
    expect(stopped.error).toBeUndefined();
    expect(stopped.receipt).toBe("started");
    await until(() =>
      useApp
        .getState()
        .threads[target]!.items.some((item) => item.kind === "user" && item.text.includes("stopped")),
    );
  });

  test("a message queued on it fails with the reason instead of staying Queued", async () => {
    const { caller, target } = await ready();
    updateThread(target, (t) => ({ ...t, turn: { kind: "user" as const, startedAt: Date.now() } }));
    const answer = await send(caller, target, "after that, this");
    expect(answer.receipt).toBe("queued");
    const id = String(answer.link_id);
    // The user's own queued message stays held for Resume.
    updateThread(target, (t) => ({
      ...t,
      turn: undefined,
      queueHeld: true,
      queue: [...t.queue, { id: "user-1", text: "mine", queuedAt: Date.now() }],
    }));
    threadTurnEnded(target, false, "failed", "Codex rejected the request (HTTP 400 Bad Request).", []);
    const link = useApp.getState().links.links.find((l) => l.id === id)!;
    expect(link.state).toBe("failed");
    expect(link.answer).toContain("Not delivered");
    expect(link.answer).toContain("HTTP 400 Bad Request");
    const queue = useApp.getState().threads[target]!.queue;
    expect(queue.map((q) => q.id)).toEqual(["user-1"]);
    expect(useApp.getState().threads[target]!.queueHeld).toBe(true);
    expect(
      useApp
        .getState()
        .threads[target]!.items.filter(
          (item) => item.kind === "user" && item.text.includes("after that, this"),
        ),
    ).toHaveLength(0);
    // Ending the same failure twice does not enqueue or deliver the message a second time.
    threadTurnEnded(target, false, "failed", "Codex rejected the request (HTTP 400 Bad Request).", []);
    expect(useApp.getState().links.links.find((l) => l.id === id)?.state).toBe("failed");
    expect(useApp.getState().threads[target]!.queue.map((q) => q.id)).toEqual(["user-1"]);
  });

  test("settling it takes its failed turn out of the Inbox", async () => {
    const { target } = await ready();
    markFinished(target, Date.now(), true);
    expect(target in useApp.getState().failed).toBe(true);
    await setThreadStatus(target, "done");
    expect(target in useApp.getState().failed).toBe(false);
  });
});

describe("projects and scheduled work", () => {
  /** A ready app with a caller thread, and a call answered as the engine would answer it. */
  async function ready() {
    setOrchestration(true);
    await connect(new MockTransport({ delayMs: 0 }));
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
    const session = useApp.getState().sessions[0]!;
    const call = (tool: string, args: JsonObject) =>
      answerOrchestration({ sessionId: session.id, tool, args });
    return { caller: session.id, folder: session.cwd ?? "", call };
  }

  test("relocation keeps project names and defaults, including nested project folders", () => {
    const storage = testStorage();
    try {
      updateProjectEntry("/old/app", { name: "App", harness: "codex", model: "chosen" });
      updateProjectEntry("/old/app/docs", { name: "Docs", registeredAt: 123 });
      updateProjectEntry("/old/application", { name: "Other" });
      relocateProjectEntries("/old/app", "/new/app");
      expect(projectEntry("/old/app")).toBeUndefined();
      expect(projectEntry("/old/app/docs")).toBeUndefined();
      expect(projectEntry("/new/app")).toEqual({ name: "App", harness: "codex", model: "chosen" });
      expect(projectEntry("/new/app/docs")).toEqual({ name: "Docs", registeredAt: 123 });
      expect(projectEntry("/old/application")?.name).toBe("Other");
    } finally {
      storage.done();
    }
  });

  test("a project reads without asking, and every change is asked first", async () => {
    // The project book lives in app storage, as the app's own settings do.
    const storage = testStorage();
    try {
      const { caller, folder, call } = await ready();
      const read = await call("read_project", { path: folder });
      expect(useApp.getState().grant).toBeNull();
      expect(read.project).toMatchObject({
        path: folder,
        is_git: true,
        remote: "https://github.com/LHagfoss/rustcode.git",
        default_branch: "main",
      });

      const path = "/tmp/rc-project-book";
      const creating = call("create_project", { path });
      await until(() => useApp.getState().grant !== null);
      expect(useApp.getState().grant).toMatchObject({ kind: "project", target: path });
      resolveGrant("once");
      const created = await creating;
      expect((created.project as JsonObject).path).toBe(path);
      expect(projectEntry(path)?.registeredAt).toBeGreaterThan(0);
      // A folder registered before its first thread is listed, with none.
      const listed = await call("list_projects", {});
      const entries = listed.projects as { path: string; threads: number }[];
      expect(entries.find((p) => p.path === path)?.threads).toBe(0);

      const updating = call("update_project", { path, name: "Book", harness: "rustcode" });
      await until(() => useApp.getState().grant !== null);
      expect(useApp.getState().grant?.detail).toContain("Book");
      resolveGrant("once");
      const updated = await updating;
      expect(updated.project).toMatchObject({ path, name: "Book", harness: "rustcode" });
      // A harness the app does not have is refused without a card.
      const unknown = await call("update_project", { path, harness: "nope" });
      expect((unknown.error as { code?: string }).code).toBe("not_found");
      expect(useApp.getState().grant).toBeNull();

      // A refusal changes nothing; the same call allowed only forgets the folder.
      const removing = call("remove_project", { path });
      await until(() => useApp.getState().grant !== null);
      expect(useApp.getState().grant?.detail).toContain("stay on disk");
      resolveGrant("deny");
      expect((await removing).error).toMatchObject({ code: "denied" });
      expect(projectEntry(path)).toBeDefined();
      const again = call("remove_project", { path });
      await until(() => useApp.getState().grant !== null);
      resolveGrant("once");
      expect(await again).toMatchObject({ path, removed: true, files_deleted: false });
      expect(projectEntry(path)).toBeUndefined();

      // Full access answers the card itself.
      setPermissionMode(caller, "full");
      expect((await call("create_project", { path: "/tmp/rc-project-full" })).project).toBeDefined();
      expect(useApp.getState().grant).toBeNull();
    } finally {
      storage.done();
    }
  });

  test("a clone asks, lands in the parent folder, and is registered", async () => {
    const storage = testStorage();
    try {
      const { call } = await ready();
      const cloning = call("clone_project", {
        url: "https://github.com/owner/repo.git",
        parent: "/Users/you/code",
      });
      await until(() => useApp.getState().grant !== null);
      expect(useApp.getState().grant?.kind).toBe("project");
      expect(useApp.getState().grant?.detail).toContain("git clone");
      resolveGrant("once");
      const cloned = await cloning;
      expect(cloned.project).toMatchObject({ path: "/Users/you/code/repo", is_git: true });
      expect(projectEntry("/Users/you/code/repo")?.registeredAt).toBeGreaterThan(0);
    } finally {
      storage.done();
    }
  });

  test("a project's default harness and model start its new threads", async () => {
    const storage = testStorage();
    try {
      const { folder } = await ready();
      updateProjectEntry(folder, { harness: "rustcode", model: "chatgpt/gpt-6-luna" });
      expect(projectThreadChoice(useApp.getState(), folder)).toMatchObject({
        harness: "rustcode",
        model: "chatgpt/gpt-6-luna",
      });
      // The new-thread screen reads the same choice, so the picker shows what ⏎ starts.
      setProjectCwd(folder);
      expect(newThreadChoice(useApp.getState())).toMatchObject({
        harness: "rustcode",
        model: "chatgpt/gpt-6-luna",
      });
      // A pick is the draft and wins; the project's default comes back when it is cleared.
      setNewThreadChoice({ harness: "claude-code", model: null, effort: null });
      expect(newThreadChoice(useApp.getState())?.harness).toBe("claude-code");
      setNewThreadChoice(null);
      expect(newThreadChoice(useApp.getState())?.harness).toBe("rustcode");
      // A model the harness does not list falls back to the one it would start on.
      updateProjectEntry(folder, { model: "nope" });
      expect(projectThreadChoice(useApp.getState(), folder)?.model).not.toBe("nope");
      // A new harness with no model drops the old model: the book never holds a pair that cannot
      // start, and the harness applies its own default.
      updateProjectEntry(folder, { harness: "claude-code" });
      expect(projectEntry(folder)).toMatchObject({ harness: "claude-code" });
      expect(projectEntry(folder)?.model).toBeUndefined();
      updateProjectEntry(folder, { harness: undefined, model: undefined });
      // A harness that cannot run a thread starts one the usual way instead.
      updateProjectEntry("/tmp/rc-project-off", { harness: "claude-code" });
      expect(projectThreadChoice(useApp.getState(), "/tmp/rc-project-off")).toBeNull();
      // A folder with no project default is the app's own default, as before.
      setProjectCwd("/tmp/rc-no-project");
      expect(newThreadChoice(useApp.getState())?.harness).not.toBe("claude-code");
    } finally {
      storage.done();
    }
  });

  test("creating a loop in Full access asks first and saves the selected harness account", async () => {
    const { caller, call } = await ready();
    await until(() => useApp.getState().harnesses !== null);
    setPermissionMode(caller, "full");
    const args: JsonObject = {
      name: "Daily CI",
      prompt: "Summarize the latest build",
      schedule: { kind: "cron", expression: "0 9 * * 1-5" },
      harness: "codex",
      account: "paral",
    };

    const creating = call("create_loop", args);
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant).toMatchObject({ onceOnly: true, target: "Daily CI" });
    expect(useApp.getState().grant?.detail).toContain("Paral");
    expect(useApp.getState().grant?.detail).toContain("Summarize the latest build");
    resolveGrant("once");
    const created = await creating;

    const listed = await request<{ loops: JsonObject[] }>(Method.loopsList, {});
    expect(listed.loops.find((loop) => loop.id === created.id)).toMatchObject({
      name: "Daily CI",
      harness: "codex",
      account: "paral",
      readOnly: true,
    });
  });

  test("scheduled work reads freely and asks before it is added, run or deleted", async () => {
    const { call } = await ready();
    const listed = await call("list_scheduled_tasks", {});
    expect(useApp.getState().grant).toBeNull();
    expect((listed.tasks as { id: string }[])[0]?.id).toBe("task-morning");

    const creating = call("schedule_task", {
      prompt: "Check the build",
      schedule: { kind: "cron", expression: "0 9 * * 1-5" },
    });
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant?.kind).toBe("schedule");
    expect(useApp.getState().grant?.detail).toContain("0 9 * * 1-5");
    resolveGrant("once");
    const created = await creating;
    const task = created.task as { id: string; schedule: { timezone?: string } };
    expect(task.id).toBeTruthy();
    // A cron with no zone is read in the user's own, which the app fills in.
    expect(task.schedule.timezone).toBeTruthy();

    // A card names the task the list reports, not the opaque id the call carried.
    const denied = call("delete_scheduled_task", { id: "task-morning" });
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant?.detail).toContain("Morning build check");
    resolveGrant("deny");
    expect((await denied).error).toMatchObject({ code: "denied" });

    const running = call("run_scheduled_task_now", { id: "task-morning" });
    await until(() => useApp.getState().grant !== null);
    expect(useApp.getState().grant?.detail).toContain("Morning build check");
    resolveGrant("once");
    expect(await running).toMatchObject({ id: "task-morning", state: "claimed" });
  });
});

/**
 * A mock engine whose `session/load` refuses with the cwd mismatch the first `loadFailures` times,
 * and whose repair answers what the test sets (`repairProblems` empty: the record is put right).
 */
class MismatchedRecordTransport implements Transport {
  readonly name = "mock" as const;
  private readonly mock = new MockTransport({ delayMs: 0 });
  private onEvent: ((event: TransportEvent) => void) | null = null;
  readonly requests: JsonObject[] = [];
  loadFailures = 0;
  repairProblems: string[] = [];
  repairFails = false;
  target: string | undefined;

  async start(onEvent: (event: TransportEvent) => void): Promise<void> {
    this.onEvent = onEvent;
    await this.mock.start(onEvent);
  }

  send(line: string): void {
    const request = JSON.parse(line) as JsonObject;
    this.requests.push(request);
    const params = request.params as JsonObject | undefined;
    const reply = (body: JsonObject) =>
      queueMicrotask(() =>
        this.onEvent?.({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", id: request.id, ...body }) }),
      );
    if (request.method === Method.sessionLoad && params?.sessionId === this.target && this.loadFailures > 0) {
      this.loadFailures -= 1;
      reply({
        error: {
          code: -32602,
          message: "Invalid params",
          data: "session/load cwd does not match the recorded workspace",
        },
      });
      return;
    }
    if (request.method === Method.sessionRepair && params?.sessionId === this.target) {
      if (this.repairFails) reply({ error: { code: -32603, message: "repair broke" } });
      else reply({ result: { cwd: "/Users/you/code/rustcode", fixed: [], problems: this.repairProblems } });
      return;
    }
    this.mock.send(line);
  }

  count(method: string): number {
    return this.requests.filter(
      (r) => r.method === method && (r.params as JsonObject)?.sessionId === this.target,
    ).length;
  }

  async restart(): Promise<void> {
    await this.mock.restart();
  }

  async stop(): Promise<void> {
    await this.mock.stop();
  }
}

describe("a thread whose record names another folder", () => {
  async function ready(configure: (transport: MismatchedRecordTransport) => void) {
    const transport = new MismatchedRecordTransport();
    configure(transport);
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const target = useApp.getState().sessions.find((x) => x.id !== useApp.getState().selectedId)!.id;
    transport.target = target;
    return { transport, target };
  }

  test("is repaired and opened again, with no banner", async () => {
    const { transport, target } = await ready((t) => (t.loadFailures = 1));
    expect(await openThread(target)).toBeNull();
    const thread = useApp.getState().threads[target];
    expect(isLoaded(thread)).toBe(true);
    expect(openError(thread)).toBeUndefined();
    expect(thread?.error).toBeUndefined();
    expect(transport.count(Method.sessionRepair)).toBe(1);
    expect(transport.count(Method.sessionLoad)).toBe(2);
  });

  test("shows the banner when the repair reports problems", async () => {
    const { transport, target } = await ready((t) => {
      t.loadFailures = 1;
      t.repairProblems = ["The folder /gone no longer exists. Move the thread to another folder."];
    });
    const message = await openThread(target);
    expect(message).toContain("Could not open this thread");
    expect(useApp.getState().threads[target]?.load).toEqual({ phase: "failed", error: message! });
    expect(useApp.getState().threads[target]?.error).toBeUndefined();
    expect(openError(useApp.getState().threads[target])).toBeTruthy();
    expect(transport.count(Method.sessionLoad)).toBe(1);
  });

  test("shows the banner when the repair itself fails", async () => {
    const { transport, target } = await ready((t) => {
      t.loadFailures = 1;
      t.repairFails = true;
    });
    expect(await openThread(target)).toContain("Could not open this thread");
    expect(transport.count(Method.sessionRepair)).toBe(1);
  });

  test("shows the banner when the open fails again after the repair, and tries no second repair", async () => {
    const { transport, target } = await ready((t) => (t.loadFailures = 3));
    expect(await openThread(target)).toContain("Could not open this thread");
    expect(openError(useApp.getState().threads[target])).toBeTruthy();
    expect(transport.count(Method.sessionRepair)).toBe(1);
    expect(transport.count(Method.sessionLoad)).toBe(2);
    // Opening it again (the user picks the thread once more) fails without another automatic repair.
    expect(await openThread(target)).toContain("Could not open this thread");
    expect(transport.count(Method.sessionRepair)).toBe(1);
    expect(transport.count(Method.sessionLoad)).toBe(3);
  });

  test("an unrelated failure is not repaired", async () => {
    const { transport, target } = await ready(() => {});
    expect(isRepairableOpenError(new Error("engine restarting"))).toBe(false);
    expect(isRepairableOpenError(new Error("session/load cwd does not match the recorded workspace"))).toBe(
      true,
    );
    expect(await openThread(target)).toBeNull();
    expect(transport.count(Method.sessionRepair)).toBe(0);
  });
});

describe("advertisedCommands", () => {
  const claude = (name: string) => ({
    name,
    description: "",
    takesArguments: true,
    report: false,
    action: "execute",
  });
  const base = {
    threads: { t1: { harness: { id: "claude-code" } } },
    sessions: [],
    newThread: null,
    harnesses: null,
    harnessCommands: { "claude-code": [claude("/remembered")] },
    sessionCommands: {},
  } as unknown as Parameters<typeof advertisedCommands>[0];

  test("a thread's session list wins, else its harness's last list (#3604)", () => {
    expect(advertisedCommands(base, "t1")?.map((c) => c.name)).toEqual(["/remembered"]);
    const advertised = { ...base, sessionCommands: { t1: [claude("/deploy")] } };
    expect(advertisedCommands(advertised, "t1")?.map((c) => c.name)).toEqual(["/deploy"]);
    expect(advertisedCommands({ ...base, harnessCommands: {} }, "t1")).toBeUndefined();
  });
});
