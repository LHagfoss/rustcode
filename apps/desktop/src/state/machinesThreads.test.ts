import { matches, threadHaystack } from "../ui/paletteActions";
import { sidebarScope } from "./sidebarScope";
import { isLoaded } from "./thread";
import { readVisibility } from "./threadVisibility";
// A thread on a paired computer, keyed by (machine, thread) and driven over
// that machine's own connection: the routing `state/store.ts` `connectionFor`
// does, the keys `state/threadKeys.ts` makes, and the read-only state a thread
// keeps while its machine is away. The shell and the machine are stand-ins for
// the app's own (`src-tauri/src/machines.rs`) and the mock's ACP.
//
// Everything this file attaches is process-global (the shell transport, the
// machines module's links, the store's machine map), so `afterAll` resets all
// of it: another test file's engine must never see these machines.

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AcpConnection, type JsonObject, obj, str } from "../acp/jsonrpc";
import { MockMachine } from "../acp/mock";
import type { Transport } from "../acp/transport";
import type { PermissionRequest } from "../acp/types";
import { setShellTransport } from "../lib/shell";
import * as machineMirror from "./machineMirror";
import {
  forgetMachineThread,
  type Machine,
  machineConnection,
  refreshMachines,
  refreshMachineThreads,
  resetMachinesForTests as resetMachineLinksForTests,
  useMachines,
} from "./machines";
import {
  answerPermission,
  connectionFor,
  connectionForThread,
  machineOfThread,
  moveThread,
  openThread,
  resetForTests,
  setPinned,
  setSnoozed,
  setThreadsStatus,
  settleThread,
  startMachineRouting,
  statusOf,
  threadIsRemote,
  threadOffline,
  useApp,
  watchMachineConnection,
} from "./store";
import { appendNotice, emptyThread, isLoading, isRunning, shownWhileLoading } from "./thread";
import { LOCAL_HOST, splitThreadKey, threadKey } from "./threadKeys";
import { threadsToReadOnReconnect } from "./threadMachines";
import { guardListedSnooze, receiveSnooze } from "./threadNotices";
import { guardListedFolder } from "./threadOpen";

const LINUX = "gw-7c1d9e4f2a8b6d30";
const STUDIO = "gw-8e1f4b7a5c2d4e6f";
const LINUX_THREAD = `${LINUX}/mock-linux-1`;
const LINUX_CWD = "/home/lars/code/rustcode";

function machine(id: string, name: string, state: Machine["state"] = "connected"): Machine {
  return {
    id,
    name,
    platform: "linux",
    version: "1.28.0",
    routes: [{ kind: "lan", address: "192.168.1.31:17879", encrypted: false }],
    route: { kind: "lan", address: "192.168.1.31:17879", encrypted: false },
    state,
    detail: null,
    hint: null,
    retryInSecs: null,
    addedAt: "2026-11-02T09:00:00+00:00",
    lastConnectedAt: "2026-11-08T09:00:00+00:00",
  };
}

/** The app's shell, answering the commands a machine's supervisor needs, without one. */
class FakeShell implements Transport {
  readonly name = "mock";
  machines: Machine[] = [machine(LINUX, "Lars's Linux box"), machine(STUDIO, "Studio")];
  calls: { command: string; args: Record<string, unknown> }[] = [];

  async start(): Promise<void> {}

  send(): void {}

  async restart(): Promise<void> {}

  async stop(): Promise<void> {}

  async call(command: string, args: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ command, args });
    if (command === "machines_list") return this.machines;
    if (command === "machine_connect") return { connected: true };
    if (command === "machine_send" || command === "machine_disconnect") return null;
    return null;
  }
}

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

let shell: FakeShell | null = null;

beforeAll(async () => {
  // Nothing a previous file left behind: its machines, its shell, its engine.
  resetForTests();
  shell = new FakeShell();
  setShellTransport(shell);
  await refreshMachines();
  await startMachineRouting();
  // The mock machine answers `session/list` with three threads once its channel is open.
  await sleep(50);
});

afterAll(() => {
  // Drops the machines' links, the store's machine map, its sessions and the shell: the next
  // file's `connect()` starts from nothing (state/store.ts `resetForTests`).
  resetForTests();
  resetMachineLinksForTests();
  setShellTransport(null);
  shell = null;
});

/** A thread on a machine, as the list the machine gave the store has it. */
function asListed(): void {
  useApp.setState({
    selectedId: null,
    threads: {},
    sessions: [
      {
        id: LINUX_THREAD,
        host: LINUX,
        cwd: LINUX_CWD,
        title: "Run the tests",
        updatedAt: Date.now(),
        harness: "claude",
        model: "sonnet-5.5",
      },
    ],
  });
}

/**
 * A connection whose writes the test can read, answering every request so the
 * store's calls settle. What a remote thread's operation sends is the test.
 */
function recordingConnection(): { conn: AcpConnection; sent: () => JsonObject[] } {
  const writes: string[] = [];
  let conn!: AcpConnection;
  conn = new AcpConnection((line) => {
    writes.push(line);
    const frame = JSON.parse(line) as JsonObject;
    if (typeof frame.id !== "number" || typeof frame.method !== "string") return;
    queueMicrotask(() => {
      if (conn.isClosed) return;
      conn.receive(
        JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { configOptions: [], sessions: [] } }),
      );
    });
  });
  return {
    conn,
    sent: () => writes.map((line) => JSON.parse(line) as JsonObject),
  };
}

