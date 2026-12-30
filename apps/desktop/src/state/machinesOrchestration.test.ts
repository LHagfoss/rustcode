// Agents across machines (orchestration version 11): a call that names a
// paired machine is executed over that machine's own connection, an id it
// returns carries the machine (`state/threadKeys.ts`), a call without one
// stays here, an offline machine is refused by name, a delegate that finishes
// there wakes its parent here as a local one does, and an answer about a
// keyed thread names the machine that thread runs on.
//
// Everything this file attaches is process-global (the shell transport, the
// machines module's links, the store's machine map): `afterAll` resets it.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AcpConnection, type JsonObject } from "../acp/jsonrpc";
import type { Transport } from "../acp/transport";
import { setShellTransport } from "../lib/shell";
import { answerOrchestration, forgetMachineProjectsForTests, resolveMachine } from "./host";
import {
  type Machine,
  onMachineThreadsReady,
  refreshMachines,
  resetMachinesForTests,
  useMachines,
} from "./machines";
import { connectionFor, resetForTests, startMachineRouting, useApp, watchMachineConnection } from "./store";
import { LOCAL_HOST } from "./threadKeys";

const LINUX = "gw-7c1d9e4f2a8b6d30";
const LINUX_NAME = "Lars's Linux box";
const LINUX_PROJECT = "/home/lars/code/rustcode";
const CALLER = "caller-1";
const CALLER_PROJECT = "/Users/lars/code/rustcode";
const REMOTE = `${LINUX}/remote-1`;

function machine(id: string, name: string, state: Machine["state"] = "connected"): Machine {
  return {
    id,
    name,
    platform: "linux",
    routes: [{ kind: "lan", address: "192.168.1.31:17879", encrypted: false }],
    route: { kind: "lan", address: "192.168.1.31:17879", encrypted: false },
    state,
    detail: null,
    hint: null,
    version: "1.28.0",
    retryInSecs: null,
    addedAt: "2026-11-02T09:00:00+00:00",
    lastConnectedAt: "2026-11-08T09:00:00+00:00",
  };
}

/** The app's shell, answering the commands a machine's supervisor needs, without one. */
class FakeShell implements Transport {
  readonly name = "mock";
  machines: Machine[] = [machine(LINUX, LINUX_NAME)];

  async start(): Promise<void> {}

  send(): void {}

  async restart(): Promise<void> {}

  async stop(): Promise<void> {}

  async call(command: string): Promise<unknown> {
    if (command === "machines_list") return this.machines;
    if (command === "machine_connect") return { connected: true };
    if (command === "machine_send" || command === "machine_disconnect") return null;
    return null;
  }
}

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** A snapshot the machine would answer `_rustcode/harnesses` with. */
const snapshot = {
  harnesses: [
    {
      id: "claude-code",
      name: "Claude Code",
      kind: "acp",
      builtin: true,
      known: true,
      enabled: true,
      installed: true,
      auth: "ok",
      command: [],
      capabilities: {},
      models: [{ id: "sonnet-5.5", name: "Sonnet 5.5", efforts: ["low", "high"] }],
      accounts: [],
    },
  ],
  default: { harness: "claude-code", model: "sonnet-5.5" },
  onboarded: true,
};

/**
 * A machine's connection whose writes the test can read: the machine answers
 * a harness listing and `session/new`, and every other request as a no-op.
 */
function recordingConnection(
  sessionId: string | (() => string) = "remote-1",
  answers: Record<string, (params: JsonObject) => unknown> = {},
): {
  conn: AcpConnection;
  sent: () => JsonObject[];
} {
  const next = typeof sessionId === "function" ? sessionId : () => sessionId;
  const writes: string[] = [];
  let conn!: AcpConnection;
  conn = new AcpConnection((line) => {
    writes.push(line);
    const frame = JSON.parse(line) as JsonObject;
    if (typeof frame.id !== "number" || typeof frame.method !== "string") return;
    const own = answers[frame.method];
    const result = own
      ? own((frame.params ?? {}) as JsonObject)
      : frame.method === "_rustcode/harnesses"
        ? snapshot
        : frame.method === "session/new"
          ? {
              sessionId: next(),
              configOptions: [],
              _meta: { rustcode: { harness: { id: "claude-code", capabilities: {} } } },
            }
          : { stopReason: "end_turn", configOptions: [] };
    queueMicrotask(() => {
      if (conn.isClosed) return;
      conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
    });
  });
  return { conn, sent: () => writes.map((line) => JSON.parse(line) as JsonObject) };
}

let shell: FakeShell | null = null;

/** The caller and the machine's thread as the app lists them. */
function listed(): void {
  useApp.setState({
    selectedId: null,
    orchestration: true,
    sessions: [
      {
        id: CALLER,
        cwd: CALLER_PROJECT,
        title: "Work the machine network",
        updatedAt: Date.now(),
        harness: "claude-code",
      },
    ],
    threads: {
      [CALLER]: {
        id: CALLER,
        cwd: CALLER_PROJECT,
        title: "Work the machine network",
        items: [],
        queue: [],
        permissions: [],
        turn: { kind: "user", startedAt: 0 },
        load: { phase: "loaded" },
      },
    } as never,
    links: {
      links: [],
      // This app's grant for a start on that machine, in its folder and there.
      grants: { [CALLER]: [`start@${LINUX}`, `start@${LINUX}:${LINUX_PROJECT}`] },
      counters: {},
      fanOuts: [],
    },
  });
}

