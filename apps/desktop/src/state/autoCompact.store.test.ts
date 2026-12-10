import { isLoaded } from "./thread";
// Store-level tests for auto-compaction's scheduling side effects. The rules
// themselves are pure (`autoCompact.test.ts`); these drive the store and the
// mock engine, so a guard or a quiet turn is tested where it runs.

import { beforeEach, describe, expect, test } from "bun:test";
import { MockTransport } from "../acp/mock";
import type { SessionSummary, SessionUsage } from "../acp/types";
import { DEFAULT_AUTO_COMPACT, parseAutoCompactMode } from "./autoCompact";
import {
  requestCompaction,
  scheduleAutoCompact,
  setAutoCompactForThread,
  setAutoCompactMode,
  setAutoCompactThreshold,
} from "./autoCompactRun";
import { emptyExtras, sentMessages } from "./compose";
import { foldTurns } from "./fold";
import type { Link } from "./orchestration";
import { hydrateLocalServerSettings } from "./settingsScope";
import {
  answerPermission,
  cancel,
  clearFinished,
  connect,
  markUnread,
  onSessionActivity,
  resetForTests,
  runPrompt,
  selectThread,
  setSnoozed,
  trashThread,
  updateThread,
  useApp,
} from "./store";
import type { TranscriptItem } from "./thread";
import { isRunning } from "./thread";

const until = async (check: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 2));
  }
};

const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

const usage = (used: number): SessionUsage => ({ used, size: 272_000, estimated: false });

let turn = 0;

/** A fact for the thread: its last turn ended at `at`, with `used` in context. */
function endedTurn(id: string, at: number, used: number) {
  updateThread(id, (t) => {
    const end: TranscriptItem = {
      kind: "turnEnd",
      id: `test-turn-${++turn}`,
      at,
      outcome: "completed",
    };
    return { ...t, usage: usage(used), waiting: undefined, items: [...t.items, end] };
  });
}

const compacted = (id: string) =>
  useApp
    .getState()
    .threads[id]?.items.some(
      (item) => item.kind === "notice" && item.text.startsWith("Compacted automatically"),
    ) ?? false;

const compactPrompt = (id: string) =>
  useApp
    .getState()
    .threads[id]?.items.some((item) => item.kind === "user" && item.text.trim() === "/compact") ?? false;

/** An open thread on Claude Code's two-rule policy, its size threshold at 20k. */
async function openClaudeThread(delayMs = 0) {
  await connect(new MockTransport({ delayMs }));
  await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
  // The engine's own settings (the mock's are size at 150k) land once per process; wait for them,
  // or they arrive after a test sets its own mode and overwrite it.
  await hydrateLocalServerSettings();
  const id = useApp.getState().sessions[0]!.id;
  selectThread(id);
  await until(() => isLoaded(useApp.getState().threads[id]) === true);
  const capabilities = useApp
    .getState()
    .harnesses!.harnesses.find((harness) => harness.id === "claude-code")!.capabilities;
  updateThread(id, (t) => ({ ...t, harness: { id: "claude-code", capabilities } }));
  setAutoCompactMode("size");
  setAutoCompactThreshold(20_000);
  return id;
}

beforeEach(() => resetForTests());

