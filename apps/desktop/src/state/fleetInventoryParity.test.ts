import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AcpConnection, type JsonObject } from "../acp/jsonrpc";
import type { Transport } from "../acp/transport";
import type { SessionSummary } from "../acp/types";
import { setShellTransport } from "../lib/shell";
import { useFleet } from "./fleet";
import { answerOrchestration, forgetMachineProjectsForTests, ruleThread } from "./host";
import { listSessions } from "./listSessions";
import { type Machine, refreshMachines, resetMachinesForTests, useMachines } from "./machines";
import { parseCall } from "./orchestration";
import { folderKeyOf } from "./sidebarHidden";
import { placeThread, type SectionId } from "./sidebarRows";
import { resetForTests, startMachineRouting, useApp, watchMachineConnection } from "./store";
import { emptyThread, idleSettled, SETTLE_AFTER_MS } from "./thread";
import { LOCAL_HOST } from "./threadKeys";
import { shownHere, type Visibility } from "./threadVisibility";
import { parentOf, topLevel } from "./topLevel";

const VPS_ID = "gw-lagos-vps";
const VPS_NAME = "LagosVPS";
const DISCOVERED_ID = "gw-mac-peer";
const DISCOVERED_NAME = "Studio Mac";
const PROJECT_A = "/home/lucas/code/rustcode";
const PROJECT_B = "/home/lucas/code/other";
const NOW = Date.now();

function pairedMachine(id: string, name: string, state: Machine["state"] = "connected"): Machine {
  return {
    id,
    name,
    platform: "linux",
    routes: [{ kind: "public", address: "wss://vps.example.com/ws", encrypted: true }],
    route: { kind: "public", address: "wss://vps.example.com/ws", encrypted: true },
    state,
    detail: null,
    hint: null,
    version: "1.71.3",
    retryInSecs: null,
    addedAt: "2026-11-02T09:00:00+00:00",
    lastConnectedAt: "2026-12-13T11:55:00+00:00",
  };
}