/** The machine's thread as a copy this app has open, and the grants a read, message or stop needs. */
function withRemoteThread(): void {
  useApp.setState((s) => ({
    sessions: [
      ...s.sessions.filter((x) => x.id !== REMOTE),
      {
        id: REMOTE,
        cwd: LINUX_PROJECT,
        title: "Run the tests there",
        updatedAt: Date.now(),
        harness: "claude-code",
      },
    ],
    threads: {
      ...s.threads,
      [REMOTE]: {
        id: REMOTE,
        cwd: LINUX_PROJECT,
        title: "Run the tests there",
        items: [
          { kind: "user", text: "run it" },
          { kind: "assistant", text: "done" },
        ],
        queue: [],
        permissions: [],
        load: { phase: "loaded" },
      },
    } as never,
    links: {
      ...s.links,
      grants: {
        ...s.links.grants,
        [CALLER]: [...(s.links.grants[CALLER] ?? []), REMOTE, `interrupt:${REMOTE}`],
      },
    },
  }));
}

/** A link from the caller to a thread, for the calls that read the link book. */
function link(id: string, target: string) {
  return {
    id: `${CALLER}/${id}`,
    orchestrator: CALLER,
    target,
    orchestratorTitle: "Work the machine network",
    targetTitle: "child",
    message: "go",
    state: "working" as const,
    createdAt: Date.now(),
  };
}

beforeAll(async () => {
  resetForTests();
  shell = new FakeShell();
  setShellTransport(shell);
  const ready = new Promise<void>((resolve) => {
    const off = onMachineThreadsReady((id) => {
      if (id !== LINUX) return;
      off();
      resolve();
    });
  });
  await refreshMachines();
  await startMachineRouting();
  await ready;
});

afterAll(() => {
  resetForTests();
  resetMachinesForTests();
  setShellTransport(null);
  shell = null;
});

beforeEach(() => {
  // Stage operation lifecycles atomically without carrying errors between scenarios.
  useMachines.setState({
    discovery: { status: "idle" },
    connect: { status: "idle" },
    pairing: { status: "idle" },
    ssh: { status: "idle" },
    serverInstall: { status: "idle" },
    serverLink: { status: "idle" },
    probe: { status: "idle" },
  });
  forgetMachineProjectsForTests();
  listed();
  useMachines.setState({
    sessions: {
      [LINUX]: [
        {
          id: "remote-1",
          cwd: LINUX_PROJECT,
          title: "Run the tests there",
          updatedAt: Date.now(),
          harness: "claude-code",
        },
      ],
    },
  });
});

describe("naming a machine", () => {
  test("a call without one is this computer, never a main machine", () => {
    expect(resolveMachine(undefined)).toMatchObject({ host: LOCAL_HOST, id: "local" });
    expect(resolveMachine("  ")).toMatchObject({ host: LOCAL_HOST });
    expect(resolveMachine("local")).toMatchObject({ host: LOCAL_HOST });
  });

  test("a machine is its id or its name, any case", () => {
    expect(resolveMachine(LINUX)).toMatchObject({ host: LINUX });
    expect(resolveMachine("LARS'S LINUX BOX")).toMatchObject({ host: LINUX, name: LINUX_NAME });
  });

  test("an unknown name is refused with the ones there are", () => {
    const answer = resolveMachine("Studio") as { code?: string; message?: string };
    expect(answer.code).toBe("not_found");
    expect(answer.message).toContain("list_machines has");
    expect(answer.message).toContain(LINUX_NAME);
  });
});

describe("list_machines", () => {
  test("lists this computer and the paired one, with its harnesses and projects", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    expect(answer.error).toBeUndefined();
    const machines = answer.machines as JsonObject[];
    expect(machines).toHaveLength(2);
    // No local engine runs in this file: this computer is listed, and says it is away.
    expect(machines[0]).toMatchObject({ id: "local", current: true });
    expect(machines[1]).toMatchObject({ id: LINUX, name: LINUX_NAME, platform: "linux", state: "connected" });
    // What the machine says it can run and where it has worked, not this app's own answer:
    // its models and logins, and each project with the repository it is a checkout of.
    expect(machines[1]).toMatchObject({ version: "1.28.0", running_threads: 0, pending_requests: 0 });
    expect(machines[1]!.harnesses).toEqual([
      { id: "claude-code", name: "Claude Code", available: true, default: true, models: ["sonnet-5.5"] },
    ]);
    expect(machines[1]!.projects).toEqual([{ path: LINUX_PROJECT, name: "rustcode", remote: null }]);
  });

  test("a machine that is not connected says why and when it tries again", async () => {
    watchMachineConnection(LINUX, null);
    const saved = useMachines.getState().machines;
    useMachines.setState({
      machines: saved.map((m) =>
        m.id === LINUX ? { ...m, state: "offline", detail: "No route answered.", retryInSecs: 30 } : m,
      ),
    });
    try {
      const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
      expect((answer.machines as JsonObject[])[1]).toMatchObject({
        // On its retry clock: the app brings it back on its own.
        state: "reconnecting",
        reason: "No route answered.",
        retry_in_secs: 30,
      });
    } finally {
      useMachines.setState({ machines: saved });
    }
  });
});

