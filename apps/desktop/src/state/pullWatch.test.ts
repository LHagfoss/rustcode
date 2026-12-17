import { afterEach, expect, test } from "bun:test";
import { AcpConnection, type JsonObject } from "../acp/jsonrpc";
import { deliverPullWatch, PULL_WATCHES, subscribePullWatches } from "./pullWatch";
import { resetForTests, useApp, watchMachineConnection } from "./store";
import { emptyThread, isContinueMessage, isRunning, PULL_MARK, wakeLine } from "./thread";

const watch = { sessionId: "pr-thread", number: 7, link: true, url: "https://github.com/o/r/pull/7" };
afterEach(() => resetForTests());

test("subscribes and claims events once across notifications and reconnects", async () => {
  resetForTests();
  const t = {
    ...emptyThread("pr-thread", "/tmp"),
    load: { phase: "loaded" as const },
    turn: { kind: "user" as const, startedAt: 0 },
  };
  useApp.setState({ threads: { [t.id]: t } });
  const calls: JsonObject[] = [];
  let delivered = false;
  let conn: AcpConnection;
  conn = new AcpConnection((line) => {
    const frame = JSON.parse(line) as JsonObject;
    calls.push(frame);
    const taking = (frame.params as JsonObject).take === 7;
    const result = taking
      ? { events: delivered ? [] : [{ message: "CI failed" }, { message: "Review requested" }] }
      : { watches: [watch] };
    if (taking) delivered = true;
    queueMicrotask(() => conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })));
  });
  await subscribePullWatches(conn);
  await deliverPullWatch(conn, { watch });
  await subscribePullWatches(conn);
  expect(calls[0]?.method).toBe(PULL_WATCHES);
  expect(calls[1]?.params).toEqual({ sessionId: "pr-thread", take: 7, repo: "o/r" });
  // One message for the batch, marked as the app's: a notice row, never the user's own words.
  const queued = useApp.getState().threads[t.id]?.queue.map((q) => q.text) ?? [];
  expect(queued).toEqual([`Pull request #7: CI failed · Review requested\n\n${PULL_MARK}`]);
  expect(isContinueMessage(queued[0] ?? "")).toBe(true);
  expect(wakeLine(queued[0] ?? "")).toBe("Pull request #7: CI failed · Review requested");
  await deliverPullWatch(conn, { watch: { ...watch, link: false } });
  expect(calls).toHaveLength(5);
  conn.close("test finished");
});

test("session_info_update applies review live without session/list", () => {
  resetForTests();
  const conn = new AcpConnection(() => {});
  watchMachineConnection("machine", conn);
  useApp.setState({ sessions: [{ id: "machine/pr-thread", cwd: "/tmp", status: "idle" }] });
  conn.receive(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "pr-thread",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { rustcode: { status: "review", statusRevision: 1 } },
        },
      },
    }),
  );
  expect(useApp.getState().sessions[0]?.status).toBe("review");
  conn.close("test finished");
});

test("watch notifications route to the linked thread on their own machine", async () => {
  resetForTests();
  const id = "machine/pr-thread";
  let conn: AcpConnection;
  let claimed = false;
  conn = new AcpConnection((line) => {
    const frame = JSON.parse(line) as JsonObject;
    const taking = (frame.params as JsonObject).take === 7;
    const result = taking ? { events: claimed ? [] : [{ message: "Checks failed" }] } : { watches: [] };
    if (taking) claimed = true;
    queueMicrotask(() => conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })));
  });
  watchMachineConnection("machine", conn);
  useApp.setState({
    threads: {
      [id]: {
        ...emptyThread(id, "/tmp"),
        load: { phase: "loaded" as const },
        turn: { kind: "user" as const, startedAt: 0 },
      },
    },
  });
  const notification = JSON.stringify({ jsonrpc: "2.0", method: "_rustcode/pulls/watch", params: { watch } });
  conn.receive(notification);
  conn.receive(notification);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(useApp.getState().threads[id]?.queue.map((row) => row.text)).toEqual([
    `Pull request #7: Checks failed\n\n${PULL_MARK}`,
  ]);
  expect(useApp.getState().threads[watch.sessionId]).toBeUndefined();
  conn.close("test finished");
});

import { createdPull } from "./pullWatch";

