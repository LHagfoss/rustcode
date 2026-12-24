import { describe, expect, test } from "bun:test";
import { parseSessionUpdate, type SessionUpdate } from "../acp/types";
import { sentMessages } from "./compose";
import type { Link } from "./orchestration";
import { createdPull } from "./pullWatch";
import {
  agentStepLabel,
  appendSteer,
  applyUpdate,
  attachAutoAllowed,
  autoAllowedNoticeNeeded,
  beginQuietTurn,
  beginTurn,
  checkCommands,
  confirmSteer,
  departQueued,
  diffCounts,
  diffLines,
  dropDeparted,
  emptyThread,
  endTurn,
  finishLoad,
  finishTurn,
  foldingBatch,
  formatClock,
  formatDuration,
  idleSettled,
  isLoaded,
  isLoading,
  isQuiet,
  isRunning,
  isWoken,
  lastWords,
  messageTime,
  newDayMessages,
  openError,
  queueHeld,
  requeueSteers,
  settledWait,
  settleEveryWait,
  shortAge,
  shortCommand,
  splitSubagentSteps,
  stripHarnessMarkup,
  subagentAnswerUnfolds,
  subagentOf,
  subagentTitle,
  type ThreadState,
  type TranscriptItem,
  thoughtHeadings,
  thoughtPreview,
  waitingOn,
  wakeLine,
  wakeTurn,
  withChildActivity,
  withContinueMark,
  withdrawSteer,
  withWakeMark,
  workingLabel,
} from "./thread";
import { startedLinks, threadActions } from "./transcriptDelegates";

const apply = (updates: SessionUpdate[], state = emptyThread("s", "/p")) =>
  updates.reduce((s, u) => applyUpdate(s, u, 1000), state);

describe("thread reducer", () => {
  test("streams reply chunks into one message and drops the leading blank lines", () => {
    const s = apply([
      { kind: "user", text: "hi" },
      { kind: "agent", text: "\n\nHel" },
      { kind: "agent", text: "lo" },
    ]);
    expect(s.items.map((i) => i.kind)).toEqual(["user", "assistant"]);
    expect(s.items[1]).toMatchObject({ text: "Hello" });
  });

  test("a thought closes when the reply starts", () => {
    const s = apply([
      { kind: "thought", text: "**A**", summary: true },
      { kind: "thought", text: " more", summary: true },
      { kind: "agent", text: "x" },
    ]);
    expect(s.items[0]).toMatchObject({ kind: "thought", text: "**A** more", done: true });
  });

  test("tool calls update in place, accumulate output deltas and keep diffs", () => {
    const s = apply([
      { kind: "toolCall", id: "c", title: "bash", diffs: [] },
      { kind: "toolCallUpdate", id: "c", outputDelta: "a\n", diffs: [] },
      { kind: "toolCallUpdate", id: "c", outputDelta: "b\n", diffs: [] },
      {
        kind: "toolCallUpdate",
        id: "c",
        status: "completed",
        diffs: [{ path: "f", newText: "x", oldStart: 1, newStart: 1 }],
        exitCode: 0,
      },
      { kind: "toolCallUpdate", id: "unknown", status: "failed", diffs: [] },
    ]);
    expect(s.items).toHaveLength(1);
    expect(s.items[0]).toMatchObject({ kind: "tool", status: "completed", output: "a\nb\n", exitCode: 0 });
  });

  test("an input that arrives in an update fills the call, so a created pull request is seen", () => {
    const s = apply([
      { kind: "toolCall", id: "c", title: "Terminal", diffs: [] },
      { kind: "toolCallUpdate", id: "c", input: { command: "gh pr create --fill" }, diffs: [] },
      {
        kind: "toolCallUpdate",
        id: "c",
        status: "completed",
        output: "https://github.com/o/r/pull/7",
        diffs: [],
      },
    ]);
    const item = s.items[0];
    expect(item).toMatchObject({ kind: "tool", input: { command: "gh pr create --fill" } });
    if (item?.kind !== "tool") throw new Error("no tool row");
    expect(createdPull(item.input, item.output ?? "")).toEqual({ repo: "o/r", number: 7 });
  });

  test("an auto-allowed call says so on its own row, and later updates keep it", () => {
    const s = apply([
      { kind: "user", text: "go" },
      { kind: "toolCall", id: "c", title: "mcp__rustcode__start_session", diffs: [] },
      { kind: "toolCall", id: "other", title: "bash", diffs: [] },
    ]);
    const marked = attachAutoAllowed(s, "start_session", "Full access");
    expect(marked.attached).toBe(true);
    expect(marked.state.items[1]).toMatchObject({ id: "c", autoAllowed: "Full access" });
    expect(marked.state.items[2]).not.toHaveProperty("autoAllowed");
    const after = applyUpdate(
      marked.state,
      { kind: "toolCallUpdate", id: "c", status: "completed", diffs: [] },
      2000,
    );
    expect(after.items[1]).toMatchObject({ status: "completed", autoAllowed: "Full access" });
    const again = applyUpdate(
      marked.state,
      { kind: "toolCall", id: "c", title: "mcp__rustcode__start_session", status: "in_progress", diffs: [] },
      2000,
    );
    expect(again.items[1]).toMatchObject({ status: "in_progress", autoAllowed: "Full access" });
  });

  test("with no call in flight for that tool, there is nothing to mark", () => {
    const s = apply([
      { kind: "toolCall", id: "c", title: "mcp__rustcode__start_session", status: "completed", diffs: [] },
    ]);
    expect(attachAutoAllowed(s, "start_session", "Full access")).toEqual({ state: s, attached: false });
    expect(attachAutoAllowed(s, "message_session", "Full access").attached).toBe(false);
  });

  test("an auto-allowed start needs no notice beside the card of the thread it started", () => {
    // The call's row stays as that thread's card, so the notice would say the same thing twice.
    const started = apply([
      { kind: "user", text: "go" },
      { kind: "toolCall", id: "c", title: "mcp__rustcode__start_session", status: "completed", diffs: [] },
    ]);
    expect(autoAllowedNoticeNeeded(started, "start_session")).toBe(false);
    expect(autoAllowedNoticeNeeded(started, "mcp__rustcode__start_session")).toBe(false);
    // A start the transcript shows no call for is the one case the notice exists for.
    expect(autoAllowedNoticeNeeded(emptyThread("s", "/p"), "start_session")).toBe(true);
  });

  test("every other auto-allowed call keeps its notice: its row goes quiet when the call ends", () => {
    const s = apply([
      { kind: "user", text: "go" },
      { kind: "toolCall", id: "c", title: "mcp__rustcode__start_session", status: "completed", diffs: [] },
    ]);
    expect(autoAllowedNoticeNeeded(s, "message_session")).toBe(true);
    expect(autoAllowedNoticeNeeded(s, "read_session")).toBe(true);
    expect(autoAllowedNoticeNeeded(s, "wait_session")).toBe(true);
    expect(autoAllowedNoticeNeeded(s, "fan_out")).toBe(true);
  });

  test("two calls in flight mark two rows, and only RustCode's own call is marked", () => {
    const s = apply([
      { kind: "user", text: "go" },
      { kind: "toolCall", id: "a", title: "mcp__rustcode__start_session", diffs: [] },
      { kind: "toolCall", id: "b", title: "mcp__rustcode__start_session", diffs: [] },
      { kind: "toolCall", id: "other", title: "mcp__github__start_session", diffs: [] },
    ]);
    const first = attachAutoAllowed(s, "start_session", "Full access");
    const second = attachAutoAllowed(first.state, "start_session", "Full access");
    expect([first.attached, second.attached]).toEqual([true, true]);
    const marked = second.state.items.flatMap((i) => (i.kind === "tool" ? [i.autoAllowed] : []));
    expect(marked).toEqual(["Full access", "Full access", undefined]);
    // Both rows are spoken for: a third call has no row of its own to mark.
    expect(attachAutoAllowed(second.state, "start_session", "Full access").attached).toBe(false);
  });

  test("replayed turn timing becomes a footer before the next user message and at the end of the load", () => {
    const s = finishLoad(
      apply([
        { kind: "user", text: "1" },
        { kind: "agent", text: "a", turn: { elapsedMs: 5000, outcome: "completed" } },
        { kind: "user", text: "2" },
        { kind: "agent", text: "", turn: { elapsedMs: 3000, outcome: "cancelled" } },
        { kind: "user", text: "3" },
        { kind: "agent", text: "b", turn: { elapsedMs: 7000, outcome: "completed" } },
      ]),
    );
    expect(s.items.map((i) => i.kind)).toEqual([
      "user",
      "assistant",
      "turnEnd",
      "user",
      "turnEnd",
      "user",
      "assistant",
      "turnEnd",
    ]);
    expect(s.items[4]).toMatchObject({ elapsedMs: 3000, outcome: "cancelled" });
    expect(s.items[7]).toMatchObject({ elapsedMs: 7000 });
    expect(isLoaded(s)).toBe(true);
  });

  test("a turn cut short by a new message keeps how long it ran", () => {
    // The harness reports the timing on its last chunk; an interrupted turn may never send one.
    let s = beginTurn(emptyThread("s", "/p"), "go", 1000);
    s = applyUpdate(s, { kind: "toolCall", id: "c", title: "bash", status: "in_progress", diffs: [] }, 2000);
    s = applyUpdate(s, { kind: "user", text: "stop, do this instead" }, 26_000);
    expect(s.items.at(-2)).toMatchObject({ kind: "turnEnd", elapsedMs: 25_000, outcome: "completed" });
  });

  test("a turn ends: running tools settle, permissions clear, and the footer has the elapsed time", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 0);
    s = applyUpdate(s, { kind: "toolCall", id: "c", title: "bash", status: "in_progress", diffs: [] }, 10);
    s = finishTurn(s, "cancelled", 4000);
    expect(isRunning(s)).toBe(false);
    expect(s.items[1]).toMatchObject({ status: "interrupted", endedAt: 4000 });
    expect(s.items.at(-1)).toMatchObject({ kind: "turnEnd", outcome: "cancelled", elapsedMs: 4000 });
  });

  test("a message typed here is marked as sent, one the app made for it is not", () => {
    const typed = beginTurn(emptyThread("s", "/p"), "go", 0, undefined, false, false, true);
    expect(typed.items.at(-1)).toMatchObject({ kind: "user", sent: true });
    // A wake, a message from another thread or a view, and the message a thread was made for all
    // reach the transcript without the mark: their rows only rise in, never out of the composer.
    const sentOf = (state: ReturnType<typeof beginTurn>) => {
      const last = state.items.at(-1);
      return last?.kind === "user" ? last.sent : undefined;
    };
    expect(sentOf(beginTurn(emptyThread("s", "/p"), "go", 0))).toBeUndefined();
    expect(sentOf(beginTurn(emptyThread("s", "/p"), "go", 0, undefined, true))).toBeUndefined();
    expect(sentOf(beginTurn(emptyThread("s", "/p"), "go", 0, undefined, false, true))).toBeUndefined();
  });

  test("unused steers leave the transcript and go back to the front of the queue", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 0);
    s = { ...s, queue: [{ id: "q", text: "later" }] };
    s = appendSteer(s, "also this");
    s = requeueSteers(s, ["also this"]);
    expect(s.items.some((i) => i.kind === "user" && i.text === "also this")).toBe(false);
    expect(s.queue.map((q) => q.text)).toEqual(["also this", "later"]);
  });

  test("a steer from another window stays in the running turn, even when repeated", () => {
    const running = beginTurn(emptyThread("s", "/p"), "go", 0);
    const steer = parseSessionUpdate({
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "focus on Linux" },
        _meta: { rustcode: { steered: true } },
      },
    });
    const first = applyUpdate(running, steer, 10);
    const second = applyUpdate(first, steer, 20);
    expect(second.turn).toBe(running.turn);
    expect(second.items.slice(1)).toMatchObject([
      { kind: "user", steered: true, text: "focus on Linux", at: 10 },
      { kind: "user", steered: true, text: "focus on Linux", at: 20 },
    ]);
    expect(second.steers.map((note) => note.at)).toEqual([10, 20]);
  });

  test("a steer says which plan step was active when the turn read it", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 0);
    s = applyUpdate(
      s,
      {
        kind: "plan",
        entries: [
          { content: "a", status: "completed" },
          { content: "b", status: "in_progress" },
        ],
      },
      1000,
    );
    // The clock starts where the turn came to the step, and the note lands on it.
    expect(s.planClocks).toEqual({ b: { startedAt: 1000 } });
    s = appendSteer(s, "use the cache", 2000);
    expect(s.steers).toEqual([
      { id: expect.any(String), text: "use the cache", at: 2000, step: { index: 1, content: "b" } },
    ]);
    // A thread with no step on gets the note with no step: it says where it landed in the transcript.
    s = { ...s, plan: [], planClocks: {} };
    s = appendSteer(s, "and the fast path", 3000);
    expect(s.steers.at(-1)?.step).toBeUndefined();
  });

  test("the message a steer went back to the queue takes its note with it", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 0);
    s = appendSteer(s, "also this", 1000);
    expect(s.steers).toHaveLength(1);
    s = requeueSteers(s, ["also this"]);
    expect(s.steers).toEqual([]);
  });

  test("a steer on its way shows at once, and is confirmed or withdrawn by the answer", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 0);
    s = appendSteer(s, "take it", 1000, undefined, "user-a", true);
    s = appendSteer(s, "lost on the way", 1100, undefined, "user-b", true);
    const row = (id: string) => s.items.find((i) => i.id === id);
    expect(row("user-a")).toMatchObject({ kind: "user", steered: true, steering: true });
    s = confirmSteer(s, "user-a");
    expect(row("user-a")).toMatchObject({ steered: true, steering: undefined });
    s = withdrawSteer(s, "user-b");
    expect(row("user-b")).toBeUndefined();
    expect(s.steers.map((n) => n.id)).toEqual(["user-a"]);
  });

  test("a queued row a steer took leaves after its glide, and not before", () => {
    const s = emptyThread("s", "/p");
    const queued = { id: "q1", text: "also this" };
    expect(departQueued({ ...s, queue: [] }, queued).departing).toEqual([queued]);
    expect(dropDeparted(departQueued(s, queued), "q1").departing).toEqual([]);
    // Dropping one that already went, or departing it twice, changes nothing.
    expect(dropDeparted(s, "q1")).toBe(s);
    const once = departQueued(s, queued);
    expect(departQueued(once, queued)).toBe(once);
  });

  test("plan, title, usage and config options", () => {
    const s = apply([
      { kind: "plan", entries: [{ content: "a", status: "completed" }] },
      { kind: "title", title: "T" },
      { kind: "usage", usage: { used: 1, size: 2, estimated: false } },
      {
        kind: "configOptions",
        options: [{ id: "model", name: "Model", type: "select", current: "m", choices: [] }],
      },
    ]);
    expect(s).toMatchObject({
      title: "T",
      plan: [{ content: "a" }],
      usage: { used: 1 },
      configOptions: [{ id: "model" }],
    });
  });
});