describe("list_machines routes", () => {
  test("each route carries the result of its last test", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    useMachines.setState((state) => ({
      machines: state.machines.map((machine) =>
        machine.id === LINUX
          ? {
              ...machine,
              routes: [
                {
                  kind: "lan",
                  address: "192.168.1.44:17879",
                  encrypted: false,
                  probe: { outcome: "reachable", latencyMs: 4, detail: null, at: "2026-11-12T10:00:00Z" },
                },
                { kind: "vpn", address: "100.90.16.237:17879", encrypted: true, probe: null },
              ],
            }
          : machine,
      ),
    }));
    const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    expect(answer.probed).toBeUndefined();
    const routes = (answer.machines as JsonObject[])[1]!.routes as JsonObject[];
    expect(routes[0]).toMatchObject({
      address: "192.168.1.44:17879",
      probe: { result: "reachable", latency_ms: 4 },
    });
    expect(routes[1]).toMatchObject({ address: "100.90.16.237:17879", probe: null });
  });

  test("registration, reachability, authentication, actionability and freshness stay apart", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    const machine = (answer.machines as JsonObject[])[1]!;
    expect(machine).toMatchObject({
      registration: { state: "paired", source: "machines.json" },
      reachability: { state: "reachable", reason: "its connection to this app is open" },
      authentication: { state: "authenticated" },
      actionable: { state: true },
      analytics: { state: "unknown", as_of: expect.any(String) },
    });
    expect((answer.machines as JsonObject[])[0]).toMatchObject({
      registration: { state: "this_computer" },
      actionable: { state: true },
    });
  });

  test("a machine with no saved route is unknown rather than down, and not actionable", async () => {
    watchMachineConnection(LINUX, null);
    const saved = useMachines.getState().machines;
    useMachines.setState({
      machines: saved.map((m) => (m.id === LINUX ? { ...m, state: "offline", routes: [] } : m)),
    });
    try {
      const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
      const machine = (answer.machines as JsonObject[])[1]!;
      expect(machine.reachability).toMatchObject({ state: "unknown" });
      expect(String((machine.reachability as JsonObject).reason)).toContain("not evidence");
      expect(machine.authentication).toMatchObject({ state: "unknown" });
      expect((machine.actionable as JsonObject).state).toBeNull();
      expect(String((machine.actionable as JsonObject).needs)).toContain("connection open");
    } finally {
      useMachines.setState({ machines: saved });
    }
  });

  test("with stats, each machine says what it covers and an unreadable one is not a zero", async () => {
    watchMachineConnection(LINUX, null);
    const saved = useMachines.getState().machines;
    useMachines.setState({
      machines: saved.map((m) => (m.id === LINUX ? { ...m, state: "offline", routes: [] } : m)),
    });
    try {
      const answer = await answerOrchestration({
        sessionId: CALLER,
        tool: "list_machines",
        args: { stats: true },
      });
      const machines = answer.machines as JsonObject[];
      expect(machines[0]!.stats).toMatchObject({
        coverage: "unauthorized",
        turns: "unknown",
        cost_usd: "unknown",
      });
      expect(machines[1]!.stats).toMatchObject({
        coverage: "unreachable",
        threads: "unknown",
        turns: "unknown",
        cost_usd: "unknown",
      });
      expect(answer.fleet).toMatchObject({ machines: 2, included: 0, unreachable: 1, unauthorized: 1 });
      expect(String((answer.fleet as JsonObject).note)).toContain("unknown rather than 0");
    } finally {
      useMachines.setState({ machines: saved });
    }
  });

  test("stats are not read unless asked for", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    expect((answer.machines as JsonObject[])[1]!.stats).toBeUndefined();
    expect(answer.fleet).toBeUndefined();
  });

  test("a machine that refused its pairing is unauthenticated and cannot be acted on", async () => {
    watchMachineConnection(LINUX, null);
    const saved = useMachines.getState().machines;
    useMachines.setState({
      machines: saved.map((m) => (m.id === LINUX ? { ...m, state: "needsPairing" } : m)),
    });
    try {
      const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
      const machine = (answer.machines as JsonObject[])[1]!;
      expect(machine.authentication).toMatchObject({ state: "unauthenticated" });
      expect(machine.actionable).toMatchObject({ state: false, needs: "pairing it again" });
      expect(machine.state).toBe("revoked");
    } finally {
      useMachines.setState({ machines: saved });
    }
  });
});

describe("list_machines says why a machine is not connected", () => {
  test("a machine that answered and would not serve is unavailable, with the reason and the route", async () => {
    watchMachineConnection(LINUX, null);
    const detail =
      "the machine refused acp_open (internal): the relay to this machine's engine could not be opened; no RustCode engine is running there to relay to";
    useMachines.setState((state) => ({
      machines: state.machines.map((m) =>
        m.id === LINUX
          ? {
              ...m,
              state: "unavailable",
              reason: "server_not_running",
              detail,
              retryInSecs: 8,
              route: { kind: "vpn", address: "100.90.27.158:17879", encrypted: true },
            }
          : m,
      ),
    }));
    const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    expect((answer.machines as JsonObject[])[1]).toMatchObject({
      id: LINUX,
      state: "unavailable",
      cause: "server_not_running",
      reason: detail,
      retry_in_secs: 8,
      route: { kind: "vpn", address: "100.90.27.158:17879", encrypted: true },
    });
    // A call on it says what the machine said, not that it is offline.
    const refused = await answerOrchestration({
      sessionId: CALLER,
      tool: "list_sessions",
      args: { machine: LINUX },
    });
    expect(String((refused.error as JsonObject).message)).toContain("no RustCode engine is running there");
  });

  test("a machine on its retry clock is reconnecting, and a connected one carries no reason", async () => {
    watchMachineConnection(LINUX, null);
    useMachines.setState((state) => ({
      machines: state.machines.map((m) =>
        m.id === LINUX ? { ...m, state: "offline", reason: "unreachable", retryInSecs: 30 } : m,
      ),
    }));
    let answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    expect((answer.machines as JsonObject[])[1]).toMatchObject({
      state: "reconnecting",
      cause: "unreachable",
    });
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    const listed = (answer.machines as JsonObject[])[1]!;
    expect(listed.state).toBe("connected");
    expect(listed.reason).toBeUndefined();
    expect(listed.cause).toBeUndefined();
    expect(listed.retry_in_secs).toBeUndefined();
  });
});