function permissionFrame(id: number, sessionId: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: "call-1", title: "edit src/ui/Composer.tsx", kind: "edit" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Decline", kind: "reject_once" },
      ],
    },
  });
}

describe("thread keys", () => {
  test("a local thread keeps its bare id, and a remote one names its machine", () => {
    expect(threadKey(LOCAL_HOST, "9f1c-2d3e")).toBe("9f1c-2d3e");
    expect(threadKey(LINUX, "9f1c-2d3e")).toBe(`${LINUX}/9f1c-2d3e`);
    expect(splitThreadKey("9f1c-2d3e")).toEqual({ host: LOCAL_HOST, id: "9f1c-2d3e" });
    expect(splitThreadKey(`${LINUX}/9f1c-2d3e`)).toEqual({ host: LINUX, id: "9f1c-2d3e" });
  });

  test("only a key with a machine in front of it is remote", () => {
    expect(threadIsRemote("9f1c-2d3e")).toBe(false);
    expect(threadIsRemote(`${LINUX}/9f1c-2d3e`)).toBe(true);
    // A machine's own session id may hold a dash but never a slash (`state/threadKeys.ts`).
    expect(splitThreadKey("mock-linux-1").id).toBe("mock-linux-1");
  });
});

describe("a machine's threads", () => {
  test("its own connection is the one its threads route to", () => {
    const conn = machineConnection(LINUX);
    expect(conn).not.toBeNull();
    expect(connectionFor(LINUX)).toBe(conn);
    expect(connectionForThread(LINUX_THREAD)).toBe(conn);
    // This computer's threads stay on whatever local engine this process has (another test file
    // may have started one), never on a machine's.
    expect(connectionForThread("mock-linux-1")).toBe(connectionFor(LOCAL_HOST));
    expect(connectionFor(LOCAL_HOST)).not.toBe(conn);
    expect(threadOffline(LINUX_THREAD)).toBe(false);
    expect(machineOfThread(LINUX_THREAD)).toBe("Lars's Linux box");
  });

  test("its list arrives keyed by the machine, next to this computer's threads", () => {
    const sessions = useApp.getState().sessions;
    const linux = sessions.filter((s) => s.host === LINUX);
    expect(linux.map((s) => s.id)).toContain(LINUX_THREAD);
    expect(linux[0]?.host).toBe(LINUX);
    // The machine's own id on the machine, not the key, is what it lists.
    expect(linux.some((s) => s.id === "mock-linux-1")).toBe(false);
  });

  test("only session info can rename a paired machine's thread", () => {
    const conn = machineConnection(LINUX);
    if (!conn) throw new Error("the machine is not connected");
    const sessionId = "mock-linux-1";
    const cachedTitle = () => useMachines.getState().sessions[LINUX]?.find((s) => s.id === sessionId)?.title;
    const sidebarTitle = () => useApp.getState().sessions.find((s) => s.id === LINUX_THREAD)?.title;
    const emit = (update: JsonObject) =>
      conn.receive(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update },
        }),
      );

    try {
      for (const sessionUpdate of ["tool_call", "tool_call_update"]) {
        emit({
          sessionUpdate,
          toolCallId: "shell",
          title: "/usr/bin/zsh -lc 'sed -n 1,175p src/index.ts'",
          status: "in_progress",
          _meta: { rustcode: { toolName: "commandExecution" } },
        });
        expect(cachedTitle()).toBe("Run the tests");
        expect(sidebarTitle()).toBe("Run the tests");
      }

      emit({ sessionUpdate: "session_info_update", title: "Check the sidebar" });
      expect(cachedTitle()).toBe("Check the sidebar");
      expect(sidebarTitle()).toBe("Check the sidebar");
    } finally {
      emit({ sessionUpdate: "session_info_update", title: "Run the tests" });
    }
  });

  test("a rebuilt list replaces that machine's threads and leaves the others alone", () => {
    const before = useMachines.getState().sessions[LINUX] ?? [];
    expect(before).toHaveLength(3);
    // The machine reports one thread fewer, as it would after a settle.
    useMachines.setState((state) => ({
      sessions: { ...state.sessions, [LINUX]: before.slice(0, 2) },
    }));
    const remote = useApp.getState().sessions.filter((s) => s.host === LINUX);
    expect(remote.map((s) => s.id)).toEqual([LINUX_THREAD, `${LINUX}/mock-linux-2`]);
    expect(remote.some((s) => s.id === `${LINUX}/mock-linux-3`)).toBe(false);
    expect(useApp.getState().sessions.some((s) => s.host === STUDIO)).toBe(true);
    // Put the machine's list back for the tests after this one.
    useMachines.setState((state) => ({ sessions: { ...state.sessions, [LINUX]: before } }));
  });

  test("a disconnect keeps the complete live list without reviving mirror-only rows", async () => {
    if (!shell) throw new Error("Missing machine shell");
    const connected = shell.machines;
    const listed = useMachines.getState().sessions[LINUX];
    expect(listed).toHaveLength(3);
    const mirror = spyOn(machineMirror, "loadMirroredEntries").mockResolvedValue([
      { session: { id: "old", title: "Old release", cwd: LINUX_CWD } },
      { session: listed![0]!, transcriptRevision: 42 },
    ]);
    try {
      shell.machines = connected.map((m) => (m.id === LINUX ? { ...m, state: "offline" } : m));
      await refreshMachines();
      expect(useMachines.getState().sessions[LINUX]).toEqual(listed);
      expect(useMachines.getState().diskCopies[LINUX]).toEqual(new Set([`${LINUX}/${listed![0]!.id}`]));
      expect(useApp.getState().sessions.some((s) => s.id === LINUX_THREAD)).toBe(true);
    } finally {
      mirror.mockRestore();
      shell.machines = connected;
      await refreshMachines();
    }
  });

  test("a reconnect confirms a missing running parent before replacing the sidebar list", async () => {
    const conn = machineConnection(LINUX);
    if (!conn) throw new Error("Missing machine connection");
    const parent = { sessionId: "mock-linux-1", cwd: LINUX_CWD, _meta: { rustcode: { status: "running" } } };
    const child = (sessionId: string) => ({
      sessionId,
      cwd: LINUX_CWD,
      _meta: { rustcode: { parent: { sessionId: parent.sessionId } } },
    });
    const first = child("mock-linux-2");
    const second = child("mock-linux-3");
    const replies = [[parent, first, second], [first], [parent, first], [], []];
    const request = conn.request.bind(conn);
    const spy = spyOn(conn, "request").mockImplementation(<T>(...args: Parameters<typeof request>) =>
      args[0] === "session/list"
        ? Promise.resolve({ sessions: replies.shift() ?? [] } as T)
        : request<T>(...args),
    );
    const refresh = () =>
      new Promise<void>((resolve) => {
        const off = useMachines.subscribe((state, prev) => {
          if (state.sessions[LINUX] === prev.sessions[LINUX]) return;
          off();
          resolve();
        });
        refreshMachineThreads(LINUX);
      });
    try {
      await refresh();
      watchMachineConnection(LINUX, null);
      watchMachineConnection(LINUX, conn);
      await refresh();
      const remote = useApp.getState().sessions.filter((row) => row.host === LINUX);
      expect(remote.map((row) => row.id)).toEqual([LINUX_THREAD, threadKey(LINUX, first.sessionId)]);
      expect(remote[1]?.parent?.id).toBe(LINUX_THREAD);
      expect(replies).toHaveLength(2);
      await refresh();
      expect(useApp.getState().sessions.some((row) => row.host === LINUX)).toBe(false);
      expect(replies).toHaveLength(0);
    } finally {
      spy.mockRestore();
      await refresh();
    }
  });

  test("a thread another client starts on a machine is listed here at once", async () => {
    const conn = machineConnection(LINUX);
    expect(conn).not.toBeNull();
    const before = useApp.getState().sessions.length;
    // The link listed threads when it initialized, so the machine's server names what any client
    // makes there (`_rustcode/threads/created`); this request is not `createSession`, so only the
    // announcement can list the row.
    const answer = (await conn?.request("session/new", { cwd: "/home/lars/code/site" })) as JsonObject;
    const id = str(obj(answer)?.sessionId);
    if (!id) throw new Error("the machine named no thread");
    await sleep(5);
    const row = useApp.getState().sessions.find((s) => s.id === `${LINUX}/${id}`);
    expect(row?.host).toBe(LINUX);
    expect(row?.cwd).toBe("/home/lars/code/site");
    if (!row) throw new Error("Missing standalone thread");
    expect(row.parent).toBeUndefined();
    const view = { ...readVisibility(), machines: [], hidden: [], folders: [] };
    const scope = (shown: (typeof row)[]) =>
      sidebarScope([row], new Set(shown.map((s) => s.id)), "/Users/lucas/code/site", view, [LINUX]);
    expect(scope([]).excluded.has(LINUX)).toBe(true);
    expect(scope([row]).filtered.find((s) => matches(threadHaystack(s), "site"))?.id).toBe(row.id);
    expect(connectionForThread(row.id)).toBe(conn);

    expect(useApp.getState().sessions.length).toBe(before + 1);
    // The engine lists a session once it saved history: a read before its first turn keeps the
    // announced row.
    refreshMachineThreads();
    await sleep(20);
    expect(useMachines.getState().sessions[LINUX]?.some((s) => s.id === id)).toBe(true);
    // The app's own list survives the same read's mirror of the machine's list.
    expect(useApp.getState().sessions.some((s) => s.id === `${LINUX}/${id}`)).toBe(true);
    // Its first turn saves that history: the next read names it once, without the announcement.
    await conn?.request("session/prompt", {
      sessionId: id,
      prompt: [{ type: "text", text: "Keep it" }],
    });
    refreshMachineThreads();
    await sleep(20);
    const listed = (useMachines.getState().sessions[LINUX] ?? []).filter((s) => s.id === id);
    expect(listed).toHaveLength(1);
    expect(listed[0]?.title).toBe("Keep it");
    // Put the machine's list back for the tests after this one.
    const rest = (useMachines.getState().sessions[LINUX] ?? []).filter((s) => s.id !== id);
    useMachines.setState((state) => ({ sessions: { ...state.sessions, [LINUX]: rest } }));
  });

  test("a read keeps the running status a broadcast wrote on an announced, unlisted thread", async () => {
    const conn = machineConnection(LINUX);
    const answer = (await conn?.request("session/new", { cwd: "/home/lars/code/site" })) as JsonObject;
    const id = str(obj(answer)?.sessionId);
    if (!id) throw new Error("the machine named no thread");
    await sleep(5);
    // A status broadcast from the owner marks the announced row running.
    useMachines.setState((state) => ({
      sessions: {
        ...state.sessions,
        [LINUX]: (state.sessions[LINUX] ?? []).map((s) => (s.id === id ? { ...s, status: "running" } : s)),
      },
    }));
    // The machine does not list it yet: the read re-pushes the kept summary, which has no status.
    refreshMachineThreads();
    await sleep(20);
    const row = useMachines.getState().sessions[LINUX]?.find((s) => s.id === id);
    expect(row?.status).toBe("running");
    // Put the machine's list back for the tests after this one.
    const rest = (useMachines.getState().sessions[LINUX] ?? []).filter((s) => s.id !== id);
    useMachines.setState((state) => ({ sessions: { ...state.sessions, [LINUX]: rest } }));
  });

  test("a thread trashed on a machine leaves both lists", async () => {
    const conn = machineConnection(LINUX);
    const answer = (await conn?.request("session/new", { cwd: "/home/lars/code/site" })) as JsonObject;
    const id = str(obj(answer)?.sessionId);
    if (!id) throw new Error("the machine named no thread");
    await sleep(5);
    expect(useApp.getState().sessions.some((s) => s.id === `${LINUX}/${id}`)).toBe(true);
    // The machine's app trashes it: `_rustcode/threads/deleted` names it to every client.
    await conn?.request("_rustcode/threads/delete", { sessionId: id });
    await sleep(5);
    expect(useApp.getState().sessions.some((s) => s.id === `${LINUX}/${id}`)).toBe(false);
    expect(useMachines.getState().sessions[LINUX]?.some((s) => s.id === id)).toBe(false);
    // A read after it names nothing, and the announcement does not bring the row back.
    refreshMachineThreads();
    await sleep(20);
    expect(useApp.getState().sessions.some((s) => s.id === `${LINUX}/${id}`)).toBe(false);
  });

  test("a machine thread trashed while its link was down is gone from both lists, and stays gone", async () => {
    const conn = machineConnection(LINUX);
    const answer = (await conn?.request("session/new", { cwd: "/home/lars/code/site" })) as JsonObject;
    const id = str(obj(answer)?.sessionId);
    if (!id) throw new Error("the machine named no thread");
    await sleep(5);
    expect(useApp.getState().sessions.some((s) => s.id === `${LINUX}/${id}`)).toBe(true);
    // The window trashed it with no link, so the machine never said `_rustcode/threads/deleted`.
    forgetMachineThread(LINUX, id);
    expect(useMachines.getState().sessions[LINUX]?.some((s) => s.id === id)).toBe(false);
    expect(useApp.getState().sessions.some((s) => s.id === `${LINUX}/${id}`)).toBe(false);
    // A read that was in flight, or a late announcement, does not bring it back.
    refreshMachineThreads();
    await sleep(20);
    expect(useMachines.getState().sessions[LINUX]?.some((s) => s.id === id)).toBe(false);
    expect(useApp.getState().sessions.some((s) => s.id === `${LINUX}/${id}`)).toBe(false);
  });

  test("another machine's request is answered on that machine's connection", () => {
    // The connection the store listens on is the machine's own: what arrives there is routed by
    // `connectionForThread` when the answer goes back (state/store.ts `reply`).
    const conn = machineConnection(LINUX);
    expect(connectionForThread(LINUX_THREAD)).toBe(conn);
    expect(connectionForThread(`${STUDIO}/mock-studio-1`)).toBe(machineConnection(STUDIO));
    expect(connectionFor(LINUX)).not.toBe(connectionFor(STUDIO));
  });

  test("a machine that drops keeps its threads listed, read-only", () => {
    watchMachineConnection(LINUX, null);
    // Nothing to send on, so the thread is read-only; its row is still there.
    expect(connectionForThread(LINUX_THREAD)).toBeNull();
    expect(threadOffline(LINUX_THREAD)).toBe(true);
    expect(useApp.getState().sessions.some((s) => s.id === LINUX_THREAD)).toBe(true);
  });

  test("a machine that comes back is routed again", () => {
    const conn = machineConnection(LINUX);
    expect(conn).not.toBeNull();
    watchMachineConnection(LINUX, conn);
    expect(connectionForThread(LINUX_THREAD)).toBe(conn);
    expect(threadOffline(LINUX_THREAD)).toBe(false);
  });

  test("the mock machine answers a thread open and a turn on it", () => {
    const mock = new MockMachine("Studio");
    const loaded = mock.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "session/load",
        params: { sessionId: "mock-studio-1" },
      }),
    );
    expect(loaded).toHaveLength(3);
    expect(loaded[0]).toContain("mock-studio-1");
    const prompted = mock.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId: "mock-studio-1", prompt: [] },
      }),
    );
    expect(prompted.at(-1)).toContain("end_turn");
  });

  test("a machine speaking is not the local engine", () => {
    const remote = new AcpConnection(() => undefined);
    const local = connectionFor(LOCAL_HOST);
    watchMachineConnection(LINUX, remote);
    expect(connectionFor(LINUX)).toBe(remote);
    expect(connectionFor(LOCAL_HOST)).toBe(local);
    watchMachineConnection(LINUX, null);
    expect(connectionFor(LINUX)).toBeNull();
    // The local engine is untouched by a machine's channel closing.
    expect(connectionFor(LOCAL_HOST)).toBe(local);
    expect(remote.isClosed).toBe(false);
  });
});