test("only a create command's PR output opts into CI delivery", () => {
  expect(
    createdPull(
      { command: "timeout 120 gh pr create --body-file /tmp/body" },
      "https://github.com/o/r/pull/42\n",
    ),
  ).toEqual({ repo: "o/r", number: 42 });
  expect(createdPull({ command: "gh pr view 42" }, "https://github.com/o/r/pull/42")).toBeUndefined();
  expect(createdPull({ command: "gh pr create" }, "failed")).toBeUndefined();
});

test("late PR news cannot wake a settled thread", async () => {
  resetForTests();
  const id = "pr-thread";
  const t = {
    ...emptyThread(id, "/tmp"),
    load: { phase: "loaded" as const },
    turn: { kind: "user" as const, startedAt: 0 },
  };
  useApp.setState({ threads: { [id]: t }, sessions: [{ id, cwd: "/tmp", status: "done" }] });
  const conn = new AcpConnection(() => {
    throw new Error("settled thread must not claim news");
  });
  await deliverPullWatch(conn, { watch });
  expect(useApp.getState().threads[id]?.queue).toEqual([]);
  conn.close("test finished");
});

test("engine settling clears queued notices and unread marks, keeping user messages", () => {
  resetForTests();
  const id = "machine/pr-thread";
  const conn = new AcpConnection(() => {});
  watchMachineConnection("machine", conn);
  const t = {
    ...emptyThread(id, "/tmp"),
    load: { phase: "loaded" as const },
    turn: { kind: "user" as const, startedAt: 0 },
    queue: [
      { id: "notice", text: `CI failed\n\n${PULL_MARK}` },
      { id: "user", text: "follow up" },
    ],
  };
  useApp.setState({
    threads: { [id]: t },
    sessions: [{ id, cwd: "/tmp", status: "idle" }],
    finished: { [id]: 1 },
    failed: { [id]: 1 },
  });
  conn.receive(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "pr-thread",
        update: {
          sessionUpdate: "session_info_update",
          _meta: { rustcode: { status: "done", statusRevision: 1 } },
        },
      },
    }),
  );
  expect(useApp.getState().threads[id]?.queue.map((row) => row.text)).toEqual(["follow up"]);
  expect(useApp.getState().finished[id]).toBeUndefined();
  expect(useApp.getState().failed[id]).toBeUndefined();
  conn.close("test finished");
});

test("late merge results and queued automatic turns cannot reopen a settled thread", async () => {
  resetForTests();
  const { deliver } = await import("./host");
  const { runPrompt } = await import("./store");
  const id = "machine/pr-thread";
  const conn = new AcpConnection(() => {
    throw new Error("must not start a notice turn");
  });
  watchMachineConnection("machine", conn);
  useApp.setState({
    sessions: [{ id, cwd: "/tmp", status: "done" }],
    threads: {
      [id]: {
        ...emptyThread(id, "/tmp"),
        load: { phase: "loaded" as const },
        turn: { kind: "user" as const, startedAt: 0 },
      },
    },
  });
  const notice = `Pull request #7: Merged\n\n${PULL_MARK}`;
  deliver(id, notice, "", "");
  expect(useApp.getState().threads[id]?.queue).toEqual([]);
  expect(await runPrompt(id, notice)).toBe("skipped");
  expect(await runPrompt(id, "Continue", undefined, { continued: true })).toBe("skipped");
  // A user's follow-up still enters the ordinary queue while the old turn finishes.
  await runPrompt(id, "Please continue");
  expect(useApp.getState().threads[id]?.queue.map((row) => row.text)).toEqual(["Please continue"]);
  useApp.setState({ threads: { [id]: { ...emptyThread(id, "/tmp"), load: { phase: "loaded" as const } } } });
  expect(await runPrompt(id, notice)).toBe("skipped");
  expect(await runPrompt(id, "Continue", undefined, { continued: true })).toBe("skipped");
  deliver(id, notice, "", "");
  expect(isRunning(useApp.getState().threads[id])).toBe(false);
  conn.close("test finished");
});

test("remote PR watch waits for the machine's session list before waking an unlisted thread", async () => {
  resetForTests();
  const conn = new AcpConnection(() => {
    throw new Error("unlisted remote thread must not be opened or claimed before sessions load");
  });
  watchMachineConnection("machine", conn);
  await deliverPullWatch(conn, { watch }, "machine");
  expect(useApp.getState().threads["machine/pr-thread"]).toBeUndefined();
  conn.close("test finished");
});
