// A thread opened while its agent works outside a prompt (a turn it woke for once a background
// command finished, or background commands still running): the engine tells the load what the
// thread does now, and the app shows it working instead of finished.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { AcpConnection, type JsonObject } from "../acp/jsonrpc";
import { resetForTests, useApp, watchMachineConnection } from "./store";
import { isLoaded, isRunning, isWoken } from "./thread";
import { openThread } from "./threadOpen";
import { isRejoined } from "./turn";

const LINUX = "gw-7c1d9e4f2a8b6d30";
const RAW_THREAD = "mock-linux-1";
const THREAD = `${LINUX}/${RAW_THREAD}`;
const CWD = "/home/lars/code/rustcode";

/** A machine whose `session/load` replays one row, then says the thread's activity, then answers. */
function machineConnection(
  activity: { state: string; background: number },
  phase?: JsonObject,
): AcpConnection {
  let conn!: AcpConnection;
  const notify = (method: string, params: JsonObject) =>
    conn.receive(JSON.stringify({ jsonrpc: "2.0", method, params }));
  conn = new AcpConnection((line) => {
    const frame = JSON.parse(line) as JsonObject;
    if (typeof frame.id !== "number" || typeof frame.method !== "string") return;
    queueMicrotask(() => {
      if (conn.isClosed) return;
      if (frame.method === "session/load") {
        notify("session/update", {
          sessionId: RAW_THREAD,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Merging #3967." } },
        });
        notify("_rustcode/session/activity", { sessionId: RAW_THREAD, ...activity });
        if (phase) notify("_rustcode/session/turnPhase", { sessionId: RAW_THREAD, ...phase });
        conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { configOptions: [] } }));
        return;
      }
      conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { sessions: [] } }));
    });
  });
  return conn;
}

beforeEach(() => {
  watchMachineConnection(LINUX, null);
  resetForTests();
  useApp.setState({ sessions: [{ id: THREAD, host: LINUX, cwd: CWD, title: "Merge it", updatedAt: 1_000 }] });
});

afterAll(() => {
  watchMachineConnection(LINUX, null);
  resetForTests();
});

describe("opening a thread that works outside a prompt", () => {
  test("shows the turn the agent woke for as running, with no finished footer", async () => {
    watchMachineConnection(LINUX, machineConnection({ state: "running", background: 1 }));
    expect(await openThread(THREAD)).toBeNull();
    const thread = useApp.getState().threads[THREAD];
    expect(isLoaded(thread)).toBe(true);
    expect(isRunning(thread)).toBe(true);
    expect(isWoken(thread)).toBe(true);
    expect(thread?.waiting).toBe(1);
    expect(thread?.items.some((item) => item.kind === "turnEnd")).toBe(false);
  });

  test("keeps a thread parked on background commands waiting", async () => {
    watchMachineConnection(LINUX, machineConnection({ state: "waiting", background: 2 }));
    expect(await openThread(THREAD)).toBeNull();
    const thread = useApp.getState().threads[THREAD];
    expect(isRunning(thread)).toBe(false);
    expect(thread?.waiting).toBe(2);
  });
});

test("keeps a turn the engine runs working, timed from its start, across paired replay", async () => {
  const before = Date.now();
  watchMachineConnection(
    LINUX,
    machineConnection(
      { state: "idle", background: 0 },
      { phase: "waiting", activityAgeMs: 30_000, turnAgeMs: 90_000 },
    ),
  );
  expect(await openThread(THREAD)).toBeNull();
  const startedAt = useApp.getState().threads[THREAD]?.enginePhase?.startedAt;
  expect(startedAt).toBeGreaterThanOrEqual(before - 90_000);
  expect(startedAt).toBeLessThanOrEqual(Date.now() - 90_000);
});

test("a turn that ran through a disconnect is taken up again, then ends with the engine's phase", async () => {
  const idle = { state: "idle", background: 0 };
  watchMachineConnection(LINUX, machineConnection(idle, { phase: "tool", turnAgeMs: 90_000 }));
  await openThread(THREAD);
  watchMachineConnection(LINUX, null);
  expect(useApp.getState().threads[THREAD]?.error).toBeUndefined();

  const phase: JsonObject = { phase: "tool", turnAgeMs: 120_000 };
  const back = machineConnection(idle, phase);
  watchMachineConnection(LINUX, back);
  await openThread(THREAD);
  const running = useApp.getState().threads[THREAD];
  expect(isRejoined(running)).toBe(true);
  expect(running?.turn?.startedAt).toBeLessThanOrEqual(Date.now() - 120_000);
  expect(running?.items.some((item) => item.kind === "turnEnd" || item.kind === "notice")).toBe(false);

  phase.phase = null;
  back.receive(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "_rustcode/session/turnPhase",
      params: { sessionId: RAW_THREAD, phase: null },
    }),
  );
  await openThread(THREAD);
  const ended = useApp.getState().threads[THREAD];
  expect(isRunning(ended)).toBe(false);
  expect(isLoaded(ended)).toBe(true);
  expect(ended?.error).toBeUndefined();
});