describe("a remote thread's operations", () => {
  beforeEach(() => {
    // These tests drive a connection of their own; the machine's real one is put back by the
    // next test through `watchMachineConnection`, and the file's end resets everything.
    watchMachineConnection(LINUX, null);
    asListed();
    useApp.setState((s) => ({ features: { ...s.features, pins: true, status: true } }));
  });

  test("load, pin and status go over the machine's connection with its raw session id", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);

    await openThread(LINUX_THREAD);
    await setPinned([LINUX_THREAD], true);
    await setThreadsStatus([LINUX_THREAD], "review");

    const calls = sent().filter((frame) => typeof frame.method === "string");
    const params = (method: string) =>
      (calls.find((frame) => frame.method === method)?.params ?? {}) as JsonObject;
    expect(params("session/load").sessionId).toBe("mock-linux-1");
    expect(params("_rustcode/session/pin").session_id).toBe("mock-linux-1");
    expect(params("_rustcode/session/status").session_id).toBe("mock-linux-1");
    // A key is this window's name for a thread; the machine only knows its own id.
    expect(JSON.stringify(calls)).not.toContain(LINUX);
  });

  test("remote status updates immediately and rolls back if saving fails", async () => {
    let frame: JsonObject | undefined;
    const conn = new AcpConnection((line) => {
      frame = JSON.parse(line) as JsonObject;
    });
    watchMachineConnection(LINUX, conn);
    const saving = setThreadsStatus([LINUX_THREAD], "done");
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("done");
    await Promise.resolve();
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frame!.id, error: { code: -32601, message: "No" } }));
    expect(await saving).toBe(1);
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("idle");
  });

  test("settling a remote thread leaves it immediately and offers undo", async () => {
    const frames: JsonObject[] = [];
    const conn = new AcpConnection((line) => {
      const frame = JSON.parse(line) as JsonObject;
      if (frame.method === "_rustcode/session/status") frames.push(frame);
    });
    watchMachineConnection(LINUX, conn);
    useApp.setState({ selectedId: LINUX_THREAD, view: { kind: "chat" } });
    const saving = settleThread(LINUX_THREAD);
    expect(useApp.getState().selectedId).toBeNull();
    const undo = useApp.getState().toasts.find((t) => t.text.includes("Settled"))?.action;
    expect(undo?.label).toBe("Undo");
    undo?.run();
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("idle");
    await Promise.resolve();
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frames[0]!.id, result: {} }));
    await saving;
    await Promise.resolve();
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frames[1]!.id, result: {} }));
    await sleep();
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("idle");
  });

  test("successive remote changes reach the owner in order", async () => {
    const frames: JsonObject[] = [];
    const conn = new AcpConnection((line) => {
      const frame = JSON.parse(line) as JsonObject;
      if (frame.method === "_rustcode/session/status") frames.push(frame);
    });
    watchMachineConnection(LINUX, conn);
    const first = setThreadsStatus([LINUX_THREAD], "done");
    const second = setThreadsStatus([LINUX_THREAD], "idle");
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("idle");
    await Promise.resolve();
    expect(frames).toHaveLength(1);
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frames[0]!.id, result: {} }));
    await first;
    await Promise.resolve();
    expect(frames).toHaveLength(2);
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frames[1]!.id, result: {} }));
    await second;
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("idle");
  });

  test("an unsupported remote method cannot leave a local status mark", async () => {
    let conn!: AcpConnection;
    conn = new AcpConnection((line) => {
      const frame = JSON.parse(line) as JsonObject;
      queueMicrotask(() =>
        conn.receive(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            error: { code: -32601, message: "Method not found" },
          }),
        ),
      );
    });
    watchMachineConnection(LINUX, conn);
    const before = statusOf(useApp.getState(), LINUX_THREAD);
    expect(await setThreadsStatus([LINUX_THREAD], "done")).toBe(1);
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe(before);
    expect(useApp.getState().statusMarks[LINUX_THREAD]).toBeUndefined();
  });

  test("owner broadcasts update unopened remote threads", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    for (const [index, status] of (["done", "idle", "review"] as const).entries()) {
      conn.receive(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "mock-linux-1",
            update: {
              sessionUpdate: "session_info_update",
              _meta: {
                rustcode: {
                  pinned: index === 0,
                  status,
                  statusRevision: index + 1,
                  snoozedUntil: null,
                  snoozeRevision: index + 1,
                },
              },
            },
          },
        }),
      );
      expect(useApp.getState().pinned.includes(LINUX_THREAD)).toBe(index === 0);
      expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe(status);
    }
  });

  test("ordered owner events resist stale fields and restart their sequence on reconnect", () => {
    useMachines.setState((state) => ({
      sessions: { ...state.sessions, [LINUX]: [{ id: "mock-linux-1", cwd: LINUX_CWD, status: "idle" }] },
    }));
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const send = (target: AcpConnection, meta: JsonObject) =>
      target.receive(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "mock-linux-1",
            update: { sessionUpdate: "session_info_update", _meta: { rustcode: meta } },
          },
        }),
      );
    const until = Date.now() + 60_000;
    send(conn, {
      status: "done",
      statusRevision: 10,
      snoozedUntil: until,
      snoozeRevision: 20,
      cwd: "/new",
      taskWorkspaceId: null,
      folderRevision: 30,
    });
    send(conn, {
      status: "idle",
      statusRevision: 9,
      snoozedUntil: null,
      snoozeRevision: 19,
      cwd: "/old",
      taskWorkspaceId: null,
      folderRevision: 29,
    });
    expect(useApp.getState().sessions.find((row) => row.id === LINUX_THREAD)).toMatchObject({
      status: "done",
      cwd: "/new",
    });
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBe(until);
    expect(useMachines.getState().sessions[LINUX]?.[0]).toMatchObject({
      status: "done",
      cwd: "/new",
      snoozedUntil: until,
    });

    const worktree = { path: "/trees/task", repo: "/projects/site", branch: "fix/task" };
    send(conn, { cwd: worktree.path, repo: worktree.repo, worktree, folderRevision: 31 });
    expect(useApp.getState().sessions.find((row) => row.id === LINUX_THREAD)).toMatchObject({
      cwd: worktree.path,
      worktree,
    });
    expect(useMachines.getState().sessions[LINUX]?.[0]).toMatchObject({ cwd: worktree.path, worktree });

    send(conn, { status: "review", statusRevision: 11, snoozedUntil: null, snoozeRevision: 20 });
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("review");
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBe(until);

    const replacement = recordingConnection().conn;
    watchMachineConnection(LINUX, replacement);
    send(replacement, { status: "idle", statusRevision: 1, snoozedUntil: null, snoozeRevision: 1 });
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("idle");
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeUndefined();
  });

  test("offline status waits for the machine, and snooze refuses without hiding the thread", async () => {
    watchMachineConnection(LINUX, null);
    const before = statusOf(useApp.getState(), LINUX_THREAD);
    // A settle shows at once and waits for the machine (state/machineOutbox.test.ts).
    expect(await setThreadsStatus([LINUX_THREAD], "done")).toBe(0);
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe("done");
    expect(await setThreadsStatus([LINUX_THREAD], "idle")).toBe(0);
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe(before);
    expect(await setSnoozed(LINUX_THREAD, Date.now() + 60_000)).toBe(false);
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeUndefined();
  });

  test("successive folder moves display immediately and write in order", async () => {
    const sent: JsonObject[] = [];
    const conn = new AcpConnection((line) => {
      const frame = JSON.parse(line) as JsonObject;
      if (frame.method === "_rustcode/session/move") sent.push(frame);
    });
    watchMachineConnection(LINUX, conn);
    const snapshot = guardListedFolder();
    const first = moveThread(LINUX_THREAD, "/home/lars/first");
    const second = moveThread(LINUX_THREAD, "/home/lars/second");
    expect(useApp.getState().sessions.find((row) => row.id === LINUX_THREAD)?.cwd).toBe("/home/lars/second");
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: sent[0]!.id, result: { cwd: "/home/lars/first" } }));
    expect(await first).toBe(true);
    await Promise.resolve();
    expect(useApp.getState().sessions.find((row) => row.id === LINUX_THREAD)?.cwd).toBe("/home/lars/second");
    expect(sent).toHaveLength(2);
    const stale = useApp.getState().sessions.find((row) => row.id === LINUX_THREAD)!;
    expect(snapshot({ ...stale, cwd: LINUX_CWD }).cwd).toBe("/home/lars/second");
    conn.receive(
      JSON.stringify({ jsonrpc: "2.0", id: sent[1]!.id, error: { code: -32603, message: "failed" } }),
    );
    expect(await second).toBe(false);
    expect(useApp.getState().sessions.find((row) => row.id === LINUX_THREAD)?.cwd).toBe("/home/lars/first");
  });

  test("a successful folder move keeps the sidebar list when the owner confirms it", async () => {
    const sent: JsonObject[] = [];
    const conn = new AcpConnection((line) => {
      const frame = JSON.parse(line) as JsonObject;
      if (frame.method === "_rustcode/session/move") sent.push(frame);
    });
    watchMachineConnection(LINUX, conn);
    const saving = moveThread(LINUX_THREAD, "/home/lars/site");
    await Promise.resolve();
    const projected = useApp.getState().sessions;
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: sent[0]!.id, result: { cwd: "/home/lars/site" } }));
    expect(await saving).toBe(true);
    expect(useApp.getState().sessions).toBe(projected);
  });

  test("opposing snoozes stay visible while the owner answers in order", async () => {
    const sent: JsonObject[] = [];
    const conn = new AcpConnection((line) => {
      const frame = JSON.parse(line) as JsonObject;
      if (frame.method === "_rustcode/session/snooze") sent.push(frame);
    });
    watchMachineConnection(LINUX, conn);
    const until = Date.now() + 60_000;
    const snapshot = guardListedSnooze();
    const first = setSnoozed(LINUX_THREAD, until);
    const second = setSnoozed(LINUX_THREAD, null);
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeUndefined();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: sent[0]!.id, result: {} }));
    await first;
    await Promise.resolve();
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeUndefined();
    expect(sent).toHaveLength(2);
    receiveSnooze(LINUX_THREAD, until);
    expect(snapshot(LINUX_THREAD, until)).toBeNull();
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeUndefined();
    conn.receive(JSON.stringify({ jsonrpc: "2.0", id: sent[1]!.id, result: {} }));
    expect(await second).toBe(true);
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeUndefined();
  });

  test("a rejected remote snooze restores its previous value", async () => {
    let conn!: AcpConnection;
    conn = new AcpConnection((line) => {
      const frame = JSON.parse(line) as JsonObject;
      queueMicrotask(() =>
        conn.receive(
          JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32603, message: "failed" } }),
        ),
      );
    });
    watchMachineConnection(LINUX, conn);
    const saving = setSnoozed(LINUX_THREAD, Date.now() + 60_000);
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeDefined();
    expect(await saving).toBe(false);
    expect(useApp.getState().snoozed[LINUX_THREAD]).toBeUndefined();
  });

  test("snooze reaches the owner with the raw id", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    expect(await setSnoozed(LINUX_THREAD, 123456)).toBe(true);
    const call = sent().find((frame) => frame.method === "_rustcode/session/snooze");
    expect(call?.params).toEqual({ session_id: "mock-linux-1", until: 123456 });
  });

  test("a thread on an away machine still opens, read-only", async () => {
    watchMachineConnection(LINUX, null);
    await openThread(LINUX_THREAD);
    const thread = useApp.getState().threads[LINUX_THREAD];
    expect(thread).toBeDefined();
    expect(isLoaded(thread)).toBe(false);
    expect(thread?.cwd).toBe(LINUX_CWD);
    expect(thread?.title).toBe("Run the tests");
    expect(threadOffline(LINUX_THREAD)).toBe(true);
    expect(machineOfThread(LINUX_THREAD)).toBe("Lars's Linux box");
    // Opening again asks the machine once it is back, and opens this state meanwhile.
    await openThread(LINUX_THREAD);
    expect(isLoaded(useApp.getState().threads[LINUX_THREAD])).toBe(false);
  });

  test("a machine's orchestration call is routed through the app for that remote caller", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    await openThread(LINUX_THREAD);
    useApp.setState({ orchestration: true });
    conn.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 88,
        method: "_rustcode/orchestration",
        params: { sessionId: "mock-linux-1", tool: "list_machines", args: {} },
      }),
    );
    await sleep(10);
    const answer = sent().find((frame) => frame.id === 88);
    expect(answer?.result).toMatchObject({ current: LINUX });
    const machines = (answer?.result as { machines?: Array<{ id?: string; current?: boolean }> })?.machines;
    expect(machines?.some((m) => m.id === LINUX && m.current === true)).toBe(true);
    expect(machines?.some((m) => m.id === "local")).toBe(true);
    // An invalid remote call is still refused without starting anything.
    conn.receive(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 89,
        method: "_rustcode/orchestration",
        params: { call: { action: "start_session", thread_id: "mock-linux-1" } },
      }),
    );
    await sleep(10);
    const bad = sent().find((frame) => frame.id === 89);
    expect(JSON.stringify(bad)).toContain("error");
    expect(isRunning(useApp.getState().threads[LINUX_THREAD])).toBe(false);
  });

  test("an answer on a connected machine goes back on its connection", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    await openThread(LINUX_THREAD);

    conn.receive(permissionFrame(77, "mock-linux-1"));
    await sleep(5);
    const request = useApp.getState().threads[LINUX_THREAD]?.permissions[0];
    expect(request?.toolCallId).toBe("call-1");
    expect(request?.sessionId).toBe(LINUX_THREAD);

    answerPermission(request!, request!.options[0]!);
    expect(useApp.getState().threads[LINUX_THREAD]?.permissions).toHaveLength(0);
    expect(sent().some((frame) => frame.id === 77 && frame.result !== undefined)).toBe(true);
  });

  test("a drop takes an approval card with it and does not call the turn failed", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    await openThread(LINUX_THREAD);
    // The turn the engine asked for approval on.
    useApp.setState((s) => ({
      threads: {
        ...s.threads,
        [LINUX_THREAD]: {
          ...s.threads[LINUX_THREAD]!,
          turn: { kind: "user" as const, startedAt: Date.now() - 1000 },
        },
      },
    }));
    conn.receive(permissionFrame(78, "mock-linux-1"));
    await sleep(5);
    expect(useApp.getState().threads[LINUX_THREAD]?.permissions).toHaveLength(1);

    watchMachineConnection(LINUX, null);
    const thread = useApp.getState().threads[LINUX_THREAD];
    // The connection the request arrived on is gone, so the card goes with it. The turn goes on there.
    expect(isRunning(thread)).toBe(false);
    expect(thread?.permissions).toHaveLength(0);
    expect(thread?.error).toBeUndefined();
    expect(thread?.items.some((item) => item.kind === "turnEnd")).toBe(false);
    expect(thread?.items.at(-1)).toMatchObject({ kind: "notice", tone: "info" });
    expect(threadOffline(LINUX_THREAD)).toBe(true);
  });

  test("an answer with no connection is refused and keeps the card", () => {
    // The guard's own state: a request on a thread whose machine is away (a frame that arrived in
    // the moment before the drop clears it).
    watchMachineConnection(LINUX, null);
    asListed();
    const request: PermissionRequest = {
      rpcId: 79,
      sessionId: LINUX_THREAD,
      toolCallId: "call-2",
      title: "read src/ui/Composer.tsx",
      options: [{ id: "allow", name: "Allow once", kind: "allow_once" }],
      diffs: [],
    };
    useApp.setState((s) => ({
      threads: {
        ...s.threads,
        [LINUX_THREAD]: {
          ...emptyThread(LINUX_THREAD, LINUX_CWD, "Run the tests"),
          load: { phase: "loaded" as const },
          permissions: [request],
        },
      },
    }));
    answerPermission(request, request.options[0]!);
    expect(useApp.getState().threads[LINUX_THREAD]?.permissions).toHaveLength(1);
  });
});