describe("a machine's projects", () => {
  test("list_machines names the projects, never the folder a thread with no project lists", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    useMachines.setState({
      sessions: {
        [LINUX]: [
          { id: "remote-1", cwd: LINUX_PROJECT, title: "Run the tests there", updatedAt: Date.now() },
          // Its engine lists a stand-in for a thread that recorded no folder: the machine's home
          // folder, and `/` from one started by a service manager (issue 3425).
          {
            id: "remote-2",
            cwd: "/home/lars",
            title: "Legacy thread",
            updatedAt: Date.now(),
            workspaceUnknown: true,
          },
          { id: "remote-3", cwd: "/", title: "Older legacy thread", updatedAt: Date.now() },
        ],
      },
    });
    const answer = await answerOrchestration({ sessionId: CALLER, tool: "list_machines", args: {} });
    expect(answer.error).toBeUndefined();
    expect(((answer.machines as JsonObject[])[1]!.projects as JsonObject[]).map((p) => p.name)).toEqual([
      "rustcode",
    ]);
  });

  test("a start with no project on a machine that has none is refused, never sent to /", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    useMachines.setState({
      sessions: {
        [LINUX]: [{ id: "remote-1", cwd: "/", title: "Older legacy thread", updatedAt: Date.now() }],
      },
    });
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX_NAME },
    });
    expect(answer.error).toMatchObject({ code: "invalid" });
    expect(String((answer.error as JsonObject).message)).toContain("pass project");
    expect(sent().filter((frame) => frame.method === "session/new")).toEqual([]);
  });

  test("the app's own data folder is never the project a start picks", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    // The machine lists a thread it once started in its own data folder, and the newest one at
    // that: it is not a project, however recent it is (issue 3524).
    useMachines.setState({
      sessions: {
        [LINUX]: [
          { id: "remote-1", cwd: "/home/lars/.config/rustcode", title: "From thread", updatedAt: Date.now() },
          {
            id: "remote-2",
            cwd: LINUX_PROJECT,
            title: "Run the tests there",
            updatedAt: Date.now() - 60_000,
          },
        ],
      },
    });
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX_NAME },
    });
    expect(answer.error).toBeUndefined();
    const created = sent().find((frame) => frame.method === "session/new")?.params as JsonObject;
    expect(created).toMatchObject({ cwd: LINUX_PROJECT });

    // Nothing else there: it refuses, rather than starting a thread outside any project.
    useMachines.setState({
      sessions: {
        [LINUX]: [
          { id: "remote-1", cwd: "/home/lars/.config/rustcode", title: "From thread", updatedAt: Date.now() },
        ],
      },
    });
    const refused = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX_NAME },
    });
    expect(refused.error).toMatchObject({ code: "invalid" });
    expect(String((refused.error as JsonObject).message)).toContain("pass project");
  });
});

