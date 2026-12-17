import { afterEach, expect, test } from "bun:test";
import { Method } from "../acp/types";
import { pruneRunObservations, reconcileRunState } from "./runStatePoll";
import { handleInbound, resetForTests, statusOf, useApp } from "./store";
import { emptyThread, finishLoad } from "./thread";
import { guardListedStatus } from "./threadStatus";

afterEach(() => resetForTests());

test("terminal execution clears a stale turn and its permission", () => {
  const id = "finished-delegate";
  const thread = finishLoad(emptyThread(id, "/"));
  const permission = { rpcId: 1, at: 1 } as never;
  useApp.setState({
    threads: { [id]: { ...thread, turn: { kind: "rejoined", startedAt: 1 }, permissions: [permission] } },
  });
  const row = { id, cwd: "/", status: "idle" as const, execution: "idle" as const };
  reconcileRunState([row]);
  reconcileRunState([row]);
  expect(useApp.getState().threads[id]?.turn).toBeUndefined();
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
});

test("legacy idle settles a plain stale turn but preserves unknown approvals", () => {
  const plain = finishLoad(emptyThread("plain", "/"));
  const approval = finishLoad(emptyThread("approval", "/"));
  const permission = { rpcId: 9, at: 1 } as never;
  useApp.setState({
    threads: {
      plain: { ...plain, turn: { kind: "rejoined", startedAt: 1 } },
      approval: { ...approval, turn: { kind: "rejoined", startedAt: 1 }, permissions: [permission] },
    },
  });
  const rows = ["plain", "approval"].map((id) => ({ id, cwd: "/", status: "idle" as const }));
  reconcileRunState(rows);
  reconcileRunState(rows);
  expect(useApp.getState().threads.plain?.turn).toBeUndefined();
  expect(useApp.getState().threads.approval?.turn).toBeDefined();
  expect(useApp.getState().threads.approval?.permissions).toEqual([permission]);
});

test("observations retain only current stale candidates for the polled host", () => {
  const observation = { turn: undefined, permissions: [] };
  const observed = new Map([
    ["evicted", observation],
    ["active", observation],
    ["other/remote", observation],
  ]);
  const threads = { active: emptyThread("active", "/"), "other/remote": emptyThread("other/remote", "/") };
  pruneRunObservations(observed, "", { active: 1 }, threads);
  expect([...observed.keys()]).toEqual(["active", "other/remote"]);
  pruneRunObservations(observed, "other", {}, threads);
  expect([...observed.keys()]).toEqual(["active"]);
});

test("settled lifecycle does not clear active execution or its approval", () => {
  const id = "settled-but-active";
  const thread = finishLoad(emptyThread(id, "/"));
  const permission = { rpcId: 2, at: 1 } as never;
  useApp.setState({
    threads: { [id]: { ...thread, turn: { kind: "rejoined", startedAt: 1 }, permissions: [permission] } },
  });
  const row = { id, cwd: "/", status: "done" as const, execution: "needs_input" as const };
  reconcileRunState([row]);
  reconcileRunState([row]);
  expect(useApp.getState().threads[id]?.turn).toBeDefined();
  expect(useApp.getState().threads[id]?.permissions).toEqual([permission]);
});

test("an older list cannot settle a newer turn or request", () => {
  const id = "new-work";
  const thread = finishLoad(emptyThread(id, "/"));
  const older = { ...thread, turn: { kind: "rejoined" as const, startedAt: 1 }, permissions: [] };
  const row = { id, cwd: "/", status: "idle" as const, execution: "idle" as const };
  useApp.setState({ threads: { [id]: older } });
  reconcileRunState([row]);
  const newer = {
    ...older,
    turn: { kind: "rejoined" as const, startedAt: 2 },
    permissions: [{ rpcId: 3 } as never],
  };
  useApp.setState({ threads: { [id]: newer } });
  reconcileRunState([row], { [id]: older });
  expect(useApp.getState().threads[id]).toBe(newer);
});

test("unknown execution does not discard an approval", () => {
  const id = "unknown-execution";
  const thread = finishLoad(emptyThread(id, "/"));
  const permission = { rpcId: 4, at: 1 } as never;
  useApp.setState({ threads: { [id]: { ...thread, permissions: [permission] } } });
  const row = { id, cwd: "/", status: "done" as const };
  reconcileRunState([row]);
  reconcileRunState([row]);
  expect(useApp.getState().threads[id]?.permissions).toEqual([permission]);
});

test("paired snapshots reconcile only their own thread after reconnect", () => {
  const id = "machine/delegate";
  const thread = finishLoad(emptyThread(id, "/"));
  const permission = { rpcId: 5, at: 1 } as never;
  useApp.setState({ threads: { [id]: { ...thread, permissions: [permission] } } });
  const row = { id: "delegate", cwd: "/", status: "idle" as const, execution: "idle" as const };
  reconcileRunState([row], useApp.getState().threads, "machine");
  expect(useApp.getState().threads[id]?.permissions).toEqual([permission]);
  reconcileRunState([row], useApp.getState().threads, "machine");
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
});

test("an idle notice clears adopted work before the next list and a later turn can run", async () => {
  const id = "finished";
  const row = { id, cwd: "/", status: "running" as const };
  useApp.setState({ sessions: [row], threads: { [id]: finishLoad(emptyThread(id, row.cwd)) } });
  reconcileRunState([row]);
  reconcileRunState([row]);
  expect(statusOf(useApp.getState(), id)).toBe("running");
  const pending = guardListedStatus();
  await handleInbound({
    type: "notification",
    method: Method.sessionUpdate,
    params: {
      sessionId: id,
      update: { sessionUpdate: "session_info_update", _meta: { rustcode: { status: "idle" } } },
    },
  });
  expect(statusOf(useApp.getState(), id)).toBe("idle");
  expect(pending(row).status).toBe("idle");
  reconcileRunState([row]);
  expect(statusOf(useApp.getState(), id)).toBe("idle");
  reconcileRunState([row]);
  expect(statusOf(useApp.getState(), id)).toBe("running");
});