describe("a call that waits on the user", () => {
  const tool = (id: string) => ({ kind: "toolCall" as const, id, title: "edit src/app.ts", diffs: [] });

  test("an approval holds the call until the answer, then the wait closes", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 1_000);
    s = applyUpdate(s, tool("call-1"), 2_000);
    s = waitingOn(s, "call-1", 3_000);
    const waiting = s.items.find((item) => item.kind === "tool" && item.id === "call-1");
    expect(waiting?.kind === "tool" ? waiting.waits : undefined).toEqual([{ from: 3_000 }]);
    s = settledWait(s, "call-1", 41_000);
    const settled = s.items.find((item) => item.kind === "tool" && item.id === "call-1");
    expect(settled?.kind === "tool" ? settled.waits : undefined).toEqual([{ from: 3_000, to: 41_000 }]);
  });

  test("an approval that arrives before its call starts the wait on the call", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 1_000);
    s = {
      ...s,
      permissions: [
        {
          rpcId: 1,
          sessionId: "s",
          toolCallId: "call-9",
          title: "edit src/app.ts",
          options: [],
          diffs: [],
          at: 2_500,
        },
      ],
    };
    s = applyUpdate(s, tool("call-9"), 2_600);
    const item = s.items.find((i) => i.kind === "tool" && i.id === "call-9");
    expect(item?.kind === "tool" ? item.waits : undefined).toEqual([{ from: 2_500 }]);
  });

  test("a turn that ends while the approval waits closes it there", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 1_000);
    s = applyUpdate(s, tool("call-1"), 2_000);
    s = waitingOn(s, "call-1", 3_000);
    s = finishTurn(s, "cancelled", 9_000);
    const item = s.items.find((i) => i.kind === "tool" && i.id === "call-1");
    expect(item?.kind === "tool" ? item.waits : undefined).toEqual([{ from: 3_000, to: 9_000 }]);
  });

  test("every open wait closes when the thread stops", () => {
    let s = beginTurn(emptyThread("s", "/p"), "go", 1_000);
    s = applyUpdate(s, tool("call-1"), 2_000);
    s = applyUpdate(s, tool("call-2"), 2_100);
    s = waitingOn(s, "call-1", 3_000);
    s = waitingOn(s, "call-2", 3_500);
    const settled = settleEveryWait(s, 8_000);
    const waits = settled.items.flatMap((i) => (i.kind === "tool" ? (i.waits ?? []) : []));
    expect(waits).toEqual([
      { from: 3_000, to: 8_000 },
      { from: 3_500, to: 8_000 },
    ]);
  });
});