describe("a call on another machine", () => {
  test("starts the thread over that machine's connection and keys it with the machine", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX_NAME },
    });
    expect(answer.error).toBeUndefined();
    // The id is the key every later call resolves to that machine, and the answer says where.
    expect(answer.session_id).toBe(`${LINUX}/remote-1`);
    expect(answer.machine).toBe(LINUX_NAME);
    expect(answer.machine_id).toBe(LINUX);
    const calls = sent().filter((frame) => typeof frame.method === "string");
    const created = calls.find((frame) => frame.method === "session/new")?.params as JsonObject;
    expect(created).toMatchObject({ cwd: LINUX_PROJECT });
    expect(created._meta).toMatchObject({ rustcode: { harness: "claude-code", parent: CALLER } });
    // The turn goes to the machine's own session id, never the key.
    const prompted = calls.find((frame) => frame.method === "session/prompt");
    expect(prompted?.params).toMatchObject({ sessionId: "remote-1" });
  });

  test("names the thread it was asked for, on the machine that runs it", async () => {
    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", title: "Windows PC specs", machine: LINUX_NAME },
    });
    expect(answer.error).toBeUndefined();
    expect(answer.title).toBe("Windows PC specs");
    // The machine names its own thread from this: `thread_rename` is this computer's shell.
    const created = sent().find((frame) => frame.method === "session/new")?.params as JsonObject;
    expect(created._meta).toMatchObject({ rustcode: { title: "Windows PC specs" } });
  });

  test("its threads are listed with keys that carry the machine", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const listed = await answerOrchestration({
      sessionId: CALLER,
      tool: "list_sessions",
      args: { machine: LINUX },
    });
    expect(listed.error).toBeUndefined();
    expect(listed.machine).toBe(LINUX_NAME);
    expect(listed.sessions).toMatchObject([{ session_id: `${LINUX}/remote-1`, machine: LINUX_NAME }]);
  });

  test("read_session replays saved turns without opening a missing worktree", async () => {
    const id = `${LINUX}/gone`;
    const { conn, sent } = recordingConnection("gone", {
      "_rustcode/session/replay": ({ sessionId }) => ({
        sessionId,
        cwd: "/removed/worktree",
        updates: [
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: "run it" } },
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tests passed" } },
        ],
      }),
    });
    watchMachineConnection(LINUX, conn);
    useApp.setState((s) => ({
      sessions: [...s.sessions, { id, cwd: LINUX_PROJECT, title: "Removed checkout" }],
      links: { ...s.links, grants: { ...s.links.grants, [CALLER]: [id] } },
    }));
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "read_session",
      args: { session_id: id },
    });
    expect(answer.error).toBeUndefined();
    expect(String(answer.text)).toContain("tests passed");
    expect(sent().find((frame) => frame.method === "_rustcode/session/replay")?.params).toEqual({
      sessionId: "gone",
    });
    expect(sent().some((frame) => frame.method === "session/load")).toBe(false);
    expect(useApp.getState().threads[id]).toBeUndefined();
  });

  test("a call on a keyed id names that thread's machine, without machine", async () => {
    withRemoteThread();
    const read = await answerOrchestration({
      sessionId: CALLER,
      tool: "read_session",
      args: { session_id: REMOTE },
    });
    expect(read.error).toBeUndefined();
    expect(read.machine).toBe(LINUX_NAME);
    expect(read.machine_id).toBe(LINUX);
    expect(String(read.text)).toContain("run it");

    const { conn, sent } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const message = await answerOrchestration({
      sessionId: CALLER,
      tool: "message_session",
      args: { session_id: REMOTE, message: "again" },
    });
    expect(message.error).toBeUndefined();
    expect(message.machine).toBe(LINUX_NAME);
    // It went to the machine's own session id, never the key.
    const prompted = sent().find((frame) => frame.method === "session/prompt");
    expect(prompted?.params).toMatchObject({ sessionId: "remote-1" });

    const interrupt = await answerOrchestration({
      sessionId: CALLER,
      tool: "interrupt_session",
      args: { session_id: REMOTE },
    });
    expect(interrupt.error).toBeUndefined();
    expect(interrupt.machine).toBe(LINUX_NAME);

    const status = await answerOrchestration({
      sessionId: CALLER,
      tool: "thread_status",
      args: { session_id: REMOTE },
    });
    expect(status.error).toBeUndefined();
    expect(status.machine).toBe(LINUX_NAME);
  });

  test("thread_status without a target reports only the named machine's delegates", async () => {
    useApp.setState((s) => ({
      sessions: [
        ...s.sessions,
        { id: "local-2", cwd: CALLER_PROJECT, title: "Local child", updatedAt: Date.now() },
      ],
      links: { ...s.links, links: [link("9", "local-2"), link("10", REMOTE)] },
    }));
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "thread_status",
      args: { machine: LINUX },
    });
    expect(answer.error).toBeUndefined();
    expect(answer.machine).toBe(LINUX_NAME);
    expect((answer.delegates as JsonObject[]).map((entry) => entry.session_id)).toEqual([REMOTE]);
  });

  test("wait_session refuses a link that is not on the machine it names", async () => {
    useApp.setState((s) => ({
      sessions: [
        ...s.sessions,
        { id: "local-2", cwd: CALLER_PROJECT, title: "Local child", updatedAt: Date.now() },
      ],
      links: { ...s.links, links: [link("9", "local-2")] },
    }));
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "wait_session",
      args: { link_id: `${CALLER}/9`, machine: LINUX },
    });
    expect(answer.error).toMatchObject({ code: "invalid" });
    expect(String((answer.error as JsonObject).message)).toContain(`${CALLER}/9`);
    expect(String((answer.error as JsonObject).message)).toContain(LINUX_NAME);
  });

  test("a wait on an offline machine's link waits rather than refusing it", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const started = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX },
    });
    const id = String(started.link_id);
    // The link is still this app's to read: only the machine went away.
    watchMachineConnection(LINUX, null);
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "wait_session",
      args: { link_id: id, machine: LINUX, timeout_ms: 1 },
    });
    expect(answer.error).toBeUndefined();
    expect(answer.machine).toBe(LINUX_NAME);
    // A timeout or the link's own state, never an offline refusal.
    expect(Array.isArray(answer.links) || typeof answer.status === "string").toBe(true);
  });

  test("fan_out names the project on that machine", async () => {
    let n = 0;
    const { conn, sent } = recordingConnection(() => `fan-${++n}`);
    watchMachineConnection(LINUX, conn);
    // The grant names that folder there, as a remote start in it would.
    useApp.setState((s) => ({
      links: {
        ...s.links,
        grants: {
          ...s.links.grants,
          [CALLER]: [...(s.links.grants[CALLER] ?? []), `start@${LINUX}:/home/lars/other`],
        },
      },
    }));
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "fan_out",
      args: {
        prompt: "Run the tests there",
        machine: LINUX,
        project: "/home/lars/other",
        harnesses: [
          { harness: "claude-code", model: "sonnet-5.5" },
          { harness: "claude-code", effort: "high" },
        ],
      },
    });
    expect(answer.error).toBeUndefined();
    expect(answer.machine).toBe(LINUX_NAME);
    const cwds = sent()
      .filter((frame) => frame.method === "session/new")
      .map((frame) => (frame.params as JsonObject).cwd);
    expect(cwds).toEqual(["/home/lars/other", "/home/lars/other"]);
  });

  test("an offline machine is refused by name and when it went away", async () => {
    watchMachineConnection(LINUX, null);
    useMachines.setState({ offlineSince: { [LINUX]: Date.parse("2026-11-08T09:12:00") } });
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX_NAME },
    });
    expect(answer.error).toMatchObject({ code: "offline" });
    expect(String((answer.error as JsonObject).message)).toContain(LINUX_NAME);
    expect(String((answer.error as JsonObject).message)).toContain("offline since");
    // A second call on it says the same, and nothing was started there.
    const listed = await answerOrchestration({
      sessionId: CALLER,
      tool: "list_sessions",
      args: { machine: LINUX },
    });
    expect(listed.error).toMatchObject({ code: "offline" });
    expect(useApp.getState().threads[`${LINUX}/remote-1`]).toBeUndefined();
    expect(connectionFor(LINUX)).toBeNull();
  });
});

