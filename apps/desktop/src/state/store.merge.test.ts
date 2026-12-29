import { beforeEach, describe, expect, test } from "bun:test";
import type { JsonObject } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import { Method } from "../acp/types";
import { V2Method } from "../acp/v2";
import { answerOrchestration, linkFinished, orchestrationCallDropped, resolveGrant } from "./host";
import { emptyBook, type Link } from "./orchestration";
import {
  connect,
  createSession,
  openThread,
  resetForTests,
  selectThread,
  setOrchestration,
  updateThread,
  useApp,
} from "./store";
import { selected, stagedWait, until, wakeLinks, wakes, wakeText } from "./store.testkit";
import { isLoaded } from "./thread";

beforeEach(() => resetForTests());

describe("merges, worktrees and dropped waits with the mock engine", () => {
  test("a wait whose call is dropped frees its links, and the child's answer wakes the parent", async () => {
    // The method the engine names in `orchestration::CANCELLED_METHOD`.
    expect(V2Method.orchestrationCancelled).toBe("_rustcode/orchestration/cancelled");
    const { parent, link, target, linkOf } = await stagedWait();
    const waited = answerOrchestration({
      sessionId: parent,
      tool: "wait_session",
      callId: "call-1",
      args: { link_ids: [link.id], timeout_ms: 3_600_000 },
    });
    // The harness stopped waiting for the call: the wait ends there and then, not in an hour.
    orchestrationCallDropped({ sessionId: parent, callId: "call-1" });
    const answer = (await waited) as { status?: string; links?: unknown[] };
    expect(answer.status).toBe("dropped");
    expect(answer.links).toEqual([]);
    // Nothing was marked heard: nobody read that answer.
    expect(linkOf()?.notifiedAt).toBeUndefined();
    linkFinished(link.id, target, "completed", undefined, [
      { kind: "assistant", id: "m", text: "the child's answer" },
    ]);
    await until(() => wakes(parent) === 1, 3000);
    expect(wakes(parent)).toBe(1);
    expect(wakeText(parent)).toContain("the child's answer");
    // The row reports the link; the mark is written when its turn starts, not when it is queued
    // (a queue is memory only: a mark now would outlive a restart that the row does not).
    expect(wakeLinks(parent)).toEqual([link.id]);
    expect(linkOf()?.notifiedAt).toBeUndefined();
  });

  /** Records what the app asks the engine, and holds the answer to a merge until released. */
  class MergeTransport extends MockTransport {
    readonly requests: JsonObject[] = [];
    held: string | undefined;
    override send(line: string): void {
      const request = JSON.parse(line) as JsonObject;
      this.requests.push(request);
      if (request.method === Method.pullMerge) {
        this.held = line;
        return;
      }
      super.send(line);
    }
    release(): void {
      const line = this.held;
      this.held = undefined;
      if (line) super.send(line);
    }
    asked(method: string): JsonObject[] {
      return this.requests.filter((r) => r.method === method);
    }
  }

  const stagedMerge = async () => {
    setOrchestration(true);
    const transport = new MergeTransport({ delayMs: 0 });
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const [parent, target] = useApp.getState().sessions.map((x) => x.id) as [string, string];
    // One project: a merge reaches only this project's threads.
    useApp.setState((st) => ({
      sessions: st.sessions.map((x) => ({ ...x, cwd: "/Users/you/code/rustcode" })),
    }));
    selectThread(parent);
    await until(() => isLoaded(selected()) === true);
    updateThread(parent, (t) => ({
      ...t,
      turn: { kind: "user" as const, startedAt: 0 },
      cwd: "/Users/you/code/rustcode",
    }));
    updateThread(target, (t) => ({ ...t, cwd: "/Users/you/code/rustcode" }));
    const link: Link = {
      id: `${parent}/1`,
      orchestrator: parent,
      target,
      orchestratorTitle: "Parent",
      targetTitle: "Child",
      message: "do it",
      state: "working",
      createdAt: Date.now(),
    };
    useApp.setState({ links: { ...emptyBook(), links: [link], counters: { [parent]: 1 } } });
    return { parent, target, transport };
  };

  test("thread status reports a running delegate's idle time and provider failure", async () => {
    const { parent, target, transport } = await stagedMerge();
    await openThread(target);
    const at = Date.now() - 5000;
    updateThread(target, (thread) => ({
      ...thread,
      turn: { kind: "user" as const, startedAt: Date.now() },
      items: [{ kind: "notice", id: "last-activity", at, text: "Working", tone: "info" }],
    }));
    const answer = await answerOrchestration({
      sessionId: parent,
      tool: "thread_status",
      args: { session_id: target },
    });
    const delegate = (answer.delegates as JsonObject[])[0]!;
    expect(delegate.idle_ms).toBeGreaterThanOrEqual(5000);
    expect(delegate.last_provider_error).toMatchObject({ status_code: 429, error_kind: "rate_limit" });
    expect(transport.asked(Method.dataActivity)[0]?.params).toMatchObject({
      sessionId: target,
      order: "newest",
    });
    updateThread(target, (thread) => ({
      ...thread,
      items: [
        { kind: "notice", id: "older-activity", at: Date.now() - 120_000, text: "Working", tone: "info" },
      ],
    }));
    const updated = await answerOrchestration({
      sessionId: parent,
      tool: "thread_status",
      args: { session_id: target },
    });
    expect((updated.delegates as JsonObject[])[0]!.idle_ms).toBeLessThan(90_000);
  });

  test("thread status reports no pull request provider for a remote that is not on GitHub", async () => {
    const { parent, target } = await stagedMerge();
    const gitlab = "/Users/you/code/gitlab-service";
    useApp.setState((st) => ({ sessions: st.sessions.map((x) => ({ ...x, cwd: gitlab })) }));
    updateThread(parent, (t) => ({ ...t, cwd: gitlab }));
    updateThread(target, (t) => ({ ...t, cwd: gitlab }));
    const answer = await answerOrchestration({
      sessionId: parent,
      tool: "thread_status",
      args: { session_id: target },
    });
    const delegate = (answer.delegates as JsonObject[])[0]!;
    expect(delegate.error).toBeUndefined();
    expect(delegate.pull).toBeNull();
    expect(delegate.pull_note).toBe("no pull request provider for this remote");
  });

  test("read_activity forwards newest order to the data store", async () => {
    const { parent, target, transport } = await stagedMerge();
    const answer = await answerOrchestration({
      sessionId: parent,
      tool: "read_activity",
      args: { session_id: target, order: "newest", limit: 2 },
    });
    expect(answer.error).toBeUndefined();
    expect(transport.asked(Method.dataActivity)[0]?.params).toMatchObject({
      sessionId: target,
      order: "newest",
      limit: 2,
    });
  });

  test("an own-PR merge returns after one approval while the engine continues", async () => {
    const { parent, transport } = await stagedMerge();
    const requestMerge = (callId: string) =>
      answerOrchestration({
        sessionId: parent,
        tool: "merge_when_green",
        callId,
        args: { number: 2790 },
      });
    const pending = requestMerge("own-merge");
    await until(() => useApp.getState().grant !== null, 3000);
    expect(transport.asked(Method.pullMerge)).toHaveLength(0);
    resolveGrant("once");
    expect(await pending).toMatchObject({ number: 2790, state: "watching" });
    expect(transport.asked(Method.pullMerge)).toHaveLength(1);
    orchestrationCallDropped({ sessionId: parent, callId: "own-merge" });
    expect(transport.asked(Method.pullMergeCancel)).toHaveLength(0);
    expect(await requestMerge("same-merge")).toMatchObject({ number: 2790, state: "watching" });
    expect(transport.asked(Method.pullMerge)).toHaveLength(1);
    transport.release();
    await until(() => selected()?.queue.length === 1);
    const retry = requestMerge("new-merge");
    await until(() => useApp.getState().grant !== null);
    resolveGrant("once");
    expect(await retry).toMatchObject({ number: 2790, state: "watching" });
    expect(transport.asked(Method.pullMerge)).toHaveLength(2);
    transport.release();
    await until(() => selected()?.queue.length === 2);
  });

  test("a merge by number reaches a pull request on another branch after approval", async () => {
    const { parent, transport } = await stagedMerge();
    const pending = answerOrchestration({
      sessionId: parent,
      tool: "merge_when_green",
      args: { number: 2791 },
    });
    await until(() => useApp.getState().grant !== null, 3000);
    expect(
      transport.asked(Method.pullState).some((call) => (call.params as JsonObject).number === 2791),
    ).toBe(true);
    expect(useApp.getState().grant?.detail).toContain("on chore/release-v9.9.9");
    resolveGrant("once");
    expect(await pending).toMatchObject({ number: 2791, state: "watching" });
    expect(transport.asked(Method.pullMerge)[0]?.params).toMatchObject({ number: 2791 });
    transport.release();
  });

  test("a merge by number refuses a fork's pull request before approval", async () => {
    const { parent, transport } = await stagedMerge();
    const result = await answerOrchestration({
      sessionId: parent,
      tool: "merge_when_green",
      args: { number: 999 },
    });
    expect(result).toMatchObject({ error: { code: "not_allowed" } });
    expect(useApp.getState().grant).toBeNull();
    expect(transport.asked(Method.pullMerge)).toHaveLength(0);
  });

  test("a merge whose call is dropped while it waits for the approval never merges", async () => {
    const { parent, target, transport } = await stagedMerge();
    const merged = answerOrchestration({
      sessionId: parent,
      tool: "merge_when_green",
      callId: "call-m1",
      args: { session_id: target },
    });
    await until(() => useApp.getState().grant !== null, 3000);
    // The MCP server told the agent "pending" and dropped the call: its card goes with it.
    orchestrationCallDropped({ sessionId: parent, callId: "call-m1" });
    expect(useApp.getState().grant).toBeNull();
    const answer = (await merged) as { error?: { code?: string } };
    expect(answer.error?.code).toBe("cancelled");
    // A late click on a card that is gone changes nothing: no merge was ever asked for.
    resolveGrant("once");
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.asked(Method.pullMerge)).toHaveLength(0);
  });

  test("a merge whose call is dropped while the engine waits for checks is cancelled there", async () => {
    const { parent, target, transport } = await stagedMerge();
    const merged = answerOrchestration({
      sessionId: parent,
      tool: "merge_when_green",
      callId: "call-m2",
      args: { session_id: target },
    });
    await until(() => useApp.getState().grant !== null, 3000);
    resolveGrant("once");
    await until(() => transport.asked(Method.pullMerge).length === 1, 3000);
    expect((transport.asked(Method.pullMerge)[0]!.params as JsonObject).mergeId).toBe("call-m2");
    orchestrationCallDropped({ sessionId: parent, callId: "call-m2" });
    await until(() => transport.asked(Method.pullMergeCancel).length === 1, 3000);
    expect((transport.asked(Method.pullMergeCancel)[0]!.params as JsonObject).mergeId).toBe("call-m2");
    transport.release();
    await merged;
  });

  /** A worktree thread the engine knows, and the parent that can reach it. */
  const stagedWorktree = async () => {
    const { parent, transport } = await stagedMerge();
    // The engine makes the worktree through the same `session/new` a start uses,
    // so its own state read finds the folder.
    const child = await createSession({
      cwd: "/Users/you/code/rustcode",
      harness: "rustcode",
      parent,
      title: "Login form",
      worktree: { repo: "/Users/you/code/rustcode", title: "Login form" },
    });
    const worktree = useApp.getState().sessions.find((x) => x.id === child)!.worktree!;
    return { parent, child, worktree, transport };
  };

  test("worktree_status reports a worktree's branch, distance, changes and pull request", async () => {
    const { parent, child, worktree, transport } = await stagedWorktree();
    const answer = await answerOrchestration({
      sessionId: parent,
      tool: "worktree_status",
      args: { session_id: child },
    });
    expect(answer.error).toBeUndefined();
    // One git read for the row, and the same `gh` read `thread_status` makes.
    expect(transport.asked(V2Method.worktreeState)[0]?.params).toEqual({ paths: [worktree.path] });
    expect(transport.asked(Method.pullState)).toHaveLength(1);
    const row = (answer.worktrees as JsonObject[])[0]!;
    expect(row).toMatchObject({
      session_id: child,
      branch: worktree.branch,
      path: worktree.path,
      exists: true,
      against: "origin/main",
      ahead: 0,
      behind: 0,
      dirty: 0,
    });
    expect(typeof row.last_commit).toBe("string");
    expect(row.pull).toMatchObject({ number: 2790, state: "open" });
    // A thread that does not run in a worktree says so instead of an empty row.
    const none = await answerOrchestration({
      sessionId: parent,
      tool: "worktree_status",
      args: { session_id: parent },
    });
    expect(none.worktrees).toEqual([]);
    expect(String(none.note)).toContain("does not run in a worktree");
  });

  test("handoff_worktree moves a delegate's branch into the checkout and follows it", async () => {
    const { parent, child, worktree, transport } = await stagedWorktree();
    const asked = answerOrchestration({
      sessionId: parent,
      tool: "handoff_worktree",
      args: { session_id: child },
    });
    await until(() => useApp.getState().grant !== null, 3000);
    // The user is told exactly what moves where before anything does.
    expect(useApp.getState().grant?.kind).toBe("handoff");
    expect(useApp.getState().grant?.detail).toContain(worktree.path);
    resolveGrant("once");
    const answer = await asked;
    expect(answer.error).toBeUndefined();
    expect(answer).toMatchObject({
      session_id: child,
      to: "checkout",
      moved: true,
      worktree_removed: true,
      switched: true,
      branch: worktree.branch,
    });
    expect(transport.asked(V2Method.worktreeHandoff)[0]?.params).toMatchObject({
      sessionId: child,
      to: "checkout",
    });
    // The thread's row and folder follow the move: no removed worktree is offered.
    const summary = useApp.getState().sessions.find((x) => x.id === child)!;
    expect(summary.worktree).toBeUndefined();
    expect(summary.cwd).toBe(worktree.repo);
    expect(useApp.getState().threads[child]?.worktree).toBeUndefined();
  });

  test("handoff_worktree refuses what it cannot move before it asks the user", async () => {
    const { parent, child, transport } = await stagedWorktree();
    const refuse = (args: JsonObject) =>
      answerOrchestration({ sessionId: parent, tool: "handoff_worktree", args });
    // A thread in the checkout has no branch to hand over there.
    const noWorktree = await refuse({ session_id: parent });
    expect(noWorktree.error).toMatchObject({ code: "not_allowed" });
    expect(String((noWorktree.error as { message?: string }).message)).toContain(
      "does not run in a worktree",
    );
    // The other direction has nothing to do for a thread already in a worktree.
    const inWorktree = await refuse({ session_id: child, to: "worktree" });
    expect(inWorktree.error).toMatchObject({ code: "not_allowed" });
    expect(String((inWorktree.error as { message?: string }).message)).toContain(
      "already runs in a worktree",
    );
    // A thread mid-turn would keep writing in a folder it is losing.
    updateThread(child, (t) => ({ ...t, turn: { kind: "user" as const, startedAt: Date.now() } }));
    const running = await refuse({ session_id: child });
    expect(running.error).toMatchObject({ code: "conflict" });
    updateThread(child, (t) => ({ ...t, turn: undefined }));
    // None of them asked the user, and none reached the engine.
    expect(useApp.getState().grant).toBeNull();
    expect(transport.asked(V2Method.worktreeHandoff)).toHaveLength(0);
  });

  test("a worktree the engine finds dirty is refused with the reason that names it", async () => {
    setOrchestration(true);
    const transport = new MergeTransport({ delayMs: 0 });
    await connect(transport);
    await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 1);
    const parent = useApp.getState().sessions[0]!.id;
    useApp.setState((st) => ({
      sessions: st.sessions.map((x) => ({ ...x, cwd: "/Users/you/code/rustcode" })),
    }));
    selectThread(parent);
    await until(() => isLoaded(selected()) === true);
    updateThread(parent, (t) => ({
      ...t,
      turn: { kind: "user" as const, startedAt: 0 },
      cwd: "/Users/you/code/rustcode",
    }));
    // The mock's login-form thread has uncommitted changes in its worktree.
    const dirty = useApp.getState().sessions.find((x) => x.worktree?.branch === "feat/login-form");
    expect(dirty).toBeDefined();
    const asked = answerOrchestration({
      sessionId: parent,
      tool: "handoff_worktree",
      args: { session_id: dirty!.id },
    });
    await until(() => useApp.getState().grant !== null, 3000);
    resolveGrant("once");
    const answer = await asked;
    expect(answer.error).toMatchObject({ code: "conflict" });
    const message = String((answer.error as { message?: string }).message);
    expect(message).toContain("dirty");
    expect(message).toContain("uncommitted changes");
    // Nothing moved: the thread keeps its worktree.
    expect(useApp.getState().sessions.find((x) => x.id === dirty!.id)?.worktree).toBeDefined();
  });
});