describe("a turn's usage samples", () => {
  const usage = (inputTokens: number, outputTokens: number, cost: number) => ({
    kind: "usage" as const,
    usage: { used: inputTokens, size: 200_000, estimated: false, inputTokens, outputTokens, cost },
  });

  test("what the engine reported while a turn ran is kept on its footer", () => {
    let s = beginTurn(emptyThread("s", "/p"), "hi", 1_000);
    s = applyUpdate(s, usage(1_000, 100, 0.01), 1_500);
    s = applyUpdate(s, usage(1_900, 180, 0.03), 2_500);
    s = finishTurn(s, "completed", 4_000);
    const end = s.items.at(-1)!;
    expect(end).toMatchObject({ kind: "turnEnd", startedAt: 1_000, at: 4_000, elapsedMs: 3_000 });
    const turn = end.kind === "turnEnd" ? end.usage : undefined;
    expect(turn?.samples.map((sample) => sample.at)).toEqual([1_500, 2_500]);
    expect(turn?.samples[1]?.usage.inputTokens).toBe(1_900);
  });

  test("a thread with no earlier usage starts its first turn from zero", () => {
    const s = finishTurn(beginTurn(emptyThread("s", "/p"), "hi", 1_000), "completed", 2_000);
    const end = s.items.at(-1);
    expect(end?.kind === "turnEnd" ? end.usage?.before : undefined).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    });
  });

  test("a loaded thread starts from the usage it already had", () => {
    let state = emptyThread("s", "/p");
    state = {
      ...state,
      usage: { used: 10, size: 200_000, estimated: false, inputTokens: 60_000, outputTokens: 2_000 },
    };
    state = finishTurn(beginTurn(state, "one", 1_000), "completed", 2_000);
    let s = beginTurn(state, "two", 3_000);
    s = finishTurn(s, "completed", 4_000);
    const end = s.items.at(-1);
    expect(end?.kind === "turnEnd" ? end.usage?.before?.inputTokens : undefined).toBe(60_000);
  });

  test("a usage update outside a turn is the session's, not a turn's", () => {
    let s = emptyThread("s", "/p");
    s = applyUpdate(s, usage(1_000, 100, 0.01), 1_500);
    expect(isRunning(s)).toBe(false);
    expect(s.usage?.inputTokens).toBe(1_000);
  });
});

describe("helpers", () => {
  test("line diff keeps context and numbers lines", () => {
    const lines = diffLines({
      path: "f",
      oldText: "a\nb\nc",
      newText: "a\nB\nc\nd",
      oldStart: 10,
      newStart: 10,
    });
    expect(lines.map((l) => `${l.kind[0]}${l.text}`)).toEqual(["ca", "rb", "aB", "cc", "ad"]);
    expect(lines[4]).toMatchObject({ newNumber: 13 });
    expect(
      diffCounts([{ path: "f", oldText: "a\nb\nc", newText: "a\nB\nc\nd", oldStart: 1, newStart: 1 }]),
    ).toEqual({ added: 2, removed: 1 });
  });

  test("a whole-file edit counts and shows only what changed", () => {
    // Antigravity sends the whole file before and after each edit.
    const before = Array.from({ length: 2000 }, (_, i) => `line ${i}`);
    const after = [...before];
    after[1000] = "changed";
    const diff = {
      path: "f",
      oldText: before.join("\n"),
      newText: after.join("\n"),
      oldStart: 1,
      newStart: 1,
    };
    expect(diffCounts([diff])).toEqual({ added: 1, removed: 1 });
    const lines = diffLines(diff);
    expect(lines.map((l) => l.kind)).toEqual([
      "context",
      "context",
      "context",
      "removed",
      "added",
      "context",
      "context",
      "context",
    ]);
    expect(lines[3]).toMatchObject({ text: "line 1000", oldNumber: 1001 });
    expect(lines[4]).toMatchObject({ text: "changed", newNumber: 1001 });
    expect(lines[7]).toMatchObject({ oldNumber: 1004, newNumber: 1004 });
  });

  test("a created file is all additions", () => {
    expect(
      diffLines({ path: "f", newText: "x\ny", oldStart: 1, newStart: 1 }).every((l) => l.kind === "added"),
    ).toBe(true);
  });

  test("durations and thought headings", () => {
    expect(formatDuration(12_000)).toBe("12s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(thoughtHeadings("**Reading**\ntext **Editing files**")).toEqual(["Reading", "Editing files"]);
    expect(thoughtPreview("**Reading**\ntext **Editing files**")).toBe("Reading · Editing files");
    expect(
      thoughtPreview(
        "I'm thinking through how to approach this.\n\nInspecting `pullWatch.ts` first. Then tests.",
      ),
    ).toBe("Inspecting pullWatch.ts first.");
    expect(thoughtPreview("I'm thinking through how to approach this.")).toBeUndefined();
  });
});

describe("folding a batch", () => {
  const updates: SessionUpdate[] = [];
  for (let i = 0; i < 50; i++) {
    updates.push({ kind: "user", text: `q${i}` });
    updates.push({ kind: "thought", text: "**T**", summary: true });
    updates.push({ kind: "toolCall", id: `c${i}`, title: "rg", diffs: [] });
    updates.push({ kind: "toolCallUpdate", id: `c${i}`, status: "completed", outputDelta: "ok", diffs: [] });
    updates.push({ kind: "agent", text: "Hel" });
    updates.push({ kind: "agent", text: "lo" });
  }

  test("gives the same thread as folding one update at a time", () => {
    const plain = apply(updates);
    let batched = emptyThread("s", "/p");
    foldingBatch(() => {
      batched = apply(updates, batched);
    });
    const shape = (s: typeof plain) => ({
      items: s.items.map(({ id: _id, ...rest }) => rest),
      tools: Object.keys(s.toolIndex).length,
    });
    expect(shape(batched)).toEqual(shape(plain));
  });

  test("never changes arrays made before the batch", () => {
    const before = apply(updates.slice(0, 6));
    const items = before.items;
    const copy = items.slice();
    const toolIndex = { ...before.toolIndex };
    foldingBatch(() => {
      apply(updates.slice(6), before);
    });
    expect(before.items).toBe(items);
    expect(items).toEqual(copy);
    expect(before.toolIndex).toEqual(toolIndex);
  });

  test("arrays from a finished batch are not changed by the next one", () => {
    let first = emptyThread("s", "/p");
    foldingBatch(() => {
      first = apply(updates.slice(0, 6), first);
    });
    const length = first.items.length;
    foldingBatch(() => {
      apply(updates.slice(6, 12), first);
    });
    expect(first.items.length).toBe(length);
  });

  test("a streamed chunk closes only the open thought at the tail", () => {
    const s = apply([
      { kind: "thought", text: "a", summary: false },
      { kind: "agent", text: "x" },
      { kind: "thought", text: "b", summary: false },
      { kind: "user", text: "next" },
    ]);
    expect(s.items.filter((i) => i.kind === "thought").every((t) => t.kind === "thought" && t.done)).toBe(
      true,
    );
  });
});

describe("sidebar times", () => {
  test("a running turn's clock", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(42_900)).toBe("0:42");
    expect(formatClock(12 * 60_000 + 3_000)).toBe("12:03");
    expect(formatClock(3_723_000)).toBe("1:02:03");
  });

  test("a compact age", () => {
    const now = 10 * 86_400_000;
    expect(shortAge(undefined, now)).toBe("");
    expect(shortAge(now - 30_000, now)).toBe("now");
    expect(shortAge(now - 5 * 60_000, now)).toBe("5m");
    expect(shortAge(now - 3 * 3_600_000, now)).toBe("3h");
    expect(shortAge(now - 2 * 86_400_000, now)).toBe("2d");
  });
});