describe("requested compaction", () => {
  test("waits for the current turn and leaves the thread idle by default", async () => {
    const id = await openClaudeThread(10);
    const before = useApp.getState().threads[id]!.items.length;
    const turn = runPrompt(id, "yolo, finish this task first", emptyExtras);
    expect(isRunning(useApp.getState().threads[id])).toBe(true);
    expect(requestCompaction(id, false)).toBe(true);
    expect(requestCompaction(id, true)).toBe(false);

    await turn;
    const thread = useApp.getState().threads[id]!;
    const items = thread.items.slice(before);
    const compact = items.findIndex(
      (item) => item.kind === "notice" && item.text.startsWith("Context compacted"),
    );
    const end = items.findIndex((item) => item.kind === "turnEnd");
    expect(end).toBeGreaterThanOrEqual(0);
    expect(compact).toBeGreaterThan(end);
    expect(isRunning(thread)).toBe(false);
  });

  test("a queued turn that runs after a requested compaction can request the next one", async () => {
    const id = await openClaudeThread(10);
    const first = runPrompt(id, "yolo, finish this task first", emptyExtras);
    expect(requestCompaction(id, false)).toBe(true);
    void runPrompt(id, "yolo, the queued wake", emptyExtras);
    await until(
      () =>
        isRunning(useApp.getState().threads[id]) &&
        (useApp
          .getState()
          .threads[id]?.items.some((item) => item.kind === "user" && item.text === "yolo, the queued wake") ??
          false),
      10_000,
    );

    expect(requestCompaction(id, true)).toBe(true);
    await first;
    const thread = useApp.getState().threads[id]!;
    const compactions = thread.items.filter(
      (item) => item.kind === "notice" && item.text.startsWith("Context compacted"),
    );
    expect(compactions).toHaveLength(2);
    await until(
      () =>
        useApp.getState().threads[id]?.items.some((item) => item.kind === "user" && item.continued) ?? false,
      10_000,
    );
    await cancel(id);
  }, 30_000);

  test("continues once when requested", async () => {
    const id = await openClaudeThread(10);
    expect(requestCompaction(id, true)).toBe(true);
    await until(
      () =>
        useApp.getState().threads[id]?.items.some((item) => item.kind === "user" && item.continued) ?? false,
    );
    const thread = useApp.getState().threads[id]!;
    expect(thread.items.filter((item) => item.kind === "user" && item.continued)).toHaveLength(1);
    expect(
      thread.items.some((item) => item.kind === "notice" && item.text.startsWith("Context compacted")),
    ).toBe(true);
    await cancel(id);
  });
  test("runs and continues when a turn the engine woke ends", async () => {
    const id = await openClaudeThread(10);
    onSessionActivity({ sessionId: id, state: "running" });
    expect(isRunning(useApp.getState().threads[id])).toBe(true);
    expect(requestCompaction(id, true)).toBe(true);
    await settle(40);
    expect(compactPrompt(id)).toBe(false);

    onSessionActivity({ sessionId: id, state: "idle" });
    await until(
      () =>
        useApp.getState().threads[id]?.items.some((item) => item.kind === "user" && item.continued) ?? false,
    );
    expect(
      useApp
        .getState()
        .threads[id]!.items.some(
          (item) => item.kind === "notice" && item.text.startsWith("Context compacted"),
        ),
    ).toBe(true);
    await cancel(id);
  });
});