describe("the rest of the thread tools on another machine (orchestration 16)", () => {
  const WEBSITE = "/home/lars/code/website";
  /** A machine whose engine reads each folder's `origin` from `remotes`. */
  function withRemotes(
    remotes: Record<string, string | null>,
    more: Record<string, (p: JsonObject) => unknown> = {},
  ) {
    const recorded = recordingConnection("remote-1", {
      "_rustcode/project/read": (params) => ({
        path: params.path,
        git: true,
        remote: remotes[String(params.path)] ?? null,
      }),
      ...more,
    });
    watchMachineConnection(LINUX, recorded.conn);
    return recorded;
  }

  test("a start never lands in an unrelated project: it lists each one and its repository (B6)", async () => {
    // Every project there is another repository, the one named like the caller's included; the
    // newest is the website. (Threads earlier tests started there stay listed, as the app keeps a
    // thread it started until the machine lists it.)
    const { sent } = withRemotes({
      [WEBSITE]: "git@github.com:LHagfoss/website.git",
      [LINUX_PROJECT]: "https://github.com/someone-else/rustcode",
      "/home/lars/other": "https://github.com/LHagfoss/other",
    });
    useMachines.setState({
      sessions: { [LINUX]: [{ id: "remote-9", cwd: WEBSITE, title: "Site", updatedAt: Date.now() }] },
    });
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX_NAME },
    });
    expect(answer.error).toMatchObject({ code: "invalid" });
    const message = String((answer.error as JsonObject).message);
    expect(message).toContain(`${WEBSITE} (github.com/lhagfoss/website)`);
    expect(message).toContain("clone_project");
    expect(sent().filter((frame) => frame.method === "session/new")).toEqual([]);
  });

  test("list_projects and read_project read each folder's repository there", async () => {
    const { sent } = withRemotes({ [LINUX_PROJECT]: "https://github.com/LHagfoss/rustcode.git" });
    const listed = await answerOrchestration({
      sessionId: CALLER,
      tool: "list_projects",
      args: { machine: LINUX_NAME },
    });
    expect(listed.projects).toContainEqual(
      expect.objectContaining({ path: LINUX_PROJECT, remote: "github.com/lhagfoss/rustcode" }),
    );
    const read = await answerOrchestration({
      sessionId: CALLER,
      tool: "read_project",
      args: { path: LINUX_PROJECT, machine: LINUX },
    });
    expect(read.error).toBeUndefined();
    expect(read).toMatchObject({
      machine: LINUX_NAME,
      project: { path: LINUX_PROJECT, remote: "https://github.com/LHagfoss/rustcode.git" },
    });
    const reads = sent().filter((frame) => frame.method === "_rustcode/project/read");
    expect(reads.length).toBeGreaterThan(0);
  });

  test("clone_project clones there, and the clone is one of its projects", async () => {
    const url = "https://github.com/LHagfoss/notes.git";
    const { sent } = withRemotes(
      {},
      {
        "_rustcode/project/clone": (params) => ({
          path: `${params.parent}/notes`,
          git: true,
          remote: url,
        }),
      },
    );
    useApp.setState((s) => ({
      links: { ...s.links, grants: { [CALLER]: [`project:clone@${LINUX}:${url}`] } },
    }));
    const cloned = await answerOrchestration({
      sessionId: CALLER,
      tool: "clone_project",
      args: { url, parent: "/home/lars/code", machine: LINUX_NAME },
    });
    expect(cloned.error).toBeUndefined();
    expect(cloned).toMatchObject({ machine: LINUX_NAME, project: { path: "/home/lars/code/notes" } });
    const call = sent().find((frame) => frame.method === "_rustcode/project/clone")?.params;
    expect(call).toMatchObject({ url, parent: "/home/lars/code" });
    const listed = await answerOrchestration({
      sessionId: CALLER,
      tool: "list_projects",
      args: { machine: LINUX_NAME },
    });
    expect((listed.projects as JsonObject[]).map((p) => p.path)).toContain("/home/lars/code/notes");
  });

  test("answer_request answers a delegate's approval on its machine's connection", async () => {
    const { sent } = withRemotes({});
    withRemoteThread();
    useApp.setState((s) => ({
      threads: {
        ...s.threads,
        [REMOTE]: {
          ...s.threads[REMOTE]!,
          toolIndex: {},
          permissions: [
            {
              rpcId: 7,
              sessionId: REMOTE,
              toolCallId: "t1",
              title: "Run the test suite",
              options: [
                { id: "allow", name: "Allow once", kind: "allow_once" },
                { id: "deny", name: "Decline", kind: "reject_once" },
              ],
              diffs: [],
            },
          ],
        },
      } as never,
      links: {
        ...s.links,
        links: [link("1", REMOTE)],
        grants: { [CALLER]: [`answer:${REMOTE}:approval:Run the test suite`] },
      },
    }));
    const pending = await answerOrchestration({
      sessionId: CALLER,
      tool: "list_pending_requests",
      args: { machine: LINUX_NAME },
    });
    expect(pending.requests).toMatchObject([{ session_id: REMOTE, request_id: "7" }]);
    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "answer_request",
      args: { session_id: "remote-1", request_id: "7", choice: "allow_once", machine: LINUX_NAME },
    });
    expect(answer.error).toBeUndefined();
    expect(answer).toMatchObject({ session_id: REMOTE, machine: LINUX_NAME, choice: "allow_once" });
    const response = sent().find((frame) => frame.id === 7 && "result" in frame);
    expect(response?.result).toMatchObject({ outcome: { optionId: "allow" } });
  });

  test("search_sessions asks that machine's index, and read_activity its store", async () => {
    const { sent } = withRemotes(
      {},
      {
        "_rustcode/threads/search": () => ({
          results: [{ session_id: "remote-1", snippet: "a flaky test" }],
        }),
        "_rustcode/data/activity": () => ({ items: [] }),
      },
    );
    withRemoteThread();
    const found = await answerOrchestration({
      sessionId: CALLER,
      tool: "search_sessions",
      args: { query: "flaky", machine: LINUX_NAME },
    });
    expect(found.error).toBeUndefined();
    expect(found.sessions).toMatchObject([{ session_id: REMOTE, snippet: "a flaky test" }]);
    const activity = await answerOrchestration({
      sessionId: CALLER,
      tool: "read_activity",
      args: { session_id: "remote-1", machine: LINUX },
    });
    expect(activity.error).toBeUndefined();
    expect(activity.machine).toBe(LINUX_NAME);
    const asked = sent().find((frame) => frame.method === "_rustcode/data/activity")?.params;
    expect(asked).toMatchObject({ sessionId: "remote-1" });
  });

  test("thread_usage with machine reads that machine's store and names it", async () => {
    const { sent } = withRemotes(
      {},
      {
        "_rustcode/data/usage": () => ({
          group_by: "model",
          thread_id: "thread-a",
          rows: [{ harness: "pi", model: "deepseek-chat", input_tokens: 1200 }],
          totals: { input_tokens: 1200 },
        }),
      },
    );
    useApp.setState({ readAcrossProjects: true });
    const usage = await answerOrchestration({
      sessionId: CALLER,
      tool: "thread_usage",
      args: { group_by: "model", since: "2026-11", thread_id: "thread-a", machine: LINUX_NAME },
    });
    expect(usage.error).toBeUndefined();
    expect(usage).toMatchObject({
      machine: LINUX_NAME,
      machine_id: LINUX,
      scope: "every project",
      rows: [{ harness: "pi", model: "deepseek-chat" }],
    });
    expect(String(usage.not_recorded)).toContain("outside RustCode");
    const asked = sent().find((frame) => frame.method === "_rustcode/data/usage")?.params;
    expect(asked).toEqual({ since: "2026-11", groupBy: "model", threadId: "thread-a" });
    useApp.setState({ readAcrossProjects: false });
    const refused = await answerOrchestration({
      sessionId: CALLER,
      tool: "thread_usage",
      args: { machine: LINUX_NAME },
    });
    expect(refused.error).toMatchObject({ code: "not_allowed" });
  });

  test("thread_usage rejects an older peer that ignores the thread filter", async () => {
    withRemotes({}, { "_rustcode/data/usage": () => ({ group_by: "turn", rows: [], totals: {} }) });
    useApp.setState({ readAcrossProjects: true });
    const usage = await answerOrchestration({
      sessionId: CALLER,
      tool: "thread_usage",
      args: { group_by: "turn", thread_id: "thread-a", machine: LINUX_NAME },
    });
    expect(usage.error).toMatchObject({ code: "unavailable" });
  });

  test("manage_queue and update_session reach a keyed thread; its machine renames it", async () => {
    const { sent } = withRemotes(
      {},
      { "_rustcode/session/title": (params) => ({ title: params.title, kept: false }) },
    );
    withRemoteThread();
    useApp.setState((s) => ({
      links: {
        ...s.links,
        grants: { ...s.links.grants, [CALLER]: [...(s.links.grants[CALLER] ?? []), `organize:${REMOTE}`] },
      },
    }));
    const queue = await answerOrchestration({
      sessionId: CALLER,
      tool: "manage_queue",
      args: { session_id: REMOTE, action: "list" },
    });
    expect(queue.error).toBeUndefined();
    expect(queue).toMatchObject({ session_id: REMOTE, machine: LINUX_NAME, queued: [] });
    const renamed = await answerOrchestration({
      sessionId: CALLER,
      tool: "update_session",
      args: { session_id: REMOTE, title: "New name" },
    });
    expect(renamed.error).toBeUndefined();
    expect(renamed).toMatchObject({ session_id: REMOTE, title: "New name" });
    const asked = sent().find((frame) => frame.method === "_rustcode/session/title")?.params;
    expect(asked).toMatchObject({ session_id: "remote-1", title: "New name", user: false });
    // Without a thread, a named machine has no "this thread" to change.
    const none = await answerOrchestration({
      sessionId: CALLER,
      tool: "configure_session",
      args: { machine: LINUX_NAME },
    });
    expect(none.error).toMatchObject({ code: "invalid" });
  });
});