describe("the last thing said", () => {
  const said = (id: string, text: string): TranscriptItem => ({ kind: "assistant", id, text });
  test("the newest message or answer, with its steps and pictures left out", () => {
    expect(
      lastWords([
        { kind: "user", id: "u", text: "run the tests" },
        said("a1", "On it."),
        { kind: "tool", id: "t", title: "bun test", status: "completed", diffs: [] },
        { kind: "turnEnd", id: "e", elapsedMs: 1000, outcome: "completed" },
      ]),
    ).toBe("On it.");
    // A picture is a marker in the text: the preview quotes the words around it.
    expect(lastWords([{ kind: "user", id: "u", text: "what is this? ![image](file:///tmp/a.png)" }])).toBe(
      "what is this?",
    );
    expect(lastWords([said("a", "I wrote `LoginForm`, **but** see [the log](https://x.example).")])).toBe(
      "I wrote LoginForm, but see the log.",
    );
    expect(lastWords([said("a", "```\nbun test\n```")])).toContain("bun test");
    expect(lastWords([])).toBeUndefined();
    expect(lastWords(undefined)).toBeUndefined();
  });

  test("one line, however it was written, and cut when it is long", () => {
    expect(lastWords([said("a", "  two\n lines\tand  spaces ")])?.replace(/\s+/g, " ")).toBe(
      "two lines and spaces",
    );
    const long = lastWords([said("a", "x".repeat(400))])!;
    expect(long).toHaveLength(220);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("the working line", () => {
  const user = { kind: "user", id: "u", text: "go" } as const;
  test("says what the newest step of the turn does", () => {
    expect(workingLabel([user])).toBe("Working");
    expect(
      workingLabel([
        user,
        {
          kind: "thought",
          id: "t",
          text: "**Reading the code**\n…\n**Planning the fix**",
          summary: false,
          startedAt: 0,
          done: false,
        },
      ]),
    ).toBe("Thinking · Planning the fix");
    expect(
      workingLabel([
        user,
        {
          kind: "tool",
          id: "x",
          title: "bash",
          toolKind: "execute",
          summary: "bun test",
          status: "in_progress",
          diffs: [],
        },
      ]),
    ).toBe("Running bun test");
    expect(workingLabel([user, { kind: "assistant", id: "a", text: "Here" }])).toBe("Writing the reply");
    expect(
      workingLabel([
        user,
        { kind: "thought", id: "t", text: "done", summary: false, startedAt: 0, done: true },
      ]),
    ).toBe("Working");
  });
});

describe("compaction", () => {
  test("a harness's compaction card becomes one quiet row", () => {
    const update = parseSessionUpdate({
      sessionId: "s",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Context compacted: Codex summarized the conversation.\n\nSummary…" },
        _meta: { rustcode: { kind: "compaction" } },
      },
    });
    expect(update.kind).toBe("compaction");
    const state = applyUpdate(emptyThread("s", "/p"), update);
    expect(state.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "info",
      text: "Context compacted: Codex summarized the conversation.",
    });
  });

  const phase = (phase: string, text: string) =>
    parseSessionUpdate({
      sessionId: "s",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        _meta: { rustcode: { kind: "compaction", phase } },
      },
    });

  test("a compaction shows while it runs and its card takes the row's place", () => {
    const started = phase("started", "Compacting context…");
    expect(started).toEqual({ kind: "compaction", text: "Compacting context…", phase: "started" });
    // A card with no phase is a finished compaction, as before.
    expect(
      parseSessionUpdate({
        sessionId: "s",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Done" },
          _meta: { rustcode: { kind: "compaction" } },
        },
      }),
    ).toMatchObject({ phase: "completed" });

    const running = apply([{ kind: "user", text: "go" }], emptyThread("s", "/p"));
    const during = applyUpdate(running, started);
    expect(during.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "info",
      text: "Compacting context…",
      progress: true,
    });
    // Announced twice (the engine and the app both do), it is one row.
    expect(applyUpdate(during, started).items).toHaveLength(during.items.length);

    // Text that arrives meanwhile goes below it; the card still takes the row's place.
    const later = applyUpdate(during, { kind: "agent", text: "More." });
    const done = applyUpdate(
      later,
      phase("completed", "History compacted: reduced context from 9 to 3 tokens."),
    );
    expect(done.items.map((item) => item.kind)).toEqual(later.items.map((item) => item.kind));
    expect(done.items.some((item) => item.kind === "notice" && item.progress)).toBe(false);
    expect(done.items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "info",
      text: "History compacted: reduced context from 9 to 3 tokens.",
    });
  });

  test("a compaction that failed says why, in the row that was running", () => {
    const during = applyUpdate(emptyThread("s", "/p"), phase("started", "Compacting context…"));
    const failed = applyUpdate(during, phase("failed", "Context compaction failed: timed out"));
    expect(failed.items).toHaveLength(1);
    expect(failed.items[0]).toMatchObject({
      kind: "notice",
      tone: "error",
      text: "Context compaction failed: timed out",
    });
    expect(failed.items[0]).not.toHaveProperty("progress");
    // A failure nobody announced still shows.
    expect(applyUpdate(emptyThread("s", "/p"), phase("failed", "Nothing to compact.")).items).toHaveLength(1);
  });

  test("a skipped compaction replaces its spinner with a neutral notice", () => {
    const during = applyUpdate(emptyThread("s", "/p"), phase("started", "Compacting context…"));
    const skipped = applyUpdate(during, phase("skipped", "Nothing to compact yet."));
    expect(skipped.items).toHaveLength(1);
    expect(skipped.items[0]).toMatchObject({
      kind: "notice",
      tone: "info",
      text: "Nothing to compact yet.",
    });
    expect(skipped.items[0]).not.toHaveProperty("progress");
  });

  test("a running compaction does not outlive its turn", () => {
    const during = applyUpdate(
      { ...emptyThread("s", "/p"), turn: { kind: "user" as const, startedAt: 0 } },
      phase("started", "Compacting context…"),
    );
    const stopped = finishTurn(during, "cancelled", 2_000);
    expect(stopped.items.some((item) => item.kind === "notice")).toBe(false);
    const completed = finishTurn(during, "completed", 2_000);
    expect(completed.items.some((item) => item.kind === "notice")).toBe(false);
    const failed = finishTurn(during, "failed", 2_000, "The provider refused");
    expect(failed.items.find((item) => item.kind === "notice")).toMatchObject({
      tone: "error",
      text: "Context compaction failed: The provider refused",
    });
    // The app's own turn leaves the row to the store, which knows whether the context moved.
    expect(finishTurn(during, "completed", 2_000, undefined, true).items.at(-1)).toMatchObject({
      progress: true,
    });
    // No compaction, no row: a failed turn adds nothing about one.
    expect(
      finishTurn(
        { ...emptyThread("s", "/p"), turn: { kind: "user" as const, startedAt: 0 } },
        "failed",
        2_000,
        "x",
      ).items.some((i) => i.kind === "notice"),
    ).toBe(false);
  });

  /** A thread whose last turn wrote an answer and ended. */
  const answered = () =>
    finishTurn(
      apply(
        [
          { kind: "user", text: "which build?" },
          { kind: "agent", text: "The one from #3183." },
        ],
        emptyThread("s", "/p"),
      ),
      "completed",
      1_200,
    );

  test("a quiet turn writes no rows, so the answer above it stays the last one", () => {
    const before = answered();
    const quiet = beginQuietTurn(before, 1_300);
    expect(isQuiet(quiet)).toBe(true);
    expect(quiet.items).toEqual(before.items);

    const during = [
      { kind: "thought", text: "Summarizing", summary: false },
      {
        kind: "toolCall",
        id: "c1",
        title: "Compact conversation",
        status: "in_progress",
        diffs: [],
      },
      { kind: "toolCallUpdate", id: "c1", status: "completed", diffs: [] },
      { kind: "agent", text: "A summary of the thread." },
    ] satisfies SessionUpdate[];
    const state = during.reduce((s, u) => applyUpdate(s, u, 1_400), quiet);
    expect(state.items).toEqual(before.items);
    // The notice is the one row it leaves, below the answer.
    const notice = applyUpdate(state, { kind: "compaction", text: "Compacted automatically." }, 1_400);
    expect(notice.items.map((item) => item.kind)).toEqual([...before.items.map((i) => i.kind), "notice"]);

    // Its end is quiet too: no second footer, and the flag is gone.
    const ended = finishTurn(notice, "completed", 1_500, undefined, true);
    expect(isQuiet(ended)).toBe(false);
    expect(ended.items.at(-1)).toMatchObject({ kind: "notice", text: "Compacted automatically." });
  });

  test("a quiet turn leaves the answer's own turn end where it was", () => {
    const before = answered();
    // The previous turn left its timing open (the reply carried it, no message followed):
    // the quiet turn closes it before it starts, so the answer keeps its footer.
    const open = { ...before, items: before.items.filter((i) => i.kind !== "turnEnd") };
    const quiet = beginQuietTurn(
      { ...open, pendingTurn: { id: "t1", elapsedMs: 800, at: 1_250, outcome: "completed" } },
      1_300,
    );
    expect(quiet.items.at(-1)).toMatchObject({ kind: "turnEnd", elapsedMs: 800, at: 1_250 });
    expect(quiet.items.filter((i) => i.kind === "assistant")).toHaveLength(1);
  });

  test("a call from an earlier turn keeps updating while the quiet turn runs", () => {
    const parked = apply(
      [
        { kind: "user", text: "run the tests" },
        {
          kind: "toolCall",
          id: "bg1",
          title: "bun test",
          status: "in_progress",
          diffs: [],
        },
      ],
      emptyThread("s", "/p"),
    );
    const quiet = beginQuietTurn(parked, 1_000);
    const state = applyUpdate(
      quiet,
      { kind: "toolCallUpdate", id: "bg1", status: "completed", output: "ok", diffs: [] },
      1_100,
    );
    const row = state.items.find((item) => item.kind === "tool");
    expect(row).toMatchObject({ status: "completed", output: "ok" });
  });
});