describe("auto-compaction in the store", () => {
  test("a user who never picked a mode gets no automatic compaction", async () => {
    const id = await openClaudeThread();
    setAutoCompactMode("off");
    useApp.setState({ autoCompact: DEFAULT_AUTO_COMPACT });
    expect(useApp.getState().autoCompact.mode).toBe("off");
    endedTurn(id, Date.now(), 900_000);

    scheduleAutoCompact(id);
    await settle(80);
    expect(compacted(id)).toBe(false);
    expect(compactPrompt(id)).toBe(false);
  });

  test("the running divider says RustCode started it and links to the setting", async () => {
    const id = await openClaudeThread(40);
    endedTurn(id, Date.now(), 30_000);

    scheduleAutoCompact(id);
    await until(() =>
      useApp
        .getState()
        .threads[id]!.items.some((item) => item.kind === "notice" && item.text.includes("(auto, over 20k)")),
    );
    const row = useApp.getState().threads[id]!.items.find((item) => item.kind === "notice" && item.progress);
    expect(row).toMatchObject({ text: "Compacting context (auto, over 20k)…", setting: "auto-compact" });
  });

  test("a stopped or failed turn does not start one", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);

    await runPrompt(id, "fail this turn");
    await settle(80);
    expect(compacted(id)).toBe(false);
    expect(compactPrompt(id)).toBe(false);

    const running = runPrompt(id, "keep working");
    await until(() => isRunning(useApp.getState().threads[id]) === true);
    await cancel(id);
    await running;
    await settle(80);
    expect(compacted(id)).toBe(false);
    expect(compactPrompt(id)).toBe(false);
  });

  test("a pending limit resume is a guard and survives an automatic compaction", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    const wait = { until: Date.now() + 60 * 60_000, harness: "claude-code", account: null, attempts: 1 };
    useApp.setState({ limitWaits: { [id]: wait } });

    scheduleAutoCompact(id);
    await settle(80);
    expect(compacted(id)).toBe(false);

    await runPrompt(id, "/compact", emptyExtras, { automatic: true, autoCompact: true });
    expect(useApp.getState().limitWaits[id]).toEqual(wait);
  });

  test("a snoozed thread is a guard and stays snoozed through an automatic compaction", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    setSnoozed(id, Date.now() + 60 * 60_000);

    scheduleAutoCompact(id);
    await settle(80);
    expect(compacted(id)).toBe(false);
    expect(id in useApp.getState().snoozed).toBe(true);

    await runPrompt(id, "/compact", emptyExtras, { automatic: true, autoCompact: true });
    expect(id in useApp.getState().snoozed).toBe(true);
  });

  test("a thread opened after its turn's warm window is never compacted", async () => {
    const id = await openClaudeThread();
    setAutoCompactMode(parseAutoCompactMode("cache"));
    setAutoCompactThreshold(60_000);

    // Opened, restarted or woken from sleep later: compacting now would re-read the thread cold.
    endedTurn(id, Date.now() - 4.5 * 60_000 - 10_000, 80_000);
    scheduleAutoCompact(id);
    await settle(80);
    expect(compacted(id)).toBe(false);

    // The retired cache mode reads as the after-turn rule: inside the window, it compacts.
    endedTurn(id, Date.now() - 60_000, 80_000);
    scheduleAutoCompact(id);
    await until(() => compacted(id));
    expect(compactPrompt(id)).toBe(false);
  });

  test("a background command does not hold a compaction, nor bring the thread back after it", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    updateThread(id, (t) => ({ ...t, waiting: 1 }));

    scheduleAutoCompact(id);
    await until(() => compacted(id));
    await settle(80);
    const thread = useApp.getState().threads[id]!;
    expect(compactPrompt(id)).toBe(false);
    expect(thread.items.some((item) => item.kind === "user" && item.text.startsWith("Continued"))).toBe(
      false,
    );
    expect(thread.waiting).toBe(1);
  });

  test("a delegate is compacted only while its parent is still talking to it", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    const parent = (updatedAt: number): SessionSummary => ({
      id: "parent",
      cwd: "/tmp/project",
      title: "Parent",
      updatedAt,
      harness: "claude-code",
    });
    useApp.setState((s) => ({
      sessions: [
        ...s.sessions.map((x) => (x.id === id ? { ...x, parent: { id: "parent" } } : x)),
        parent(Date.now() - 20 * 60_000),
      ],
    }));

    scheduleAutoCompact(id);
    await settle(80);
    expect(compacted(id)).toBe(false);

    useApp.setState((s) => ({
      sessions: s.sessions.map((x) => (x.id === "parent" ? { ...x, updatedAt: Date.now() } : x)),
    }));
    scheduleAutoCompact(id);
    await until(() => compacted(id));
  });

  test("an unread answer is compacted right after its turn, not when the reader opens it", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    markUnread(id);

    scheduleAutoCompact(id);
    await until(() => compacted(id));
  });

  test("a turn over the threshold compacts before the queued message behind it", async () => {
    const id = await openClaudeThread(10);
    const first = runPrompt(id, "yolo, the long task");
    await until(() => isRunning(useApp.getState().threads[id]));
    void runPrompt(id, "yolo, the queued follow-up");
    await first;
    await until(() => compacted(id), 5000);
    await until(() => {
      const items = useApp.getState().threads[id]!.items;
      const at = items.findIndex((item) => item.kind === "user" && item.text.includes("queued follow-up"));
      return at >= 0 && items.slice(at).some((item) => item.kind === "turnEnd");
    }, 5000);

    const items = useApp.getState().threads[id]!.items;
    const notice = items.findIndex(
      (item) => item.kind === "notice" && item.text.startsWith("Compacted automatically"),
    );
    const followUp = items.findIndex(
      (item) => item.kind === "user" && item.text.includes("queued follow-up"),
    );
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(followUp).toBeGreaterThan(notice);
    expect(compactPrompt(id)).toBe(false);
  });

  test("the per-thread off switch and a trashed thread leave no scheduler state", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    setAutoCompactForThread(id, false);
    scheduleAutoCompact(id);
    await settle(80);
    expect(compacted(id)).toBe(false);
    expect(useApp.getState().autoCompactOff[id]).toBe(true);

    // Trash through the store: its `thread_trash` call is the mock's own.
    expect(await trashThread(id)).toBe(true);
    expect(useApp.getState().autoCompactOff[id]).toBeUndefined();
    // A second schedule finds no thread and starts nothing.
    scheduleAutoCompact(id);
    await settle(30);
  });
});