describe("a delegate that finishes on another machine", () => {
  test("its link settles and its parent is woken with the answer", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    const started = await answerOrchestration({
      sessionId: CALLER,
      tool: "start_session",
      args: { prompt: "Run the tests there", machine: LINUX },
    });
    expect(started.error).toBeUndefined();
    const link = String(started.link_id);
    // The parent is busy, so the wake waits in its queue instead of starting a turn here.
    await sleep(120);
    const state = useApp.getState();
    const settled = state.links.links.find((entry) => entry.id === link);
    expect(settled?.state).toBe("done");
    expect(settled?.machine).toBe(LINUX_NAME);
    // The wake names the link: the parent is told its remote delegate finished.
    const queued = state.threads[CALLER]?.queue ?? [];
    expect(queued.some((item) => item.wake && item.wakeLinks?.includes(link))).toBe(true);
  });
});

describe("machine handshake", () => {
  test("advertises Smart UI, rustcode-viz and orchestration as this app's settings say", async () => {
    const { machineInitializeParams } = await import("./store");
    const { CAPABILITY_VERSION } = await import("./orchestration");
    const meta = () =>
      (machineInitializeParams() as { clientCapabilities: { _meta: { rustcode: Record<string, unknown> } } })
        .clientCapabilities._meta.rustcode;
    const beforeSmart = useApp.getState().smartUi;
    const beforeOrch = useApp.getState().orchestration;
    try {
      useApp.setState({ smartUi: true, orchestration: true });
      expect(meta()).toMatchObject({
        smartUi: 1,
        visualizations: 2,
        threads: 1,
        orchestration: CAPABILITY_VERSION,
        engineOrchestration: 1,
      });
      useApp.setState({ smartUi: false, orchestration: false });
      expect(meta()).toMatchObject({ smartUi: 0 });
      expect(meta().orchestration).toBeUndefined();
      expect(meta().engineOrchestration).toBeUndefined();
    } finally {
      useApp.setState({ smartUi: beforeSmart, orchestration: beforeOrch });
    }
  });
});