describe("auto-settle", () => {
  test("a thread untouched for three days settles", () => {
    const now = 10 * 86_400_000;
    expect(idleSettled(undefined, now)).toBe(false);
    expect(idleSettled(now - 2 * 86_400_000, now)).toBe(false);
    expect(idleSettled(now - 3 * 86_400_000, now)).toBe(true);
  });
});

describe("a turn the engine wakes", () => {
  test("runs again with a quiet line, preserving outstanding background work", () => {
    const parked = { ...finishTurn(beginTurn(emptyThread("s", "/p"), "go", 0), "completed", 5), waiting: 2 };
    const woken = wakeTurn(parked, 10);
    expect(woken).toMatchObject({ turn: { kind: "woken", startedAt: 10 }, waiting: 2 });
    expect(woken.items.at(-1)).toMatchObject({
      kind: "notice",
      tone: "info",
      // It says what happened, not what the turn then does with it.
      text: "Background task finished",
    });
    // Already running (the prompt has not answered yet): nothing to add.
    const running = beginTurn(emptyThread("s", "/p"), "go", 0);
    expect(wakeTurn(running, 10).items).toHaveLength(running.items.length);
    expect(isWoken(finishTurn(woken, "completed", 20))).toBe(false);
  });
});

describe("Claude Code subagents", () => {
  const call = (body: Record<string, unknown>) =>
    parseSessionUpdate({ sessionId: "s", update: { sessionUpdate: "tool_call", ...body } } as never);
  const agent = call({
    toolCallId: "a1",
    title: "Map the code",
    status: "in_progress",
    rawInput: { description: "Map the code", subagent_type: "Explore" },
    _meta: { claudeCode: { toolName: "Agent" } },
  });
  const step = call({
    toolCallId: "s1",
    title: "Read Composer.tsx",
    kind: "read",
    status: "in_progress",
    _meta: { claudeCode: { toolName: "Read", parentToolUseId: "a1" } },
  });

  test("its steps fold under the call that started it", () => {
    let t = beginTurn(emptyThread("s", "/p"), "go");
    t = applyUpdate(applyUpdate(t, agent), step);
    const { items, steps } = splitSubagentSteps(t.items);
    expect(items.some((i) => i.id === "s1")).toBe(false);
    expect(steps.get("a1")?.map((i) => i.id)).toEqual(["s1"]);
  });

  test("the working line names the agent, not its step", () => {
    let t = beginTurn(emptyThread("s", "/p"), "go");
    t = applyUpdate(applyUpdate(t, agent), step);
    expect(workingLabel(t.items)).toBe("Explore · Map the code");
  });

  const result = (body: Record<string, unknown>) =>
    parseSessionUpdate({
      sessionId: "s",
      update: { sessionUpdate: "tool_call_update", ...body },
    } as never);

  test("a subagent sent to the background keeps working until the turn ends", () => {
    let t = beginTurn(emptyThread("s", "/p"), "go");
    t = applyUpdate(t, agent);
    t = applyUpdate(
      t,
      result({
        toolCallId: "a1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Async agent launched successfully." } }],
      }),
    );
    expect(t.items.at(-1)).toMatchObject({ status: "in_progress", background: "agent" });
    t = finishTurn(t, "completed");
    expect(t.items.find((i) => i.id === "a1")).toMatchObject({ status: "completed" });
  });

  test("a backgrounded command is done when it returns, and says where its work went", () => {
    let t = beginTurn(emptyThread("s", "/p"), "go");
    t = applyUpdate(t, call({ toolCallId: "b1", title: "npm test", kind: "execute", status: "in_progress" }));
    t = applyUpdate(
      t,
      result({
        toolCallId: "b1",
        status: "completed",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "```console\nCommand running in background with ID: bc82qcgu4.\n```",
            },
          },
        ],
        _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } } },
      }),
    );
    // The call answered: no spinner waits on a task update that may never come.
    expect(t.items.find((i) => i.id === "b1")).toMatchObject({
      status: "completed",
      background: "command",
      output: "Command running in background with ID: bc82qcgu4.",
    });
    // The turn ending, and a task ending later, leave the row as it answered.
    t = finishTurn(t, "completed");
    t = applyUpdate(t, result({ toolCallId: "b1", status: "completed" }));
    expect(t.items.find((i) => i.id === "b1")).toMatchObject({
      status: "completed",
      background: "command",
      output: "Command running in background with ID: bc82qcgu4.",
    });
  });

  test("a backgrounded command that failed is a failed row, not a spinner", () => {
    let t = beginTurn(emptyThread("s", "/p"), "go");
    t = applyUpdate(t, call({ toolCallId: "b1", title: "npm test", kind: "execute", status: "in_progress" }));
    t = applyUpdate(
      t,
      result({
        toolCallId: "b1",
        status: "failed",
        _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } } },
      }),
    );
    expect(t.items.find((i) => i.id === "b1")).toMatchObject({ status: "failed", background: "command" });
  });

  test("a replayed background launch is over", () => {
    let t = applyUpdate(emptyThread("s", "/p"), agent);
    t = applyUpdate(
      t,
      result({
        toolCallId: "a1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Async agent launched successfully." } }],
      }),
    );
    expect(t.items.at(-1)).toMatchObject({ status: "completed" });
  });

  test("a RustCode spawn_agent call is a subagent too", () => {
    const t = applyUpdate(
      emptyThread("s", "/p"),
      call({
        toolCallId: "r1",
        title: "spawn_agent",
        rawInput: { task: "Map the code\nmore", agent_type: "explorer" },
      }),
    );
    expect(subagentOf(t.items[0]!)).toEqual({ name: "explorer", task: "Map the code" });
  });

  test("a step whose parent is unknown stays in the thread", () => {
    let t = beginTurn(emptyThread("s", "/p"), "go");
    t = applyUpdate(t, step);
    expect(splitSubagentSteps(t.items).items.some((i) => i.id === "s1")).toBe(true);
  });
});