describe("quiet automatic compaction", () => {
  test("it leaves no user bubble and no turn footer", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    const before = useApp.getState().threads[id]!.items.length;
    scheduleAutoCompact(id);
    await until(() => compacted(id));
    const after = useApp.getState().threads[id]!;
    expect(compactPrompt(id)).toBe(false);
    expect(after.items.slice(before).some((item) => item.kind === "user")).toBe(false);
    expect(after.items.slice(before).some((item) => item.kind === "turnEnd")).toBe(false);
    expect(isRunning(after)).toBe(false);
  });

  test("the answer above it stays the last answer, not folded away", async () => {
    const id = await openClaudeThread();
    await runPrompt(id, "yolo, what shipped?");
    const answer = useApp
      .getState()
      .threads[id]!.items.findLast((item) => item.kind === "assistant" && !!item.text.trim());
    expect(answer).toBeDefined();
    // The user has read it: Done is cleared, and the size rule may run.
    clearFinished(id);
    updateThread(id, (t) => ({ ...t, usage: usage(30_000) }));
    scheduleAutoCompact(id);
    await until(() => compacted(id));

    const thread = useApp.getState().threads[id]!;
    const index = thread.items.findIndex((item) => item.id === answer!.id);
    expect(index).toBeGreaterThanOrEqual(0);
    // Nothing the compaction did became a row: the answer, its footer, then the notice.
    const after = thread.items.slice(index + 1).map((item) => item.kind);
    expect(after.filter((kind) => kind === "user" || kind === "tool")).toEqual([]);
    expect(after.at(-1)).toBe("notice");
    // And the fold does not hide it under the turn's `Worked for …`.
    const rows = foldTurns(thread.items, false, new Set());
    expect(rows.some((row) => "item" in row && row.item.id === answer!.id)).toBe(true);
    // The read answer was not flagged again by the compaction.
    expect(id in useApp.getState().finished).toBe(false);
  });

  const compactionRows = (id: string) =>
    useApp.getState().threads[id]!.items.filter((item) => item.kind === "notice");

  test("it shows Compacting context… from the start and the card takes the row's place", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    const before = useApp.getState().threads[id]!.items.length;
    // The mock finishes in a few ticks: watch every state rather than poll.
    let shown = false;
    const stop = useApp.subscribe((state) => {
      const items = state.threads[id]?.items ?? [];
      if (items.some((item) => item.kind === "notice" && item.progress)) {
        shown = isRunning(state.threads[id]) === true;
      }
    });
    scheduleAutoCompact(id);
    await until(() => compacted(id));
    stop();
    expect(shown).toBe(true);
    const rows = compactionRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty("progress");
    expect(useApp.getState().threads[id]!.items.length).toBe(before + 1);
  });

  test("a compaction that fails leaves an error row, not Compacted automatically", async () => {
    const id = await openClaudeThread();
    await runPrompt(id, "/compact fail", emptyExtras, { automatic: true, autoCompact: true });
    await settle(80);
    const rows = compactionRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tone: "error",
      text: "Context compaction failed: the summary request timed out.",
    });
    expect(compacted(id)).toBe(false);
  });

  test("stopping a compaction takes its row away", async () => {
    const id = await openClaudeThread();
    const running = runPrompt(id, "/compact hold", emptyExtras, { automatic: true, autoCompact: true });
    await until(() => compactionRows(id).some((item) => item.kind === "notice" && item.progress));
    await cancel(id);
    await running;
    expect(compactionRows(id)).toHaveLength(0);
    expect(isRunning(useApp.getState().threads[id]!)).toBe(false);
  });
});

