import { beforeEach, describe, expect, test } from "bun:test";
import {
  answerOrchestration,
  linkFinished,
  linkStarted,
  orchestrationCallDropped,
  wakeContext,
  wakeTick,
} from "./host";
import { emptyBook, type Link, wakesDue } from "./orchestration";
import { openThread, resetForTests, updateThread, useApp } from "./store";
import { runQueuedWake, stagedWait, until, wakeLinks, wakes, wakeText, wakeTurns } from "./store.testkit";
import { isLoaded } from "./thread";

beforeEach(() => resetForTests());

describe("waking a parent with its children's results", () => {
  test("a late failure from a different child with the same legacy id leaves this turn working", async () => {
    const { link, linkOf } = await stagedWait();
    linkFinished(link.id, "another-child", "failed", "Offline", []);
    expect(linkOf()?.state).toBe("working");
  });

  test("a finished link records its harness and how long its turn worked", async () => {
    const { link, target, linkOf } = await stagedWait();
    linkStarted(link.id, target);
    expect(linkOf()?.startedAt).toBeDefined();
    // The turn began 3m 49s before it answered.
    const started = Date.now() - 229_000;
    useApp.setState((s) => ({
      links: {
        ...s.links,
        links: s.links.links.map((l) => (l.id === link.id ? { ...l, startedAt: started } : l)),
      },
    }));
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    const settled = linkOf();
    expect(settled?.workedMs).toBeGreaterThanOrEqual(229_000);
    // The target's own harness names it in the notice ("Pi", "Codex", …).
    expect(settled?.harness).toBeDefined();
    expect(settled?.harnessName).toBeDefined();
  });

  test("a child that finishes as the call drops is delivered exactly once", async () => {
    const { parent, link, target, linkOf } = await stagedWait();
    const waited = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      callId: "call-2",
      args: { link_ids: [link.id], timeout_ms: 3_600_000 },
    });
    // The child settles: the wait hands its answer over, and marks it heard.
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    const answer = (await waited) as { links?: { status?: string }[] };
    expect(answer.links?.[0]?.status).toBe("done");
    expect(linkOf()?.notifiedAt).toBeDefined();
    // At that very moment the call is dropped too: the engine threw that answer away.
    orchestrationCallDropped({ sessionId: parent, callId: "call-2" });
    await until(() => wakes(parent) === 1, 3000);
    // One delivery, not two, and not none.
    await new Promise((r) => setTimeout(r, 500));
    expect(wakes(parent)).toBe(1);
    expect(wakeText(parent)).toContain("the child's answer");
    expect(wakeLinks(parent)).toEqual([link.id]);
  });

  test("a wake queued for a busy parent marks its links when its turn starts", async () => {
    const { parent, link, target, linkOf } = await stagedWait();
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    await until(() => wakes(parent) === 1, 3000);
    // Queued and unmarked: the report is the row's, not the book's, until it runs.
    expect(linkOf()?.notifiedAt).toBeUndefined();
    await runQueuedWake(parent);
    // Its turn started with the answer reported, and nothing reports it a second time.
    expect(linkOf()?.notifiedAt).toBeDefined();
    expect(wakes(parent)).toBe(0);
    await new Promise((r) => setTimeout(r, 500));
    expect(wakes(parent)).toBe(0);
  });

  test("a tick does not mark a replaced answer for good: a stopped successor leaves it due", async () => {
    const { parent, target } = await stagedWait();
    const at = Date.now() - 60_000;
    const first: Link = {
      id: `${parent}/1`,
      orchestrator: parent,
      target,
      orchestratorTitle: "Parent",
      targetTitle: "Child",
      message: "do it",
      state: "done",
      answer: "the first answer",
      createdAt: at,
      settledAt: at,
    };
    const followUp: Link = { ...first, id: `${parent}/2`, state: "working", createdAt: at + 1_000 };
    useApp.setState({ links: { ...emptyBook(), links: [first, followUp], counters: { [parent]: 2 } } });
    // The parent messaged that thread since: the first answer is out of date, so no wake for it…
    wakeTick();
    expect(wakes(parent)).toBe(0);
    // …and nothing is written down for it: a mark here would outlive the successor that replaced it.
    expect(useApp.getState().links.links[0]?.notifiedAt).toBeUndefined();
    // The follow-up is interrupted by a restart without ever answering: the first answer is due.
    const interrupted: Link = { ...followUp, state: "interrupted" };
    useApp.setState({
      links: { ...emptyBook(), links: [first, interrupted], counters: { [parent]: 2 } },
    });
    wakeTick();
    await until(() => wakes(parent) === 1, 3000);
    expect(wakeText(parent)).toContain("the first answer");
  });

  test('a row queued as "needs you" keeps the child\'s finish, which arrives once', async () => {
    const { parent, link, target } = await stagedWait();
    // The child asks the user while the parent's turn still runs: the notice waits in its queue.
    const request = {
      rpcId: 42,
      sessionId: target,
      toolCallId: "call-q",
      title: "Run the checks",
      question: { header: "Checks", text: "Run them?", descriptions: [], multiple: false },
      options: [{ id: "allow", name: "Allow", kind: "allow_once" as const }],
      diffs: [],
    };
    // The child's thread has to be open for its pending request to be the app's to see.
    await openThread(target);
    await until(() => !!useApp.getState().threads[target], 3000);
    updateThread(target, (t) => ({ ...t, permissions: [request] }));
    wakeTick();
    await until(() => wakes(parent) === 1, 3000);
    expect(wakeText(parent)).toContain("Delegate asks:");
    expect(wakeLinks(parent)).toEqual([link.id]);
    // The user answers, and the child finishes before the parent's turn ends: the queued row still
    // says "Delegate asks", and the finish has not been reported to anyone.
    updateThread(target, (t) => ({ ...t, permissions: [] }));
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    await new Promise((r) => setTimeout(r, 200));
    expect(wakes(parent)).toBe(1);
    expect(wakeTurns(parent)).toHaveLength(0);
    // The row runs: the question is gone, so it tells the finish instead, once.
    await runQueuedWake(parent);
    await until(() => wakeTurns(parent).some((t) => t.includes("the child's answer")), 5000);
    const finishes = wakeTurns(parent).filter((t) => t.includes("Delegate finished:"));
    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toContain("the child's answer");
    expect(useApp.getState().links.links.find((l) => l.id === link.id)?.notifiedAt).toBeDefined();
    // Nothing reports it a second time.
    await new Promise((r) => setTimeout(r, 500));
    expect(wakeTurns(parent).filter((t) => t.includes("the child's answer"))).toHaveLength(1);
  }, 20_000);

  const asks = (target: string, rpcId: number, question: boolean) => ({
    rpcId,
    sessionId: target,
    toolCallId: `call-${rpcId}`,
    title: "git status",
    ...(question
      ? { question: { header: "Colour", text: "Which one?", descriptions: [], multiple: false } }
      : {}),
    options: [{ id: "allow", name: "Allow", kind: "allow_once" as const }],
    diffs: [],
  });

  test("a delegate's approvals start no parent turn, and its finish wakes the parent once", async () => {
    const { parent, link, target } = await stagedWait();
    await openThread(target);
    await until(() => isLoaded(useApp.getState().threads[target]), 3000);
    for (const rpcId of [1, 2, 3]) {
      updateThread(target, (t) => ({ ...t, permissions: [asks(target, rpcId, false)] }));
      expect(wakesDue(useApp.getState().links, wakeContext(Date.now()))).toEqual([]);
      wakeTick();
    }
    updateThread(target, (t) => ({ ...t, permissions: [] }));
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    await until(() => wakes(parent) === 1, 3000);
    expect(wakeText(parent)).not.toContain("Delegate asks:");
    await runQueuedWake(parent);
    expect(wakeTurns(parent).filter((t) => t.includes("the child's answer"))).toHaveLength(1);
    expect(wakes(parent)).toBe(0);
  }, 20_000);

  test("a question answered while its wake waited starts no parent turn", async () => {
    const { parent, target } = await stagedWait();
    await openThread(target);
    await until(() => isLoaded(useApp.getState().threads[target]), 3000);
    updateThread(target, (t) => ({ ...t, permissions: [asks(target, 4, true)] }));
    wakeTick();
    await until(() => wakes(parent) === 1, 3000);
    expect(wakeText(parent)).toContain("Delegate asks:");
    updateThread(target, (t) => ({ ...t, permissions: [] }));
    await runQueuedWake(parent);
    await until(() => wakes(parent) === 0);
    expect(wakeTurns(parent)).toHaveLength(0);
  });

  test("an ordinary wait still answers with the child's result, and no wake repeats it", async () => {
    const { parent, link, target, linkOf } = await stagedWait();
    const waited = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      callId: "call-3",
      args: { link_ids: [link.id], timeout_ms: 3_600_000 },
    });
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    const answer = (await waited) as { status?: string; links?: { status?: string; answer?: string }[] };
    expect(answer.status).toBeUndefined();
    expect(answer.links?.[0]?.status).toBe("done");
    expect(answer.links?.[0]?.answer).toContain("the child's answer");
    expect(linkOf()?.notifiedAt).toBeDefined();
    await new Promise((r) => setTimeout(r, 500));
    expect(wakes(parent)).toBe(0);
  });

  test("a timeout is unchanged: it says the child still runs and keeps the link free", async () => {
    const { parent, link, linkOf } = await stagedWait();
    const waited = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      callId: "call-4",
      args: { link_ids: [link.id], timeout_ms: 60 },
    });
    const answer = (await waited) as { status?: string; note?: string; waited_until?: string };
    expect(answer.status).toBe("timeout");
    expect(answer.note).toContain("Still running");
    expect(answer.waited_until).toBeDefined();
    expect(linkOf()?.notifiedAt).toBeUndefined();
    await new Promise((r) => setTimeout(r, 400));
    expect(wakes(parent)).toBe(0);
  });

  test("a wait whose own transcript row ends is released too, for a drop the engine never saw", async () => {
    const { parent, link, target, linkOf } = await stagedWait();
    // The harness's own row for the call, in flight: the app can watch it when the engine cannot tell.
    const row = "row-1";
    updateThread(parent, (t) => ({
      ...t,
      items: [
        ...t.items,
        {
          kind: "tool",
          id: row,
          title: "mcp__rustcode__wait_session",
          status: "in_progress",
          diffs: [],
        },
      ],
    }));
    const waited = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      args: { link_ids: [link.id], timeout_ms: 3_600_000 },
    });
    // The harness timed the call out on its own side: the row fails, and nobody reads the wait.
    updateThread(parent, (t) => ({
      ...t,
      items: t.items.map((i) => (i.kind === "tool" && i.id === row ? { ...i, status: "failed" } : i)),
    }));
    const answer = (await waited) as { status?: string; links?: unknown[] };
    expect(answer.status).toBe("dropped");
    expect(answer.links).toEqual([]);
    expect(linkOf()?.notifiedAt).toBeUndefined();
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    await until(() => wakes(parent) === 1, 3000);
    expect(wakeText(parent)).toContain("the child's answer");
  });

  test("a second wait on the same link takes over the first, with one delivery", async () => {
    const { parent, link, target, linkOf } = await stagedWait();
    const first = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      callId: "call-5",
      args: { link_ids: [link.id], timeout_ms: 3_600_000 },
    });
    const second = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      callId: "call-6",
      args: { link_ids: [link.id], timeout_ms: 3_600_000 },
    });
    // The older wait stops at once, without an answer: the newer one is the one being read.
    const taken = (await first) as { status?: string; links?: unknown[] };
    expect(taken.status).toBe("taken_over");
    expect(taken.links).toEqual([]);
    expect(linkOf()?.notifiedAt).toBeUndefined();
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    const answer = (await second) as { links?: { status?: string; answer?: string }[] };
    expect(answer.links?.[0]?.status).toBe("done");
    expect(answer.links?.[0]?.answer).toContain("the child's answer");
    await new Promise((r) => setTimeout(r, 500));
    expect(wakes(parent)).toBe(0);
    expect(linkOf()?.notifiedAt).toBeDefined();
  });
});