describe("a model or effort change", () => {
  const change = (from: string, to: string) =>
    parseSessionUpdate({
      sessionId: "s",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Changed model to ${to}` },
        _meta: {
          rustcode: { kind: "switch", model_from: from, model_to: to, effort_from: "low", effort_to: "low" },
        },
      },
    } as never);

  test("draws a divider where it happened, not reply text", () => {
    const t = applyUpdate(emptyThread("s", "/p"), change("a", "b"));
    expect(t.items).toEqual([
      expect.objectContaining({
        kind: "switch",
        change: expect.objectContaining({ modelFrom: "a", modelTo: "b" }),
      }),
    ]);
  });

  test("picks in a row show as the latest one", () => {
    const t = applyUpdate(applyUpdate(emptyThread("s", "/p"), change("a", "b")), change("a", "c"));
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ change: { modelFrom: "a", modelTo: "c" } });
  });

  test("undoing the pick removes the divider", () => {
    const t = applyUpdate(applyUpdate(emptyThread("s", "/p"), change("a", "b")), change("a", "a"));
    expect(t.items).toEqual([]);
  });
});

describe("a harness switch", () => {
  test("draws a divider where the thread moved", () => {
    const update = parseSessionUpdate({
      sessionId: "s",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switched from Claude Code to Codex" },
        _meta: { rustcode: { kind: "handoff", from: "claude-code", to: "codex", model: "gpt-6-luna" } },
      },
    } as never);
    const t = applyUpdate(emptyThread("s", "/p"), update);
    expect(t.items).toEqual([
      expect.objectContaining({ kind: "handoff", from: "claude-code", to: "codex", model: "gpt-6-luna" }),
    ]);
  });

  test("keeps both account names when the harness stays the same", () => {
    const update = parseSessionUpdate({
      sessionId: "s",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switched accounts" },
        _meta: {
          rustcode: {
            kind: "handoff",
            from: "claude-code",
            to: "claude-code",
            from_account: "Work",
            to_account: "Personal",
          },
        },
      },
    } as never);
    const thread = applyUpdate(emptyThread("s", "/p"), update);
    expect(thread.items).toEqual([
      expect.objectContaining({ kind: "handoff", fromAccount: "Work", toAccount: "Personal" }),
    ]);
  });
});

describe("checkCommands", () => {
  test("finds the checks a command line runs", () => {
    expect(checkCommands("/bin/zsh -lc 'bun --version && bun test'")).toEqual(["bun test"]);
    expect(checkCommands("cargo clippy --all-targets -- -D warnings")).toEqual([
      "cargo clippy --all-targets -- -D warnings",
    ]);
    expect(checkCommands("bun run check")).toEqual(["bun run check"]);
    expect(checkCommands("npx tsc --noEmit; pytest -q")).toEqual(["npx tsc --noEmit", "pytest -q"]);
    expect(checkCommands("CI=1 cargo +nightly test -p x")).toEqual(["cargo +nightly test -p x"]);
  });

  test("a word in a path or an option is not a check", () => {
    expect(checkCommands("/bin/zsh -lc 'nl -ba src/queue.test.ts'")).toEqual([]);
    expect(checkCommands("git diff --check")).toEqual([]);
    expect(checkCommands("cat build/test.log")).toEqual([]);
    expect(checkCommands("bun --version")).toEqual([]);
  });
});

describe("the threads a run of start_session calls started", () => {
  const started = (target: string, message: string): Link => ({
    id: `o/${target}`,
    orchestrator: "o",
    target,
    orchestratorTitle: "Orchestrator",
    targetTitle: target,
    message,
    state: "working",
    started: true,
    createdAt: 1,
  });
  const call = (
    id: string,
    input: Record<string, string>,
    output?: string,
  ): Extract<TranscriptItem, { kind: "tool" }> => ({
    kind: "tool",
    id,
    title: "start_session",
    status: output ? "completed" : "in_progress",
    input,
    output,
    diffs: [],
  });
  const targets = (items: TranscriptItem[], links: Link[]) =>
    [...startedLinks(items, links)].map(([id, link]) => [id, link.target]);

  test("standalone starts, delegates and repeated messages keep their call order", () => {
    const message = { ...call("m", { thread_id: "t", message: "Review it" }, "ok"), title: "message_thread" };
    const actions = threadActions(
      [
        call("a", { title: "Standalone" }, '{"thread_id":"t"}'),
        call("b", {}, '{"thread_id":"d"}'),
        message,
        { ...message, id: "failed", status: "failed" },
        { ...message, id: "again" },
        { ...message, id: "status", title: "thread_status" },
      ],
      [started("d", "Delegate")],
    );
    expect([...actions.keys()]).toEqual(["a", "b", "m", "again"]);
    expect(actions.has("status")).toBe(false);
    expect(actions.get("a")).toMatchObject({ title: "Standalone", target: "t" });
    expect(actions.get("b")?.link?.target).toBe("d");
    expect(actions.get("again")).toMatchObject({ detail: "Review it", status: "Message sent" });
  });

  test("a call that answered names its thread; one still starting matches its prompt", () => {
    const links = [started("t1", "Map the code"), started("t2", "Write tests")];
    const items = [
      call("c1", { prompt: "Map the code" }, '{"session_id":"t1","link_id":"o/t1"}'),
      call("c2", { prompt: "Write tests" }),
    ];
    expect(targets(items, links)).toEqual([
      ["c1", "t1"],
      ["c2", "t2"],
    ]);
  });

  test("two calls that asked the same thing take one link each, newest first", () => {
    const links = [started("t1", "Map the code"), started("t2", "Map the code")];
    const items = [call("c1", { prompt: "Map the code" }), call("c2", { prompt: "Map the code" })];
    expect(targets(items, links)).toEqual([
      ["c1", "t2"],
      ["c2", "t1"],
    ]);
  });

  test("a follow-up message to a thread a call started never takes that call's row", () => {
    // The book keeps the message link too: the row still shows the thread the call started.
    const start = started("t1", "Map the code");
    const followUp: Link = {
      ...start,
      id: "o/follow",
      message: "And the tests",
      state: "working",
      started: false,
      createdAt: 2,
    };
    const items = [call("c1", { prompt: "Map the code" }, '{"session_id":"t1","link_id":"o/t1"}')];
    expect(targets(items, [followUp, start])).toEqual([["c1", "t1"]]);
    expect([...startedLinks(items, [followUp, start]).values()][0]!.id).toBe("o/t1");
  });

  test("a message to another thread takes its own link, as a start does", () => {
    const start = started("t1", "Map the code");
    const message: Link = { ...start, id: "o/m1", target: "t2", message: "Rename it", started: false };
    const items: TranscriptItem[] = [
      call("c1", { prompt: "Map the code" }, '{"session_id":"t1","link_id":"o/t1"}'),
      {
        ...call("m1", { session_id: "t2", message: "Rename it" }),
        title: "mcp__rustcode__message_thread",
      } as TranscriptItem,
    ];
    expect(targets(items, [start, message])).toEqual([
      ["c1", "t1"],
      ["m1", "t2"],
    ]);
    const answered = { ...items[1]!, status: "completed", output: '{"link_id":"o/m1"}' } as TranscriptItem;
    expect(targets([answered], [start, message])).toEqual([["m1", "t2"]]);
  });

  test("one link is one row: a second call naming the same thread shows none", () => {
    const links = [started("t1", "Map the code")];
    const items = [
      call("c1", { prompt: "Map the code" }, '{"session_id":"t1","link_id":"o/t1"}'),
      call("c2", { prompt: "Map the code" }, '{"session_id":"t1","link_id":"o/t1"}'),
    ];
    // The first call keeps the thread: the card and the strip show that one row, not two.
    expect(targets(items, links)).toEqual([["c1", "t1"]]);
  });

  test("a call whose link is gone is left out, and another tool never matches one", () => {
    const links = [started("t1", "Map the code")];
    expect(targets([call("c1", { prompt: "Something else" })], links)).toEqual([]);
    const messaged: TranscriptItem = {
      kind: "tool",
      id: "c2",
      title: "message_session",
      status: "completed",
      input: { prompt: "Map the code" },
      diffs: [],
    };
    expect(targets([messaged], links)).toEqual([]);
  });
});

describe("a subagent row's text", () => {
  const tool = (body: Record<string, unknown>) => {
    const update = parseSessionUpdate({
      sessionId: "s",
      update: { sessionUpdate: "tool_call", ...body },
    } as never);
    const item = applyUpdate(emptyThread("s", "/p"), update).items.at(-1);
    if (item?.kind !== "tool") throw new Error("not a tool call");
    return item;
  };

  test("the tags a harness puts at the head of an answer are dropped", () => {
    const tagged = "<tools-used-before-summary>WebFetch</tools-used-before-summary>\n\nFound the file.";
    expect(stripHarnessMarkup(tagged)).toBe("Found the file.");
    expect(stripHarnessMarkup("<system-reminder>be careful</system-reminder>\nDone.")).toBe("Done.");
    expect(
      stripHarnessMarkup(
        "<tools-used-before-summary>Read</tools-used-before-summary>\n<system-reminder>note</system-reminder>\nDone.",
      ),
    ).toBe("Done.");
  });

  test("an answer that is only the tag leaves nothing to show", () => {
    expect(stripHarnessMarkup("<tools-used-before-summary>WebFetch</tools-used-before-summary>\n")).toBe("");
  });

  test("a tag named mid-text, or any other markup, stays", () => {
    const answer = "The `<tools-used-before-summary>` tag wraps the tools a subagent used.";
    expect(stripHarnessMarkup(answer)).toBe(answer);
    const xml = "<answer>\nA real reply about <system-reminder> tags.\n</answer>";
    expect(stripHarnessMarkup(xml)).toBe(xml);
  });

  test("an open row with no steps shows a refused call's one-line reason", () => {
    const denied = "Permission for this action was denied by the Claude Code auto mode classifier.";
    expect(subagentAnswerUnfolds(denied, 0, denied)).toBe(true);
    expect(subagentAnswerUnfolds("Found it.", 3, "Found it.")).toBe(false);
    expect(subagentAnswerUnfolds("Found it.\nIn src/app.ts.", 3, "Found it.")).toBe(true);
    expect(subagentAnswerUnfolds("A".repeat(200), 3, `${"A".repeat(119)}…`)).toBe(true);
    expect(subagentAnswerUnfolds(undefined, 0, undefined)).toBe(false);
  });

  test("a generic agent name gives way to the task; a specific one stays", () => {
    expect(subagentTitle("Agent", "Locate desktop UI code\nand more")).toBe("Locate desktop UI code");
    expect(subagentTitle("Task", "Map the code")).toBe("Map the code");
    expect(subagentTitle("Explore", "Map the code")).toBe("Explore");
    expect(subagentTitle("Agent", "  ")).toBe("Agent");
  });

  test("a read step names the file", () => {
    const item = tool({
      toolCallId: "r1",
      title: "Read",
      kind: "read",
      status: "in_progress",
      rawInput: { file_path: "/repo/apps/desktop/src/ui/Lightbox.tsx" },
    });
    expect(agentStepLabel(item)).toBe("Reading Lightbox.tsx");
    const titled = tool({
      toolCallId: "r2",
      title: "Read Composer.tsx",
      kind: "read",
      status: "in_progress",
      rawInput: {},
    });
    expect(agentStepLabel(titled)).toBe("Reading Composer.tsx");
    const bare = tool({ toolCallId: "r3", title: "Read", kind: "read", status: "in_progress" });
    expect(agentStepLabel(bare)).toBe("Reading a file");
  });

  test("a search step names what it looks for", () => {
    const item = tool({
      toolCallId: "g1",
      title: "Grep",
      kind: "search",
      status: "in_progress",
      rawInput: { pattern: "focusComposer" },
    });
    expect(agentStepLabel(item)).toBe("Searching for focusComposer");
  });

  test("a shell step drops the cd prefix and keeps the command and its first argument", () => {
    const item = tool({
      toolCallId: "b1",
      title: "Bash",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "cd /Users/lagos/code/rustcode/apps/desktop/src && grep -rnE 'status|state' ." },
    });
    expect(agentStepLabel(item)).toBe("Running grep -rnE …");
    const short = tool({
      toolCallId: "b2",
      title: "Bash",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "bun test src/ui" },
    });
    expect(agentStepLabel(short)).toBe("Running bun test …");
  });

  test("a shell step with a long or unterminated quoted value is labelled quickly", () => {
    const started = performance.now();
    expect(shortCommand(`A="${"\\!".repeat(5000)}`)).toBe("");
    expect(shortCommand(`A= A=${'"" A='.repeat(5000)}`)).toBe("");
    expect(shortCommand(`TOKEN="a \\"quoted\\" secret" B=x"y z"w cargo test`)).toBe("cargo test");
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("a shell step never shows a raw line with its variables and paths", () => {
    expect(shortCommand("F=/private/tmp/rc-1234/out.txt; cargo test -p rustcode-engine > $F")).toBe(
      "cargo test …",
    );
    expect(shortCommand("RUST_LOG=debug cargo build")).toBe("cargo build");
    expect(shortCommand("export PATH=/opt/bin:$PATH && /usr/local/bin/git status")).toBe("git status");
    expect(shortCommand("env A=1 B=2 node script.js")).toBe("node …");
    expect(shortCommand("bun run /Users/lagos/code/rustcode/scripts/check.ts")).toBe("bun run …");
    expect(shortCommand("`bun test`")).toBe("bun test");
    expect(shortCommand("TOKEN='private value' cargo test")).toBe("cargo test");
    expect(shortCommand("export API_KEY=private-value")).toBe("");
    expect(shortCommand("env -S 'API_KEY=private-value cargo test'")).toBe("");
    expect(shortCommand("cat /private/tmp/private-file")).toBe("cat …");
    expect(shortCommand("echo private-value")).not.toContain("private-value");
    expect(shortCommand("curl https://user:private-value@example.com")).toBe("curl …");
    expect(shortCommand("curl https://user:private-value@example.com")).not.toContain("private-value");
    expect(shortCommand("echo 'API_KEY=private-value'")).not.toContain("private-value");
    // Nothing a reader would recognise is left: the row says "Running a command".
    expect(shortCommand("F=/private/tmp/rc-1234/out.txt")).toBe("");
    expect(shortCommand('"$CMD" --flag')).toBe("");
    const raw = tool({
      toolCallId: "b3",
      title: "F=/private/tmp/rc-1234/out.txt",
      kind: "execute",
      status: "in_progress",
    });
    expect(agentStepLabel(raw)).toBe("Running a command");
    const bare = tool({ toolCallId: "b4", title: "Bash", kind: "execute", status: "in_progress" });
    expect(agentStepLabel(bare)).toBe("Running a command");
  });

  test("a delegate row's working line is the short step", () => {
    const user = { kind: "user", id: "u", text: "go" } as const;
    const step = tool({
      toolCallId: "b5",
      title: "F=/private/tmp/x; cd /tmp && cargo test -p engine",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "F=/private/tmp/x; cd /tmp && cargo test -p engine" },
    });
    expect(workingLabel([user, step], true)).toBe("Running cargo test …");
  });

  test("a step the row has no shorter form for keeps its label", () => {
    const item = tool({
      toolCallId: "w1",
      title: "WebFetch",
      status: "in_progress",
      rawInput: { url: "https://example.com" },
    });
    expect(agentStepLabel(item)).toBe("WebFetch");
  });
});

describe("messageTime", () => {
  const now = new Date(2026, 10, 4, 15, 0).getTime();
  test("says the day once it is not today", () => {
    const at = (d: Date) => messageTime(d.getTime(), now);
    expect(at(new Date(2026, 10, 4, 9, 30))).not.toMatch(/yesterday|Nov/);
    expect(at(new Date(2026, 10, 3, 23, 59))).toMatch(/^yesterday at /);
    expect(at(new Date(2026, 9, 20, 9, 30))).toMatch(/Oct/);
    expect(at(new Date(2025, 9, 20, 9, 30))).toMatch(/2025/);
    expect(messageTime(undefined, now)).toBe("");
  });
});

describe("newDayMessages", () => {
  const now = new Date(2026, 10, 4, 15, 0).getTime();
  const sent = (id: string, d: Date) => ({ kind: "user" as const, id, text: id, at: d.getTime() });
  test("marks the first message of each day, and the first one only when it is not from today", () => {
    const items = [
      sent("a", new Date(2026, 10, 2, 9, 0)),
      { kind: "assistant" as const, id: "r", text: "ok" },
      sent("b", new Date(2026, 10, 2, 11, 0)),
      sent("c", new Date(2026, 10, 4, 8, 0)),
      sent("d", new Date(2026, 10, 4, 9, 0)),
    ];
    expect([...newDayMessages(items, now)]).toEqual(["a", "c"]);
  });
  test("a thread that started today marks nothing", () => {
    const items = [sent("a", new Date(2026, 10, 4, 9, 0)), sent("b", new Date(2026, 10, 4, 10, 0))];
    expect(newDayMessages(items, now).size).toBe(0);
  });
});

describe("wake turns and the queue they hold", () => {
  test("a wake turn replayed from history is still a wake, never a user message", () => {
    // The engine keeps the text a turn was started with, not the app's flag, so the message marks
    // itself (state/thread.ts `WAKE_MARK`).
    const text = withWakeMark("1 child finished\n\nFinished:\n- link_id a/b · done");
    const s = apply([{ kind: "user", text }]);
    const item = s.items[0];
    expect(item?.kind).toBe("user");
    expect(item?.kind === "user" && item.wake).toBe(true);
    // What the transcript shows is its first line, the summary.
    expect(wakeLine(text)).toBe("1 child finished");
    // A message the user typed is not one.
    expect(apply([{ kind: "user", text: "1 child finished" }]).items[0]).toMatchObject({
      kind: "user",
      wake: undefined,
    });
  });

  test("the app's own continue after a compaction replays as a divider, never a user message", () => {
    // The engine keeps the text, not the app's flag, so the prompt marks itself
    // (state/thread.ts `CONTINUE_MARK`).
    const text = withContinueMark("Continued after compaction\n\nContinue the task where you left off.");
    const replayed = apply([{ kind: "user", text }]).items[0];
    expect(replayed?.kind === "user" && replayed.continued).toBe(true);
    // What the transcript shows is its first line.
    expect(wakeLine(text)).toBe("Continued after compaction");
    // The text is not the user's to recall or retry.
    expect(sentMessages([{ kind: "user", text, continued: true }])).toEqual([]);
    // And it starts a turn like any other, with the thread working again.
    const started = beginTurn(emptyThread("s", "/p"), text);
    expect(isRunning(started)).toBe(true);
    expect(started.items.at(-1)).toMatchObject({ kind: "user", continued: true });
  });

  test("a turn that completed runs the queue on; a stopped or failed one holds it", () => {
    const queued = { id: "q1", text: "next" };
    const running = {
      ...emptyThread("s", "/p"),
      turn: { kind: "user" as const, startedAt: 0 },
      queue: [queued],
    };
    expect(finishTurn(running, "completed").queueHeld).toBeUndefined();
    expect(finishTurn(running, "cancelled").queueHeld).toBe(true);
    expect(finishTurn(running, "failed").queueHeld).toBe(true);
    // Nothing queued: nothing to hold.
    const empty = { ...emptyThread("s", "/p"), turn: { kind: "user" as const, startedAt: 0 } };
    expect(finishTurn(empty, "cancelled").queueHeld).toBeUndefined();
    // A turn starting clears it: the held queue runs again.
    const held = { ...emptyThread("s", "/p"), queueHeld: true, queue: [queued] };
    expect(beginTurn(held, "go").queueHeld).toBeUndefined();
  });
});

describe("thread load lifecycle", () => {
  test("idle and loading are distinct from loaded", () => {
    const idle = emptyThread("load", "/tmp");
    expect(idle.load).toEqual({ phase: "idle" });
    expect(isLoaded(idle)).toBe(false);
    expect(isLoading(idle)).toBe(false);
    const loading: ThreadState = { ...idle, load: { phase: "loading" }, error: "Turn failed" };
    expect(isLoading(loading)).toBe(true);
    const loaded = finishLoad(loading);
    expect(loaded.load).toEqual({ phase: "loaded" });
    expect(isLoading(loaded)).toBe(false);
    expect(loaded.error).toBe("Turn failed");
  });

  test("open failures are separate from turn failures and clear on load completion", () => {
    const failed: ThreadState = {
      ...emptyThread("load", "/tmp"),
      load: { phase: "failed", error: "Could not open this thread" },
      error: "Turn failed",
      errorDetail: "Turn failure detail",
    };
    expect(isLoaded(failed)).toBe(false);
    expect(isLoading(failed)).toBe(false);
    expect(openError(failed)).toBe("Could not open this thread");
    const loaded = finishLoad(failed);
    expect(openError(loaded)).toBeUndefined();
    expect(loaded.error).toBe("Turn failed");
    expect(loaded.errorDetail).toBe("Turn failure detail");
    expect(isLoaded(undefined)).toBe(false);
    expect(isLoading(undefined)).toBe(false);
    expect(openError(undefined)).toBeUndefined();
  });
});

describe("the turn state machine", () => {
  const usage = (used: number) => ({
    kind: "usage" as const,
    usage: { used, size: 200_000, estimated: false },
  });
  const busy = { processes: 2, cpuMs: 4_000, busiest: "rustc", activeAt: 1_500 };

  test("idle is no turn at all", () => {
    const idle = emptyThread("s", "/p");
    expect(idle.turn).toBeUndefined();
    expect(isRunning(idle)).toBe(false);
    expect(isRunning(undefined)).toBe(false);
  });

  test("each way in names who started the turn and when", () => {
    const idle = emptyThread("s", "/p");
    expect(beginTurn(idle, "go", 10).turn).toMatchObject({ kind: "user", startedAt: 10 });
    expect(beginQuietTurn(idle, 20).turn).toMatchObject({ kind: "quiet", startedAt: 20 });
    expect(wakeTurn(idle, 30).turn).toMatchObject({ kind: "woken", startedAt: 30 });
    expect([isRunning, isQuiet, isWoken].map((is) => is(beginQuietTurn(idle, 20)))).toEqual([
      true,
      true,
      false,
    ]);
    expect([isRunning, isQuiet, isWoken].map((is) => is(wakeTurn(idle, 30)))).toEqual([true, false, true]);
  });

  test("starting a turn clears what only an idle thread has", () => {
    const left: ThreadState = {
      ...emptyThread("s", "/p"),
      queue: [{ id: "q", text: "later" }],
      queueHeld: true,
      waiting: 2,
      error: "boom",
      errorDetail: "HTTP 500",
    };
    for (const started of [beginTurn(left, "go", 10), beginQuietTurn(left, 10)]) {
      expect(started).toMatchObject({ queueHeld: undefined, waiting: 2, error: undefined });
      expect(started.errorDetail).toBeUndefined();
    }
    // The engine's own turn keeps the hold a stop left, as it always did; the queue does not run
    // under a turn either way.
    const woken = wakeTurn(left, 10);
    expect(woken).toMatchObject({ queueHeld: true, waiting: 2, error: undefined });
    expect(queueHeld(woken)).toBe(false);
  });

  test("pending background work survives a follow-up or compaction until the turn finishes", () => {
    const parked = { ...emptyThread("s", "/p"), waiting: 2 };
    const turns = [beginTurn(parked, "check progress", 10), beginQuietTurn(parked, 10), wakeTurn(parked, 10)];
    for (const running of turns) {
      const ended = finishTurn(running, "completed", 20);
      expect(isRunning(ended)).toBe(false);
      expect(ended.waiting).toBe(2);
    }
  });

  test("a turn that starts over a quiet one is the user's, with nothing of the old one", () => {
    const quiet = withChildActivity(beginQuietTurn(emptyThread("s", "/p"), 10), busy);
    const next = beginTurn(quiet, "go", 50);
    expect(next.turn).toEqual({ kind: "user", startedAt: 50, usage: expect.anything() });
    expect(isQuiet(next)).toBe(false);
  });

  test("a wake while a turn runs leaves that turn as it is", () => {
    const running = { ...beginTurn(emptyThread("s", "/p"), "go", 10), waiting: 1 };
    const woken = wakeTurn(running, 40);
    expect(woken.turn).toBe(running.turn);
    expect(woken.waiting).toBe(1);
  });

  test("finishing clears the whole turn in one step and hands its clock and usage to the footer", () => {
    let s = wakeTurn(emptyThread("s", "/p"), 1_000);
    s = applyUpdate(s, usage(5), 1_200);
    s = withChildActivity(s, busy);
    expect(s.turn?.usage?.samples).toHaveLength(1);
    expect(s.turn?.children).toEqual(busy);
    const done = finishTurn(s, "completed", 3_000);
    expect(done.turn).toBeUndefined();
    expect(done.items.at(-1)).toMatchObject({ kind: "turnEnd", startedAt: 1_000, elapsedMs: 2_000 });
    expect(done.items.at(-1)).toMatchObject({ usage: { samples: [{ at: 1_200 }] } });
  });

  test("a turn that ends without a footer leaves nothing behind either", () => {
    const s = withChildActivity(beginQuietTurn(emptyThread("s", "/p"), 10), busy);
    const ended = endTurn(s);
    expect(ended.turn).toBeUndefined();
    expect(ended.items).toBe(s.items);
    const idle = emptyThread("s", "/p");
    expect(endTurn(idle)).toBe(idle);
  });

  test("usage and child activity belong to a running turn only", () => {
    const idle = emptyThread("s", "/p");
    expect(withChildActivity(idle, busy)).toBe(idle);
    const reported = applyUpdate(idle, usage(7), 100);
    expect(reported.usage?.used).toBe(7);
    expect(reported.turn).toBeUndefined();
    const running = withChildActivity(beginTurn(idle, "go", 10), busy);
    expect(withChildActivity(running, undefined).turn?.children).toBeUndefined();
  });

  test("a held queue only holds while no turn runs", () => {
    const held = finishTurn(
      { ...beginTurn(emptyThread("s", "/p"), "go", 0), queue: [{ id: "q", text: "next" }] },
      "cancelled",
      10,
    );
    expect(queueHeld(held)).toBe(true);
    expect(queueHeld({ ...held, turn: { kind: "woken", startedAt: 20 } })).toBe(false);
  });
});