test("remote announcements subscribe without selecting the thread and reconnect follows background work", async () => {
  asListed();
  const { conn, sent } = recordingConnection();
  watchMachineConnection(LINUX, conn);
  conn.receive(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "_rustcode/threads/created",
      params: {
        sessionId: "background-thread",
        _meta: { rustcode: { parent: { sessionId: "parent-thread", relationship: "delegate" } } },
        cwd: LINUX_CWD,
        title: "Background work",
        harness: "codex",
      },
    }),
  );
  await sleep(10);
  const key = threadKey(LINUX, "background-thread");
  expect(useApp.getState().sessions.find((row) => row.id === key)?.host).toBe(LINUX);
  expect(useApp.getState().sessions.find((row) => row.id === key)?.parent).toEqual({
    id: threadKey(LINUX, "parent-thread"),
    title: undefined,
    relationship: "delegate",
  });
  expect(
    sent().some(
      (frame) =>
        frame.method === "session/load" && (frame.params as JsonObject)?.sessionId === "background-thread",
    ),
  ).toBe(true);
  expect(useApp.getState().selectedId).toBeNull();
  useApp.setState((state) => ({
    sessions: state.sessions.map((row) => (row.id === key ? { ...row, status: "running" } : row)),
  }));
  watchMachineConnection(LINUX, null);
  const again = recordingConnection();
  watchMachineConnection(LINUX, again.conn);
  await sleep(10);
  expect(
    again
      .sent()
      .some(
        (frame) =>
          frame.method === "session/load" && (frame.params as JsonObject)?.sessionId === "background-thread",
      ),
  ).toBe(true);
  expect(useApp.getState().selectedId).toBeNull();
  watchMachineConnection(LINUX, null);
});