class FakeShell implements Transport {
  readonly name = "mock";
  machines: Machine[] = [pairedMachine(VPS_ID, VPS_NAME)];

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

function stubConnection(): AcpConnection {
  let conn!: AcpConnection;
  conn = new AcpConnection((line) => {
    const frame = JSON.parse(line) as JsonObject;
    if (typeof frame.id !== "number") return;
    const result =
      frame.method === "_rustcode/data/usage"
        ? { rows: [{ day: "2026-12-13" }], totals: { turns: 12, cost_usd: 1.5 } }
        : {};
    queueMicrotask(() => {
      if (!conn.isClosed) conn.receive(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
    });
  });
  return conn;
}

describe("desktop sidebar vs MCP inventory parity", () => {
  const fixtureSessions: SessionSummary[] = [
    {
      id: "t-working",
      title: "Active running",
      cwd: PROJECT_A,
      status: "running",
      updatedAt: NOW - 60_000,
    },
    {
      id: "t-idle",
      title: "Active recent idle",
      cwd: PROJECT_A,
      status: "idle",
      updatedAt: NOW - 300_000,
    },
    {
      id: "t-aged",
      title: "Active aged untouched",
      cwd: PROJECT_A,
      status: "idle",
      updatedAt: NOW - SETTLE_AFTER_MS - 60_000,
    },
    {
      id: "t-review",
      title: "Review waiting",
      cwd: PROJECT_A,
      status: "review",
      updatedAt: NOW - SETTLE_AFTER_MS - 60_000,
    },
    {
      id: "t-settled",
      title: "Explicitly settled",
      cwd: PROJECT_A,
      status: "done",
      updatedAt: NOW - 120_000,
    },
    {
      id: "t-settled-run",
      title: "Settled still running",
      cwd: PROJECT_A,
      status: "done",
      updatedAt: NOW - 30_000,
    },
    {
      id: "t-snoozed",
      title: "Snoozed thread",
      cwd: PROJECT_A,
      status: "idle",
      updatedAt: NOW - 60_000,
    },
    {
      id: "t-child",
      title: "Nested delegate",
      cwd: PROJECT_A,
      status: "idle",
      parent: { id: "t-working", title: "Active running", relationship: "delegate" },
      updatedAt: NOW - 90_000,
    },
    {
      id: "t-hidden",
      title: "Hidden on Mac",
      cwd: PROJECT_A,
      status: "idle",
      updatedAt: NOW - 100_000,
    },
    {
      id: "t-worktree",
      title: "Worktree branch",
      cwd: `${PROJECT_A}/.worktrees/fix`,
      worktree: { path: `${PROJECT_A}/.worktrees/fix`, branch: "fix/a", repo: PROJECT_A },
      status: "idle",
      updatedAt: NOW - 110_000,
    },
    {
      id: "t-other-project",
      title: "Other project thread",
      cwd: PROJECT_B,
      status: "idle",
      updatedAt: NOW - 120_000,
    },
    {
      id: "t-unassigned",
      title: "Unassigned thread",
      cwd: "",
      status: "idle",
      updatedAt: NOW - 130_000,
    },
  ];

  test("explains intentional sidebar exclusions and reconciles like-for-like MCP filters", () => {
    const snoozed: Record<string, number> = { "t-snoozed": NOW + 3_600_000 };
    const visibility: Visibility = {
      self: "mac-self",
      hiddenMachines: [],
      shown: [],
      hidden: ["t-hidden"],
      folders: [],
    };
    const visible = shownHere(fixtureSessions, visibility, [], folderKeyOf);
    const known = new Set(fixtureSessions.map((s) => s.id));
    const placed: Record<SectionId, string[]> = {
      working: [],
      pinned: [],
      threads: [],
      snoozed: [],
      settled: [],
    };
    const nested: string[] = [];
    for (const s of visible) {
      if (topLevel({ id: s.id, parent: s.parent }, [], known) === "nested" && parentOf(s, [])) {
        nested.push(s.id);
        continue;
      }
      const running = s.id === "t-working" || s.id === "t-settled-run";
      const section = placeThread({
        pinned: false,
        settled: s.status === "done",
        aged: s.status !== "review" && idleSettled(s.updatedAt, NOW, SETTLE_AFTER_MS),
        snoozed: (snoozed[s.id] ?? 0) > NOW,
        needs: false,
        working: running,
        fresh: false,
        layout: "shelf",
      });
      placed[section].push(s.id);
    }

    expect(visible.some((s) => s.id === "t-hidden")).toBe(false);
    expect(nested).toEqual(["t-child"]);
    expect(placed.working).toEqual(["t-working"]);
    expect(placed.snoozed).toEqual(["t-snoozed"]);
    expect(placed.settled).toEqual(["t-aged", "t-settled", "t-settled-run"]);
    expect(placed.threads).toEqual(["t-idle", "t-review", "t-worktree", "t-other-project", "t-unassigned"]);

    const caller = {
      id: "outside-caller",
      title: "Outside",
      folder: "",
      running: false,
    };
    const threads = fixtureSessions.map((s) => ({
      id: s.id,
      title: s.title ?? "",
      folder: s.cwd,
      worktree: s.worktree,
      parent: s.parent?.id,
      updatedAt: s.updatedAt,
      snoozedUntil: snoozed[s.id],
      running: s.id === "t-working" || s.id === "t-settled-run",
      status: s.status,
    }));

    const all = listSessions(threads, caller, "", true, {});
    const allCounts = all.counts as JsonObject;
    expect(allCounts.total).toBe(12);
    expect(allCounts.active).toBe(9);
    expect(allCounts.review).toBe(1);
    expect(allCounts.settled).toBe(2);
    expect(allCounts.running).toBe(2);
    expect(allCounts.snoozed).toBe(1);
    expect(allCounts.children).toBe(1);
    expect(allCounts.worktrees).toBe(1);
    expect(allCounts.unassigned).toBe(1);

    expect(allCounts).toMatchObject({ open: 10, done: 2, working: 2, idle: 10, stalled: 0 });
    const working = listSessions(threads, caller, "", true, { view: "working", summaryOnly: true });
    expect(working).toMatchObject({
      total: 2,
      returned: 0,
      has_more: false,
      sessions: [],
      counts: { done: 1, open: 1 },
    });
    expect(listSessions(threads, caller, "", true, { view: "done", execution: "running" }).total).toBe(1);
    expect(listSessions(threads, caller, "", true, { view: "snoozed" }).total).toBe(1);

    const projectA = listSessions(threads, caller, "", true, {
      project: PROJECT_A,
      lifecycle: "active",
      includeChildren: false,
      includeSnoozed: false,
    });
    const projectACounts = projectA.counts as JsonObject;
    const projectAIds = (projectA.sessions as JsonObject[]).map((r) => r.session_id);
    expect((projectA.scope as JsonObject).projects).toBe(PROJECT_A);
    expect(projectACounts.snoozed).toBe(0);
    expect(projectACounts.children).toBe(0);
    expect(new Set(projectAIds)).toEqual(
      new Set(["t-working", "t-idle", "t-aged", "t-hidden", "t-worktree"]),
    );

    const noWorktreesOrUnassigned = listSessions(threads, caller, "", true, {
      includeWorktrees: false,
      includeUnassigned: false,
    });
    const filteredCounts = noWorktreesOrUnassigned.counts as JsonObject;
    expect(filteredCounts.worktrees).toBe(0);
    expect(filteredCounts.unassigned).toBe(0);
    expect(filteredCounts.matching).toBe(10);
  });
});

test("agent filters and sort apply before a stable cursor page", () => {
  const args = { view: "open", sort: "attention", harness: "codex", limit: 1 };
  const page = parseCall({ tool: "list_sessions", args });
  if (!("tool" in page) || page.tool !== "list_sessions") throw new Error("expected list_sessions");
  const caller = { id: "caller", folder: PROJECT_A, title: "caller", running: false };
  const threads = (["stalled", "needs_input", "review", "done", "idle"] as const).map((status, i) => ({
    ...caller,
    id: String(i),
    title: ["C", "B", "A", "D", "E"][i]!,
    status,
    harness: i === 4 ? "claude" : "codex",
    updatedAt: 500 - i,
  }));
  const first = listSessions(threads, caller, "", true, page);
  expect(first).toMatchObject({
    total: 3,
    next: "1",
    counts: { working: 1, needs_input: 1, stalled: 1, review: 1 },
  });
  expect(listSessions(threads, caller, "", true, { ...page, after: "1" }).next).toBe("0");
  expect(listSessions(threads, caller, "", true, { ...page, sort: "title" }).next).toBe("2");
  expect(listSessions(threads, caller, "", true, { ...page, sort: "oldest" }).next).toBe("2");
  const invalid: JsonObject[] = [
    { view: "bad" },
    { sort: "bad" },
    { summary_only: "no" },
    { summary_only: true, after: "1" },
  ];
  for (const bad of invalid) {
    expect(parseCall({ tool: "list_sessions", args: bad })).toMatchObject({ code: "invalid" });
  }
});

describe("Mac desktop viewing VPS-hosted thread and paired vs discovered-only machines", () => {
  const shell = new FakeShell();

  beforeAll(async () => {
    setShellTransport(shell);
    await startMachineRouting();
    await refreshMachines();
  });

  afterAll(() => {
    watchMachineConnection(LOCAL_HOST, null);
    watchMachineConnection(VPS_ID, null);
    setShellTransport(null);
    resetMachinesForTests();
    useFleet.setState({ host: null, entries: [] });
    resetForTests();
  });

  beforeEach(() => {
    watchMachineConnection(LOCAL_HOST, null);
    watchMachineConnection(VPS_ID, null);
    resetForTests();
    forgetMachineProjectsForTests();
    useMachines.setState({ machines: [pairedMachine(VPS_ID, VPS_NAME)] });
    useFleet.setState({
      host: {
        hostId: "mac-local-id",
        name: "MacBook",
        nameUpdatedAt: null,
        platform: "macos",
        version: "1.71.3",
        lastSeenAt: "2026-12-13T12:00:00Z",
        via: null,
      },
      entries: [
        {
          hostId: DISCOVERED_ID,
          name: DISCOVERED_NAME,
          nameUpdatedAt: null,
          platform: "macos",
          version: "1.71.3",
          lastSeenAt: "2026-12-13T11:59:00Z",
          via: VPS_ID,
          capacity: { at: "2026-12-13T11:59:00Z", running_turns: 0 },
        },
      ],
    });
    watchMachineConnection(LOCAL_HOST, stubConnection());
    watchMachineConnection(VPS_ID, stubConnection());
  });

  test("distinguishes UI rendering machine from VPS thread owner and reports discovered-only peers as unknown", async () => {
    const vpsWorkingKey = `${VPS_ID}/vps-run-1`;
    const vpsIdleKey = `${VPS_ID}/vps-idle-1`;
    const macSettledKey = "mac-settled-1";

    useApp.setState({
      readAcrossProjects: true,
      machineNames: { [VPS_ID]: VPS_NAME },
      sessions: [
        {
          id: vpsWorkingKey,
          host: VPS_ID,
          title: "VPS running task",
          cwd: PROJECT_A,
          status: "running",
          updatedAt: NOW,
        },
        {
          id: vpsIdleKey,
          host: VPS_ID,
          title: "VPS recent task",
          cwd: PROJECT_A,
          status: "idle",
          updatedAt: NOW - 60_000,
        },
        {
          id: macSettledKey,
          title: "Mac settled task",
          cwd: "/Users/lucas/code/rustcode",
          status: "done",
          updatedAt: NOW - 120_000,
        },
      ],
      threads: {
        [vpsWorkingKey]: {
          ...emptyThread(vpsWorkingKey, PROJECT_A, "VPS running task"),
          turn: { kind: "user", startedAt: NOW - 5_000 },
        },
      },
    });

    const visibility: Visibility = {
      self: "mac-local-id",
      hiddenMachines: [],
      shown: [],
      hidden: [],
      folders: [],
    };
    const sidebarVisible = shownHere(useApp.getState().sessions, visibility, [], folderKeyOf);
    expect(sidebarVisible.map((s) => ({ id: s.id, owner: s.host ?? LOCAL_HOST }))).toEqual([
      { id: vpsWorkingKey, owner: VPS_ID },
      { id: vpsIdleKey, owner: VPS_ID },
      { id: macSettledKey, owner: LOCAL_HOST },
    ]);

    const machinesBody = (await answerOrchestration({
      sessionId: vpsWorkingKey,
      tool: "list_machines",
      args: { stats: true },
    })) as JsonObject;
    expect(machinesBody.error).toBeUndefined();
    expect(machinesBody.current).toBe(VPS_ID);
    expect(machinesBody.ui_machine_id).toBe("local");

    const rows = machinesBody.machines as JsonObject[];
    const vpsRow = rows.find((r) => r.id === VPS_ID)!;
    const discoveredRow = rows.find((r) => r.id === DISCOVERED_ID)!;
    expect(vpsRow.inventory).toBe("connected");
    expect(vpsRow.current).toBe(true);
    expect(vpsRow.running_threads).toBe(1);
    expect(discoveredRow.selector).toBe(DISCOVERED_ID);
    expect(discoveredRow.inventory).toBe("no_route");
    expect((discoveredRow.registration as JsonObject).state).toBe("listed_elsewhere");
    expect((discoveredRow.stats as JsonObject).coverage).toBe("unauthenticated");
    expect((discoveredRow.stats as JsonObject).threads).toBe("unknown");

    const fleet = machinesBody.fleet as JsonObject;
    expect(fleet.machines).toBe(rows.length);
    expect(fleet.unauthenticated).toBe(1);

    const vpsResult = (await answerOrchestration({
      sessionId: vpsWorkingKey,
      tool: "list_sessions",
      args: { machine: VPS_ID, all_projects: true },
    })) as JsonObject;
    expect(vpsResult.error).toBeUndefined();
    expect(vpsResult.machine_id).toBe(VPS_ID);
    expect((vpsResult.scope as JsonObject).machine_id).toBe(VPS_ID);
    expect(vpsResult.total).toBe(1);
    expect((vpsResult.sessions as JsonObject[])[0]?.session_id).toBe(vpsIdleKey);

    const macResult = (await answerOrchestration({
      sessionId: vpsWorkingKey,
      tool: "list_sessions",
      args: { machine: "local", all_projects: true },
    })) as JsonObject;
    expect(macResult.error).toBeUndefined();
    expect(macResult.machine_id).toBe("local");
    expect((macResult.scope as JsonObject).machine_id).toBe("local");
    expect(macResult.total).toBe(1);
    expect((macResult.sessions as JsonObject[])[0]?.session_id).toBe(macSettledKey);

    expect(ruleThread(useApp.getState(), macSettledKey)?.status).toBe("done");
    useApp.setState({ engineRunning: { [macSettledKey]: true } });
    const stillWorking = await answerOrchestration({
      sessionId: vpsWorkingKey,
      tool: "list_sessions",
      args: {
        machine: "local",
        all_projects: true,
        view: "working",
        lifecycle: "settled",
        summary_only: true,
      },
    });
    expect(stillWorking).toMatchObject({ total: 1, sessions: [], counts: { working: 1, done: 1, open: 0 } });
  });
});