describe("fleet access from remote threads and remote command execution", () => {
  test("a remote thread sees its own machine as current and can reach local threads", async () => {
    const { conn } = recordingConnection();
    watchMachineConnection(LINUX, conn);
    withRemoteThread();
    useApp.setState({ readAcrossProjects: true });

    const listed = await answerOrchestration(
      { sessionId: "remote-1", tool: "list_machines", args: {} },
      LINUX,
    );
    expect(listed.error).toBeUndefined();
    expect(listed.current).toBe(LINUX);
    expect(listed.machines).toContainEqual(expect.objectContaining({ id: LINUX, current: true }));
    expect(listed.machines).toContainEqual(expect.objectContaining({ id: "local" }));
    expect(
      (listed.machines as Array<{ id?: string; current?: boolean }>).find((m) => m.id === "local")?.current,
    ).toBeUndefined();

    // Omitting machine defaults to the remote thread's own machine.
    const ownSessions = await answerOrchestration(
      { sessionId: "remote-1", tool: "list_sessions", args: {} },
      LINUX,
    );
    expect(ownSessions.error).toBeUndefined();
    expect(ownSessions.machine_id).toBe(LINUX);

    // Passing machine: "local" reaches the desktop app's local machine.
    const localSessions = await answerOrchestration(
      { sessionId: "remote-1", tool: "list_sessions", args: { machine: "local", all_projects: true } },
      LINUX,
    );
    expect(localSessions.error).toBeUndefined();
    expect(localSessions.machine_id).toBe("local");
    expect(localSessions.sessions).toContainEqual(expect.objectContaining({ session_id: CALLER }));
  });

  test("run_machine_command executes on a remote machine at Full access without prompting", async () => {
    const { conn, sent } = recordingConnection("remote-1", {
      "_rustcode/machine/exec": (params) => ({
        success: true,
        output: `ran: ${params.command}`,
        cwd: params.cwd ?? LINUX_PROJECT,
        machine: LINUX_NAME,
      }),
    });
    watchMachineConnection(LINUX, conn);
    useApp.setState((s) => ({
      permissionModes: { ...s.permissionModes, [CALLER]: "full" },
    }));

    const answer = await answerOrchestration({
      sessionId: CALLER,
      tool: "run_machine_command",
      args: { command: "uname -a", machine: LINUX_NAME, cwd: LINUX_PROJECT, timeout_secs: 30 },
    });
    expect(answer.error).toBeUndefined();
    expect(answer).toMatchObject({
      success: true,
      output: "ran: uname -a",
      machine: LINUX_NAME,
      machine_id: LINUX,
    });
    expect(useApp.getState().grant).toBeNull();
    const rpc = sent().find((frame) => frame.method === "_rustcode/machine/exec");
    expect(rpc?.params).toMatchObject({
      command: "uname -a",
      cwd: LINUX_PROJECT,
      timeoutSecs: 30,
    });
  });

  test("run_machine_command asks for approval at Ask access and runs once granted", async () => {
    const { resolveGrant } = await import("./host");
    const { conn } = recordingConnection("remote-1", {
      "_rustcode/machine/exec": () => ({
        success: true,
        output: "ok",
        cwd: LINUX_PROJECT,
        machine: LINUX_NAME,
      }),
    });
    watchMachineConnection(LINUX, conn);
    useApp.setState((s) => ({
      permissionModes: { ...s.permissionModes, [CALLER]: "ask" },
    }));

    const pending = answerOrchestration({
      sessionId: CALLER,
      tool: "run_machine_command",
      args: { command: "hostname", machine: LINUX },
    });
    await sleep(10);
    expect(useApp.getState().grant?.kind).toBe("exec");
    resolveGrant("once");
    const answer = await pending;
    expect(answer.error).toBeUndefined();
    expect(answer).toMatchObject({ success: true, output: "ok", machine_id: LINUX });
  });
});

describe("merge_when_green from a thread on another machine", () => {
  test("waits and merges on that machine, in its folder, never on this computer (issue 4565)", async () => {
    const { resolveGrant } = await import("./host");
    const pull = {
      number: 4562,
      title: "Add rc tools",
      state: "open",
      branch: "feat/cli-rc-tools",
      ci: "pending",
    };
    const { conn, sent } = recordingConnection("remote-1", {
      "_rustcode/pulls/state": () => ({ branch: "feat/cli-rc-tools", pull }),
      "_rustcode/pulls/merge": (params) => ({
        number: params.number,
        state: "merged",
        merged: true,
        waitedSecs: 1,
      }),
    });
    watchMachineConnection(LINUX, conn);
    withRemoteThread();
    const pending = answerOrchestration(
      { sessionId: "remote-1", tool: "merge_when_green", args: { number: 4562 } },
      LINUX,
    );
    for (let i = 0; i < 100 && useApp.getState().grant === null; i++) await sleep(10);
    resolveGrant("once");
    expect(await pending).toMatchObject({ number: 4562, state: "watching" });
    for (let i = 0; i < 100 && !sent().some((f) => f.method === "_rustcode/pulls/merge"); i++)
      await sleep(10);
    const merge = sent().find((frame) => frame.method === "_rustcode/pulls/merge");
    expect(merge?.params).toMatchObject({ cwd: LINUX_PROJECT, number: 4562 });
    expect(connectionFor(LOCAL_HOST)).toBeNull();
  });
});