/** A connection that holds `session/load` until the test lets it answer, and answers the rest. */
function heldLoadConnection(): { conn: AcpConnection; loads: () => number; release: () => void } {
  const held: number[] = [];
  let conn!: AcpConnection;
  const answer = (id: number) =>
    queueMicrotask(() => {
      if (!conn.isClosed)
        conn.receive(JSON.stringify({ jsonrpc: "2.0", id, result: { configOptions: [], sessions: [] } }));
    });
  conn = new AcpConnection((line) => {
    const frame = JSON.parse(line) as JsonObject;
    if (typeof frame.id !== "number" || typeof frame.method !== "string") return;
    if (frame.method === "session/load") held.push(frame.id);
    else answer(frame.id);
  });
  return { conn, loads: () => held.length, release: () => held.splice(0).forEach(answer) };
}

test("a reconnect reads the open thread again in place and leaves an idle one until it is opened", async () => {
  asListed();
  const first = recordingConnection();
  watchMachineConnection(LINUX, first.conn);
  await openThread(LINUX_THREAD);
  useApp.setState((s) => ({
    threads: { ...s.threads, [LINUX_THREAD]: appendNotice(s.threads[LINUX_THREAD]!, "Tests passed.") },
  }));
  const copy = useApp.getState().threads[LINUX_THREAD]!;

  watchMachineConnection(LINUX, null);
  const background = heldLoadConnection();
  watchMachineConnection(LINUX, background.conn);
  await sleep(10);
  expect(background.loads()).toBe(0);
  expect(useApp.getState().threads[LINUX_THREAD]?.items).toEqual(copy.items);

  useApp.setState({ selectedId: LINUX_THREAD });
  watchMachineConnection(LINUX, null);
  const open = heldLoadConnection();
  watchMachineConnection(LINUX, open.conn);
  await sleep(10);
  expect(open.loads()).toBe(1);
  const reading = useApp.getState().threads[LINUX_THREAD];
  expect(isLoading(reading)).toBe(true);
  expect(shownWhileLoading(reading)?.items).toEqual(copy.items);
  open.release();
  await sleep(10);
  const read = useApp.getState().threads[LINUX_THREAD];
  expect(isLoaded(read)).toBe(true);
  expect(shownWhileLoading(read)).toBeUndefined();
  useApp.setState({ selectedId: null });
  watchMachineConnection(LINUX, null);
});