describe("carrying on after an automatic compaction", () => {
  const link = (orchestrator: string, state: string): Link => ({
    id: `${orchestrator}/1`,
    orchestrator,
    target: "delegate-1",
    orchestratorTitle: "Parent",
    targetTitle: "A delegate",
    message: "do the work",
    state: state as Link["state"],
    createdAt: Date.now(),
  });

  const continuedRow = (id: string) =>
    useApp.getState().threads[id]?.items.find((item) => item.kind === "user" && item.continued);

  test("a thread its delegate is still working for carries on, as a divider", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    useApp.setState((s) => ({ links: { ...s.links, links: [...s.links.links, link(id, "working")] } }));

    scheduleAutoCompact(id);
    await until(() => continuedRow(id) !== undefined);
    // The compaction still happened, and the turn after it is the thread's own work again.
    expect(compacted(id)).toBe(true);
    const row = continuedRow(id);
    expect(row).toMatchObject({ continued: true });
    expect(row?.kind === "user" ? row.text.split("\n")[0] : "").toBe("Continued after compaction");
    // Never a message the user sent: ↑ in the composer does not recall it.
    const recalled = sentMessages(useApp.getState().threads[id]!.items);
    expect(recalled.some((text) => text.includes("Continued after compaction"))).toBe(false);
    // A normal prompt asks the mock for approval; stopping ends the test's turn.
    await cancel(id);
    await settle(40);
    expect(isRunning(useApp.getState().threads[id]!)).toBe(false);
  });

  test("a thread that finished everything it was doing stays stopped", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    useApp.setState((s) => ({ links: { ...s.links, links: [...s.links.links, link(id, "done")] } }));

    scheduleAutoCompact(id);
    await until(() => compacted(id));
    await settle(80);
    expect(continuedRow(id)).toBeUndefined();
    expect(isRunning(useApp.getState().threads[id]!)).toBe(false);
  });

  test("a turn the user stopped is not carried on", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    // The stop the user made: the last real turn ended cancelled.
    updateThread(id, (t) => ({
      ...t,
      items: t.items.map((item) =>
        item.kind === "turnEnd" ? { ...item, outcome: "cancelled" as const } : item,
      ),
    }));
    useApp.setState((s) => ({ links: { ...s.links, links: [...s.links.links, link(id, "working")] } }));

    scheduleAutoCompact(id);
    await until(() => compacted(id));
    await settle(80);
    expect(continuedRow(id)).toBeUndefined();
  });

  const compactionRows = (id: string) =>
    useApp
      .getState()
      .threads[id]!.items.filter(
        (item) => item.kind === "notice" && (item.progress || item.text.startsWith("Compacted")),
      );

  const compacting = (id: string) =>
    useApp.getState().threads[id]?.items.some((item) => item.kind === "notice" && item.progress) ?? false;

  /** The mock's edit asks for approval: allow it, so the turn runs on to its end. */
  async function allowEdit(id: string) {
    await until(() => (useApp.getState().threads[id]?.permissions.length ?? 0) > 0);
    const request = useApp.getState().threads[id]!.permissions[0]!;
    answerPermission(request, request.options.find((option) => option.id === "allow") ?? null);
  }

  test("a message that waited behind the compaction already carried the thread on", async () => {
    // A slower mock than the other cases: the compaction has to be on screen for a message to be
    // typed behind it.
    const id = await openClaudeThread(40);
    // High enough that the mock's own turns do not compact again: one compaction is under test.
    setAutoCompactThreshold(150_000);
    endedTurn(id, Date.now(), 160_000);
    useApp.setState((s) => ({ links: { ...s.links, links: [...s.links.links, link(id, "working")] } }));

    scheduleAutoCompact(id);
    await until(() => compacting(id), 5000);
    // Typed while the compaction runs (a wake takes the same path): it waits behind the app's turn,
    // and `runPrompt` starts it as soon as the compaction ends.
    await runPrompt(id, "yolo, carry on with this instead");
    await until(() => compacted(id), 5000);
    // The queued message's turn runs when the compaction's own turn ends, and finishes.
    await until(() => {
      const items = useApp.getState().threads[id]!.items;
      const at = items.findIndex((item) => item.kind === "user" && item.text.includes("carry on with this"));
      return at >= 0 && items.slice(at).some((item) => item.kind === "turnEnd");
    }, 5000);
    await settle(300);

    // One turn answered the queued message; the app did not hand the thread a second one.
    expect(continuedRow(id)).toBeUndefined();
    const users = useApp.getState().threads[id]!.items.filter((item) => item.kind === "user");
    expect(users.at(-1)?.text).toContain("carry on with this instead");
  });

  test("a thread the user snoozed while it compacted is left alone", async () => {
    const id = await openClaudeThread(40);
    endedTurn(id, Date.now(), 30_000);
    useApp.setState((s) => ({ links: { ...s.links, links: [...s.links.links, link(id, "working")] } }));

    scheduleAutoCompact(id);
    await until(() => compacting(id), 5000);
    // Put away while it compacted: the app does not bring it back with a turn of its own.
    setSnoozed(id, Date.now() + 60 * 60_000);
    await until(() => compacted(id), 5000);
    await settle(400);

    expect(continuedRow(id)).toBeUndefined();
    expect(id in useApp.getState().snoozed).toBe(true);
    expect(isRunning(useApp.getState().threads[id]!)).toBe(false);
  });

  test("the continue's own turn does not start another automatic compaction", async () => {
    const id = await openClaudeThread();
    endedTurn(id, Date.now(), 30_000);
    useApp.setState((s) => ({ links: { ...s.links, links: [...s.links.links, link(id, "working")] } }));

    scheduleAutoCompact(id);
    await until(() => continuedRow(id) !== undefined);
    // The continue's turn runs to its end, and the context is over the threshold again: re-arming
    // the size rule here would compact, continue, compact… for ever on a harness whose compaction
    // left the context where it was.
    await allowEdit(id);
    await until(() => isRunning(useApp.getState().threads[id]!) === false);
    updateThread(id, (t) => ({ ...t, usage: usage(160_000) }));
    clearFinished(id);
    scheduleAutoCompact(id);
    await settle(200);

    expect(compactionRows(id)).toHaveLength(1);
    expect(
      useApp.getState().threads[id]!.items.filter((item) => item.kind === "user" && item.continued),
    ).toHaveLength(1);
  });
});