test("a reconnect reads again what is open, beside it, queued or running there, and nothing else", () => {
  const key = (id: string) => threadKey(LINUX, id);
  const thread = (id: string, queued = false) => ({
    ...emptyThread(key(id), LINUX_CWD),
    ...(queued ? { queue: [{ id: "q1", text: "next" }] as never } : {}),
  });
  const keys = threadsToReadOnReconnect(
    {
      selectedId: key("open"),
      peekId: key("beside"),
      threads: {
        [key("open")]: thread("open"),
        [key("beside")]: thread("beside"),
        [key("queued")]: thread("queued", true),
        [key("idle")]: thread("idle"),
        "local-thread": emptyThread("local-thread", "/Users/lars"),
      },
      sessions: [
        { id: key("running"), host: LINUX, cwd: LINUX_CWD, status: "running" },
        { id: key("asking"), host: LINUX, cwd: LINUX_CWD, status: "needs_input" },
        { id: key("idle"), host: LINUX, cwd: LINUX_CWD, status: "idle" },
        { id: threadKey(STUDIO, "running"), host: STUDIO, cwd: LINUX_CWD, status: "running" },
      ] as never,
    },
    LINUX,
  );
  expect(keys.sort()).toEqual(
    [key("open"), key("beside"), key("queued"), key("running"), key("asking")].sort(),
  );
});

test("an unopened remote thread reports its owner's running and needs-input states", () => {
  asListed();
  const { conn } = recordingConnection();
  watchMachineConnection(LINUX, conn);
  for (const status of ["running", "needs_input", "idle"] as const) {
    useApp.setState((state) => ({ sessions: state.sessions.map((row) => ({ ...row, status })) }));
    expect(statusOf(useApp.getState(), LINUX_THREAD)).toBe(status);
  }
  watchMachineConnection(LINUX, null);
});
