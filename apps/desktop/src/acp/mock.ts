// design-lint: allow-file (fake link colours in canned data)

import {
  COMMANDS,
  configOptions,
  MOCK_DESKTOP_CONTROL,
  MOCK_SKILLS,
  type MockOptions,
  mockContext,
  mockDesktopSettingsSet,
  mockSettingsAnswer,
  withoutSkillContent,
} from "./mockFixtures";
import { mockGit, mockGitRun } from "./mockGit";
import { mockIssuesList } from "./mockIssues";
import { mockMachineMemory } from "./mockMachineMemory";
import { mockMachineStats } from "./mockMachineStats";
import { mockPortsCall } from "./mockPorts";
import { mockBrowserCall } from "./mockPreview";
// A fake `rustcode --acp` engine with canned traffic, for tests and for
// running the UI without an engine (`bun run dev:mock`, or `?transport=mock`).
// It speaks the same JSON-RPC lines as the real engine, including the
// harness contract in docs/harnesses.md, so the UI works before that lands.

import { BUILTIN_THEMES } from "../lib/themes";
import { arr, type Json, type JsonObject, num, obj, str } from "./jsonrpc";
import { MockConfigFiles } from "./mockConfigFiles";
import { MockConnections } from "./mockConnections";
import { handleMockData, isMockDataMethod } from "./mockData";
import { MockFolders, mockBrowse, mockCreate } from "./mockFolders";
import { ACP_CAPS, HARNESS_MODELS, initialHarnesses, MOCK_CUSTOM_MODELS, withLast } from "./mockHarnesses";
import { isLoopMethod, MockLoops } from "./mockLoops";
import { MOCK_LOCAL_HOST, mockHostEntry, mockNameWins, mockRemote } from "./mockMachineFixtures";
import { MockAddedMcp } from "./mockMcp";
import { MockMemory } from "./mockMemory";
import { MockOutside } from "./mockOutside";
import { runMockPrompt } from "./mockPrompt";
import { isMockPullMethod, MockPulls } from "./mockPulls";
import { isMockRemoteMethod, MockRemote } from "./mockRemote";
import { MOCK_REVIEW_GUIDE } from "./mockReviewGuide";
import {
  type MockThread,
  type MockWorktree,
  mockParent,
  seedBranchThreads,
  seedDecisionScenario,
  seedDelegatedThreads,
  seedDelegateLinks,
  seedDelegateTreeThreads,
  seedRepeatedNotices,
  seedThreads,
  seedToolRowsThread,
  text,
  update,
} from "./mockSeeds";
import {
  MOCK_CHARTS,
  MOCK_DASH,
  MOCK_HEADINGS,
  MOCK_KIT,
  MOCK_PROPOSAL,
  MOCK_RECONNECT_HTML,
  MOCK_RECONNECT_SHORTHAND,
  MOCK_REVIEW,
  MOCK_TABLE,
  MOCK_VIEW,
  MOCK_VIZ,
  mockLinkMeta,
} from "./mockSmartUi";
import { handleMockTransfer, isMockTransferMethod } from "./mockTransfer";
import { isMockWorktreeMethod, MockWorktrees } from "./mockWorktrees";
import type { HarnessSnapshot } from "./types";

export {
  MOCK_CHARTS,
  MOCK_DASH,
  MOCK_HEADINGS,
  MOCK_KIT,
  MOCK_PROPOSAL,
  MOCK_RECONNECT_HTML,
  MOCK_RECONNECT_SHORTHAND,
  MOCK_REVIEW,
  MOCK_TABLE,
  MOCK_VIEW,
  MOCK_VIZ,
  mockLinkMeta,
};

export class MockEngine {
  private readonly foldersSync = new MockFolders();
  /** What this computer knows of the others (`fleet.json`), by host id. */
  private textGenerators: JsonObject = { generators: [], selected: null };
  private fleet = new Map<string, JsonObject>();
  private configFiles = new MockConfigFiles({ "skills/github-voice": "v1", "themes/rain.toml": "rain" });
  /** This computer's own chosen name and when it was chosen (`machine.json`). */
  private ownName: { name: string; at: string } | null = null;
  private threads: MockThread[];
  private customModels = new Map<string, JsonObject[]>();
  private harnesses: HarnessSnapshot;
  private running = new Map<string, { cancelled: boolean; steers: string[] }>();
  private nextRpcId = 1000;
  private waiting = new Map<number, (result: JsonObject) => void>();
  private waitingPermissions = new Map<number, string>();
  private counter = 0;
  private loops = new MockLoops();
  private memory = new MockMemory();
  private connections = new MockConnections();
  private pulls = new MockPulls();
  private worktrees = new MockWorktrees();
  private remote: MockRemote;
  private agents = new Map<string, JsonObject[]>();
  /** The inbox seed runs once, after the list the app first reads. */
  private needsYouSeeded = false;
  /** The client's `_meta.rustcode.orchestration` at initialize. */
  private orchestration = 0;
  /** Discord Rich Presence (docs/discord-rich-presence.md), as `discord_rpc_enabled` holds it. */
  private presence = true;
  private readonly presenceStartedAt = Math.floor(Date.now() / 1000) - 754;
  private presenceStatus(): JsonObject {
    return {
      enabled: this.presence,
      discordDetected: true,
      preview: {
        name: "RustCode",
        details: "rustcode",
        state: "v1.0.0 · 4.2m tokens recorded",
        imageText: "RustCode — GitHub repository",
        button: { label: "Visit repo", url: "https://github.com/LHagfoss/rustcode" },
        buttons: [
          { label: "Visit repo", url: "https://github.com/LHagfoss/rustcode" },
          { label: "Install", url: "https://github.com/LHagfoss/rustcode#install" },
        ],
        startedAt: this.presence ? this.presenceStartedAt : null,
        live: this.presence,
        user: { id: "1", username: "lagos", displayName: "Lagos", avatarUrl: null },
      },
    };
  }
  /** The server settings of this machine (`_rustcode/settings`, docs/configuration.md). */
  private projectSettings: Record<string, JsonObject> = {};
  private serverSettings: JsonObject = {
    "default-permission-mode": "ask",
    "resume-after-restart": true,
    "continue-after-limit": true,
    "merge-when-green": false,
    "auto-compact-mode": "size",
    "auto-compact-threshold": 150_000,
    orchestration: true,
    "delegates-total": 8,
    "delegates-per-thread": 4,
    "read-across-projects": true,
    "delegate-presets": [],
    "limit-fallback": false,
    "limit-fallback-map": [],
    "wake-batch-seconds": 60,
    "workflow-concurrency": 3,
    "workflow-call-budget": 40,
    "workflow-timeout-minutes": 60,
    "workflow-kept-runs": 20,
    "workflow-token-budget": 0,
    "workflow-cost-budget-usd": 0,
    "orchestration-cli-only": false,
  };
  /** The payload-capture switches (docs/data-store.md › Captured payloads), off as `config.toml` defaults them. */
  private payloadCapture = { providerPayloads: false, harnessRpcPayloads: false };
  /** The thread mirror's switch and opt-outs (`engine/src/acp/mirror.rs`). */
  private mirror = { enabled: true, excludedProjects: [] as string[] };
  /** Outside agents (Settings › Outside agents), in `mockOutside.ts`. */
  private outside = new MockOutside();
  /** The engine's themes: the app's built-ins plus one user theme, as `_rustcode/themes` lists them. */
  private themes: JsonObject[] = [
    ...BUILTIN_THEMES.map((t) => ({ ...t, tokens: { ...t.tokens } }) as unknown as JsonObject),
    {
      name: "graphite",
      description: "Graphite: lighter greys, round corners",
      source: "user",
      path: "~/.config/rustcode/themes/graphite.toml",
      mode: "dark",
      radius: "round",
      tokens: {
        ...BUILTIN_THEMES[0]!.tokens,
        bg: "#101012",
        sidebar: "#141416",
        surface: "#1a1a1d",
        surface_2: "#212125",
        surface_3: "#2a2a2f",
        accent: "#8b8bf5",
        focus: "#8b8bf5",
        selection: "#8b8bf54d",
      },
    },
  ];
  private activeTheme = "rustcode";
  /** MCP servers the mock restarted through `_rustcode/capabilities/mcp/restart`. */
  private mcpRestarted = new Set<string>();
  private mcpAdded = new MockAddedMcp();
  private mcpKeys = new Map<string, { envKeys: string[]; headerKeys: string[] }>();
  /**
   * The timed approvals `_rustcode/permissions` lists: one seeded hour so the
   * details panel has "Allowed for 42m · Revoke" to show, and whatever the user
   * granted while the mock ran.
   */
  private grants: JsonObject[] = [
    {
      id: "prefix-v1:bun test",
      prefix: "bun test",
      expiresAt: Math.floor(Date.now() / 1000) + 42 * 60,
      remainingSecs: 42 * 60,
    },
  ];

  /** A timed approval the user just gave in the mock: listed and revocable like the engine's. */
  private addGrant(prefix: string) {
    const remainingSecs = 60 * 60;
    const id = `prefix-v1:${prefix}`;
    this.grants = [
      { id, prefix, expiresAt: Math.floor(Date.now() / 1000) + remainingSecs, remainingSecs },
      ...this.grants.filter((grant) => str(grant.id) !== id),
    ];
  }

  private themesSnapshot(): JsonObject {
    return { active: this.activeTheme, themes: this.themes as unknown as Json };
  }

  /** The MCP rows `_rustcode/capabilities` lists; `fagbrev` starts failed until it is restarted. */
  private mcpServers(): JsonObject[] {
    const up = this.mcpRestarted.has("fagbrev");
    const rows: JsonObject[] = [
      {
        name: "github",
        transport: "http",
        target: "https://api.githubcopilot.com/mcp/",
        enabled: true,
        scope: "user",
        connection: "connected",
        tools: 41,
        error: null,
        envKeys: [],
        headerKeys: ["Authorization"],
      },
      {
        name: "sqlite",
        transport: "stdio",
        target: "uvx mcp-server-sqlite",
        enabled: false,
        scope: "user",
        connection: "disabled",
        tools: 0,
        error: null,
        envKeys: [],
        headerKeys: [],
      },
      up
        ? {
            name: "fagbrev",
            transport: "stdio",
            target: "npx -y fagbrev-mcp",
            enabled: true,
            scope: "user",
            connection: "connected",
            tools: 3,
            error: null,
            envKeys: ["FAGBREV_API_KEY"],
            headerKeys: [],
          }
        : {
            name: "fagbrev",
            transport: "stdio",
            target: "npx -y fagbrev-mcp",
            enabled: true,
            scope: "user",
            connection: "failed",
            tools: 0,
            error: "MCP server 'fagbrev' failed to start: spawn npx ENOENT",
            envKeys: ["FAGBREV_API_KEY"],
            headerKeys: [],
          },
      ...this.mcpAdded.servers,
    ];
    return rows.map((row) => {
      const keys = this.mcpKeys.get(str(row.name) ?? "");
      return keys ? { ...row, ...keys } : row;
    });
  }

  private updateMcpKeys(params: JsonObject) {
    const name = str(params.name) ?? "";
    const server = this.mcpServers().find((row) => str(row.name) === name);
    if (!server)
      throw Object.assign(new Error(`MCP server '${name}' is not in the user config`), {
        code: -32602,
      });
    const http = str(server.transport) === "http";
    const existing = (http ? arr(server.headerKeys) : arr(server.envKeys)).map(String);
    const lines = (http ? arr(params.headers) : arr(params.env)).map(String);
    const keep = new Set((http ? arr(params.retain_headers) : arr(params.retain_env)).map(String));
    const names = lines.map((line) => line.split(http ? ":" : "=")[0]!.trim()).filter(Boolean);
    const next = [...new Set([...names, ...existing.filter((key) => keep.has(key))])];
    this.mcpKeys.set(name, {
      envKeys: http ? arr(server.envKeys).map(String) : next,
      headerKeys: http ? next : arr(server.headerKeys).map(String),
    });
  }

  /** `_rustcode/environment/sync` (`rustcode/engine/src/fleet.rs`): merge a report, answer with ours. */
  private machineSync(ask: JsonObject): JsonObject {
    const from = obj(ask.from);
    const fromId = str(from?.hostId) ?? "";
    for (const raw of [...arr(ask.entries), ...(from ? [from as Json] : [])]) {
      const entry = obj(raw);
      const id = str(entry?.hostId);
      if (!entry || !id) continue;
      if (id === MOCK_LOCAL_HOST.id) {
        const at = str(entry.nameUpdatedAt);
        const name = str(entry.name);
        if (at && name && (!this.ownName || at > this.ownName.at)) this.ownName = { name, at };
        continue;
      }
      if (mockNameWins(entry, this.fleet.get(id)) || !this.fleet.has(id)) {
        const told: JsonObject = { ...entry };
        delete told.via;
        if (fromId && id !== fromId) told.via = fromId;
        this.fleet.set(id, told);
      }
    }
    const host = mockHostEntry({
      ...MOCK_LOCAL_HOST,
      name: this.ownName?.name ?? MOCK_LOCAL_HOST.name,
    });
    return {
      host: this.ownName ? { ...host, nameUpdatedAt: this.ownName.at } : host,
      entries: [...this.fleet.values()],
    };
  }

  /** A restarted engine reads the threads the one before it saved, as the real one reads its folders. */
  adoptThreads(previous: MockEngine): void {
    this.threads = previous.threads;
  }

  constructor(
    private readonly emit: (line: string) => void,
    private readonly options: MockOptions = {},
  ) {
    const scenario = options.scenario ?? "default";
    this.threads =
      scenario === "default"
        ? seedThreads()
        : scenario === "delegated"
          ? seedDelegatedThreads()
          : scenario === "delegates"
            ? seedDelegateTreeThreads()
            : scenario === "branches"
              ? seedBranchThreads()
              : [];
    if (scenario === "decisions") {
      const fixture = seedDecisionScenario();
      this.threads = fixture.threads;
      this.options.links ??= fixture.book;
    }
    // The stored book is the only one the app reads at connect; a scenario brings its own.
    if (options.notices === "repeat") seedRepeatedNotices(this.threads);
    if (scenario === "delegates") {
      this.options.links ??= {
        links: seedDelegateLinks() as unknown as Json,
        grants: {},
        counters: {},
        fanOuts: [],
      };
    }
    // A thread of its own for a tool row's hard cases, in front of the scenario's own.
    if (options.tools === "background") this.threads = [seedToolRowsThread(), ...this.threads];
    this.harnesses = withLast(initialHarnesses(scenario !== "onboarding"));
    this.remote = new MockRemote(options, this.threads);
  }

  private get delay() {
    return this.options.delayMs ?? 40;
  }

  /**
   * The inbox's demo: a question, an approval and a failed turn on threads the
   * app has not opened, so the list has something to show on first open. Each
   * request is asked like a live one and answered by the app's own cards.
   */
  private seedNeedsYou() {
    const has = (id: string) => this.threads.some((t) => t.id === id);
    // One of each risk level, so the card's tint and preview are visible in the mock:
    // a read-only call, an edit with a diff, and a command that would destroy a tree.
    if (has("mock-thread-1")) {
      void this.ask("session/request_permission", {
        sessionId: "mock-thread-1",
        toolCall: {
          toolCallId: "seed-approval-1",
          title: "edit src/ui/Composer.tsx",
          kind: "edit",
          rawInput: {
            path: "src/ui/Composer.tsx",
            summary: "Tighten the composer's send button",
          },
        },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          {
            optionId: "allow_hour",
            name: "Allow for 1 hour `edit src/ui/Composer.tsx`",
            kind: "allow_always",
          },
          { optionId: "always", name: "Always allow `edit src/ui/Composer.tsx`", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      }).then((answer) => {
        // An hour granted here is listed and revocable, like the engine's own.
        if (obj(answer.outcome)?.optionId === "allow_hour") this.addGrant("edit src/ui/Composer.tsx");
      });
    }
    if (has("mock-thread-4")) {
      void this.ask("session/request_permission", {
        sessionId: "mock-thread-4",
        toolCall: {
          toolCallId: "seed-approval-destructive",
          title: "bash",
          kind: "execute",
          rawInput: {
            command: "rm -rf node_modules && bun install",
            cwd: "/Users/you/.config/rustcode/worktrees/rustcode/feat-login-form",
            summary: "Start the dependencies over",
          },
        },
        // A harness that offers grants for a destructive command: the app must
        // show only Allow once and Reject (lib/approval.ts `grantAllowed`).
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "allow_hour", name: "Allow for 1 hour `rm -rf node_modules`", kind: "allow_always" },
          { optionId: "always", name: "Always allow `rm -rf node_modules`", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
    }
    if (has("mock-thread-claude")) {
      void this.ask("session/request_permission", {
        sessionId: "mock-thread-claude",
        toolCall: {
          toolCallId: "seed-question-1",
          title: "Which tone?",
          rawInput: {
            header: "Pricing copy",
            question: "Which tone should the pricing blurbs use?",
            options: ["Plain and short", "Warmer, more human", "Keep the current voice"],
            descriptions: [
              "Three lines, no adjectives",
              "Talks to one reader at a time",
              "Only fix the jargon",
            ],
            multiple: false,
          },
        },
        options: [
          { optionId: "tone-plain", name: "Plain and short", kind: "allow_once" },
          { optionId: "tone-warm", name: "Warmer, more human", kind: "allow_once" },
          { optionId: "tone-keep", name: "Keep the current voice", kind: "allow_once" },
        ],
        _meta: {
          rustcode: {
            kind: "question",
            version: 2,
            questionId: "seed-question-1",
            answerKinds: ["options", "text", "attachments"],
          },
        },
      });
    }
    if (has("mock-thread-4")) {
      void this.ask("session/request_permission", {
        sessionId: "mock-thread-4",
        toolCall: {
          toolCallId: "seed-approval-4",
          title: "edit src/ui/LoginForm.tsx",
          kind: "edit",
          content: [
            {
              type: "diff",
              path: "src/ui/LoginForm.tsx",
              oldText: '  <button type="submit">Sign in</button>',
              newText: '  <button type="submit" disabled={!email}>Sign in</button>',
              _meta: { rustcode: { oldStart: 8, newStart: 8 } },
            },
          ],
          rawInput: { path: "src/ui/LoginForm.tsx", summary: "Disable sign-in until the email is typed" },
        },
        options: [
          { optionId: "allow", name: "Allow once", kind: "allow_once" },
          { optionId: "always", name: "Always allow edits", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
    }
  }

  private sleep(ms = this.delay): Promise<void> {
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  private send(message: JsonObject) {
    this.emit(JSON.stringify({ jsonrpc: "2.0", ...message }));
  }

  private notify(params: JsonObject) {
    this.send({ method: "session/update", params });
  }

  /** Ask the client something and wait for its answer. */
  private ask(method: string, params: JsonObject): Promise<JsonObject> {
    const id = this.nextRpcId++;
    const sessionId = str(params.sessionId);
    if (method === "session/request_permission" && sessionId) this.waitingPermissions.set(id, sessionId);
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  receive(line: string): void {
    let message: JsonObject;
    try {
      message = JSON.parse(line) as JsonObject;
    } catch {
      return;
    }
    const method = str(message.method);
    const id = message.id as number | string | undefined;
    if (!method) {
      if (typeof id === "number") {
        const waiter = this.waiting.get(id);
        this.waiting.delete(id);
        this.waitingPermissions.delete(id);
        waiter?.(obj(message.result) ?? {});
      }
      return;
    }
    const params = obj(message.params) ?? {};
    void this.handle(method, params).then(
      (result) => {
        if (id !== undefined) this.send({ id, result });
      },
      (error: Error & { code?: number; data?: Json }) => {
        // `data` travels as the engine sends it: the refusals an orchestration
        // tool maps (`{ reason, message }`, `error.data.reason`) are read there.
        if (id !== undefined)
          this.send({
            id,
            error: {
              code: error.code ?? -32603,
              message: error.message,
              ...(error.data === undefined ? {} : { data: error.data }),
            },
          });
      },
    );
  }

  private thread(id: unknown): MockThread {
    const thread = this.threads.find((t) => t.id === id);
    if (!thread) throw Object.assign(new Error("Unknown session"), { code: -32602 });
    return thread;
  }

  /** The shell's thread actions, on the mock's own threads. */
  renameThread(id: string, title: string, user = false): string {
    const thread = this.thread(id);
    thread.title = title.split(/\s+/).join(" ").trim();
    if (user) this.userTitled.add(id);
    return thread.title;
  }

  /** The threads the user named themselves (`thread_user_titled`). */
  userTitled = new Set<string>();

  trashThread(id: string) {
    this.thread(id);
    this.threads = this.threads.filter((t) => t.id !== id);
  }

  private snapshot(): Json {
    return this.harnesses as unknown as Json;
  }

  private plugin = { installed: false, enabled: false, supported: true, version: "0.2.0" };
  private async handle(method: string, params: JsonObject): Promise<Json> {
    if (isLoopMethod(method)) return this.loops.answer(method, obj(params) ?? {});
    if (method.startsWith("_rustcode/browser/")) return mockBrowserCall(method, obj(params) ?? {});
    if (method.startsWith("_rustcode/memory/")) return this.memory.answer(method, obj(params) ?? {});
    if (method === "_rustcode/connections" || method.startsWith("_rustcode/connections/"))
      return this.connections.answer(method, obj(params) ?? {});
    if (isMockRemoteMethod(method)) {
      return this.remote.handle(method, params, {
        delay: this.delay,
        threads: () => this.threads,
        thread: (id) => this.thread(id),
        sleep: (ms) => this.sleep(ms),
      });
    }
    if (isMockPullMethod(method)) return this.pulls.handle(method, params, this.threads);
    if (isMockDataMethod(method)) {
      return handleMockData(method, params, {
        options: this.options,
        threads: () => this.threads,
      });
    }
    if (isMockWorktreeMethod(method)) {
      return this.worktrees.handle(method, params, {
        threads: () => this.threads,
        thread: (id) => this.thread(id),
      });
    }
    if (isMockTransferMethod(method)) {
      return handleMockTransfer(method, params, {
        getThread: (id) => this.thread(id),
        threads: () => this.threads,
        setThreads: (next) => {
          this.threads = next;
        },
        isRunning: (id) => this.running.has(id),
        harnesses: this.harnesses,
        nextId: () => `mock-imported-${++this.counter}`,
        notify: (msg) => this.notify(msg),
      });
    }
    switch (method) {
      case "initialize": {
        const rc = obj(obj(obj(params.clientCapabilities)?._meta)?.rustcode);
        this.orchestration = typeof rc?.orchestration === "number" ? rc.orchestration : 0;
        return {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: true, audio: false, embeddedContext: false },
            sessionCapabilities: { list: {}, close: {} },
            _meta: {
              rustcode: {
                steer: 1,
                fork: 1,
                agents: 2,
                rewind: 1,
                pullRequests: 3,
                sessionMove: 1,
                sessionRepair: 1,
                sessionTransfer: 1,
                checkpoints: 2,
                lineage: 1,
              },
            },
          },
          authMethods: [],
        };
      }
      // The catalog, for a thread that has no session yet to send it on.
      case "_rustcode/commands":
        return { sessionUpdate: "available_commands_update", availableCommands: COMMANDS };
      case "session/list": {
        if (this.options.needsYou && !this.needsYouSeeded) {
          this.needsYouSeeded = true;
          setTimeout(() => this.seedNeedsYou(), 500);
        }
        return {
          sessions: this.threads
            .filter((t) => t.history.length > 0)
            .map((t) => ({
              sessionId: t.id,
              cwd: t.cwd,
              title: t.title ?? null,
              updatedAt: new Date(t.updatedAt).toISOString(),
              _meta: {
                model: t.model,
                rustcode: {
                  harness: { id: t.harness },
                  execution: [...this.waitingPermissions.values()].includes(t.id)
                    ? "needs_input"
                    : this.running.has(t.id)
                      ? "running"
                      : "idle",
                  ...(t.account ? { account: t.account } : {}),
                  ...(t.status ? { status: t.status } : {}),
                  ...(t.pinned ? { pinned: true } : {}),
                  shownOn: t.shownOn ?? {},
                  ...(t.parent ? { parent: mockParent(t.parent) } : {}),
                  ...(t.worktree ? { worktree: t.worktree as unknown as Json } : {}),
                  // The project's git remote, when its machine reports one: what finds the same
                  // project on another computer (state/projects.ts).
                  ...(mockRemote(t.cwd) ? { remote: mockRemote(t.cwd) } : {}),
                },
              },
            })),
        };
      }
      case "session/new": {
        const meta = obj(obj(params._meta)?.rustcode);
        const harness = str(meta?.harness) ?? this.harnesses.default.harness;
        const h = this.harnesses.harnesses.find((x) => x.id === harness);
        if (!h) throw Object.assign(new Error(`Unknown harness ${harness}`), { code: -32602 });
        const account = str(meta?.account);
        if (account && !(h.accounts ?? []).some((a) => a.id === account))
          throw Object.assign(new Error(`unknown ${harness} account '${account}'`), { code: -32602 });
        const wanted = obj(meta?.worktree);
        let worktree: MockWorktree | undefined;
        if (wanted) {
          const repo = str(wanted.repo) ?? str(params.cwd) ?? "/";
          worktree = this.worktrees.make(this.threads, repo, str(wanted.branch), str(wanted.title));
          worktree.workflow = str(wanted.workflow);
        }
        // The thread an agent starts this one from: like the engine, keep it so
        // pruning the link book cannot make the child a top-level thread.
        const parent = str(meta?.parent);
        const parentTitle = this.threads.find((t) => t.id === parent)?.title;
        const relationship = str(meta?.relationship) ?? "delegate";
        const thread: MockThread = {
          id: `mock-${Date.now().toString(36)}-${++this.counter}`,
          cwd: worktree?.path ?? str(params.cwd) ?? "/",
          worktree,
          checkpoints: [],
          updatedAt: Date.now(),
          harness,
          ...(account ? { account } : {}),
          ...(parent ? { parent: { id: parent, title: parentTitle, relationship } } : {}),
          model:
            str(meta?.model) ??
            h.last?.model ??
            (harness === this.harnesses.default.harness ? this.harnesses.default.model : null) ??
            (harness === "rustcode" ? "chatgpt/gpt-6-luna" : (HARNESS_MODELS[harness]?.[0]?.id ?? "default")),
          // Like the real engine, the built-in harness takes its effort from config, not from `session/new`.
          effort:
            (harness === "rustcode" ? undefined : str(meta?.effort)) ??
            h.last?.effort ??
            this.harnesses.default.effort ??
            "medium",
          history: [],
        };
        this.threads.unshift(thread);
        queueMicrotask(() =>
          this.notify(
            update(thread.id, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS }),
          ),
        );
        return {
          sessionId: thread.id,
          configOptions: configOptions(thread, this.harnesses),
          _meta: {
            rustcode: {
              harness: { id: harness, capabilities: h.capabilities as unknown as Json },
              ...(account ? { account: { id: account } } : {}),
              ...(worktree ? { worktree: worktree as unknown as Json } : {}),
            },
          },
        };
      }
      case "session/load": {
        const thread = this.thread(params.sessionId);
        for (const line of thread.history) this.notify(line);
        this.notify(
          update(thread.id, { sessionUpdate: "available_commands_update", availableCommands: COMMANDS }),
        );
        this.notify(
          update(thread.id, {
            sessionUpdate: "usage_update",
            used: 18_400,
            size: 272_000,
            cost: { amount: 0.0123, currency: "USD" },
            _meta: {
              rustcode: {
                estimated: true,
                inputTokens: 90_000,
                outputTokens: 3_200,
                cachedTokens: 61_000,
                context: mockContext(18_400),
              },
            },
          }),
        );
        const h = this.harnesses.harnesses.find((x) => x.id === thread.harness);
        // Like the engine before a harness ever listed its models: a restored external thread knows
        // only its own model, until `_rustcode/harnesses/models` ran.
        const unlisted = !!h && !h.builtin && !h.models.length;
        return {
          configOptions: unlisted
            ? [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: thread.model,
                  options: [{ value: thread.model, name: thread.model }],
                },
              ]
            : configOptions(thread, this.harnesses),
          _meta: {
            rustcode: {
              harness: { id: thread.harness, capabilities: (h?.capabilities ?? {}) as Json },
              ...(thread.account ? { account: { id: thread.account } } : {}),
            },
          },
        };
      }
      case "session/close":
        return {};
      case "_rustcode/attachments/read": {
        // A kept image reads back as a picture; any other path is gone, as on an engine whose
        // attachment was cleaned away.
        const path = str(params.path) ?? "";
        if (!path.includes("/attachments/")) throw new Error("that image is not kept on this computer");
        const svg =
          '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="320"><rect width="480" height="320" fill="#5b8def"/><circle cx="360" cy="90" r="40" fill="#ffd166"/><path d="M0 320 L160 150 L300 320 Z" fill="#2a4d8f"/></svg>';
        return { mimeType: "image/svg+xml", size: svg.length, offset: 0, data: btoa(svg), done: true };
      }
      case "_rustcode/session/fork": {
        const thread = this.thread(params.sessionId);
        const upTo = typeof params.upToUserTurn === "number" ? params.upToUserTurn : undefined;
        let history = [...thread.history];
        if (upTo !== undefined) {
          let userCount = 0;
          let cutAt = history.length;
          for (let i = 0; i < history.length; i += 1) {
            if (history[i]?.role === "user") {
              if (userCount === upTo + 1) {
                cutAt = i;
                break;
              }
              userCount += 1;
            }
          }
          history = history.slice(0, cutAt);
        }
        const id = `mock-${Date.now().toString(36)}-${++this.counter}`;
        const title = `${thread.title ?? "Forked chat"} (fork)`;
        this.threads.unshift({
          ...thread,
          id,
          title,
          updatedAt: Date.now(),
          parent: { id: thread.id, title: thread.title, relationship: "fork" },
          history,
          checkpoints: [],
        });
        return { sessionId: id, title, strategy: "portable_context" };
      }
      case "_rustcode/session/move": {
        const thread = this.thread(params.sessionId);
        const cwd = str(params.cwd);
        if (!cwd?.startsWith("/")) throw new Error("cwd must be absolute");
        thread.cwd = cwd;
        return { cwd };
      }
      case "_rustcode/session/repair": {
        const thread = this.thread(params.sessionId);
        return { cwd: thread.cwd, fixed: [], problems: [] };
      }
      case "session/set_config_option": {
        const thread = this.thread(params.sessionId);
        const value = str(params.value);
        const before = { model: thread.model, effort: thread.effort };
        if (params.configId === "model" && value) thread.model = value;
        if (params.configId === "effort" && value) thread.effort = value;
        // Like the engine: a change after the first message marks the place.
        if (thread.history.length && (before.model !== thread.model || before.effort !== thread.effort)) {
          const last = thread.history.at(-1) as
            | {
                update?: {
                  _meta?: { rustcode?: { kind?: string; model_from?: string; effort_from?: string } };
                };
              }
            | undefined;
          const pending = last?.update?._meta?.rustcode;
          const from =
            pending?.kind === "switch" ? { model: pending.model_from, effort: pending.effort_from } : before;
          if (pending?.kind === "switch") thread.history.pop();
          const divider = update(thread.id, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Changed the model or effort" },
            _meta: {
              rustcode: {
                kind: "switch",
                model_from: from.model ?? null,
                model_to: thread.model,
                effort_from: from.effort ?? null,
                effort_to: thread.effort,
              },
            },
          });
          if (from.model !== thread.model || from.effort !== thread.effort) thread.history.push(divider);
          queueMicrotask(() => this.notify(divider));
        }
        // Like the engine: a thread's pick is also its harness's next new-thread choice.
        const picked = this.harnesses.harnesses.find((x) => x.id === thread.harness);
        if (picked && (params.configId === "model" || params.configId === "effort")) {
          picked.last = { model: thread.model, effort: thread.effort };
        }
        return { configOptions: configOptions(thread, this.harnesses) };
      }
      case "session/cancel":
      case "_rustcode/session/stop": {
        const run = this.running.get(str(params.sessionId) ?? "");
        if (run) run.cancelled = true;
        return method === "session/cancel" ? null : { route: "builtin", active: !!run };
      }
      case "session/prompt":
        return runMockPrompt(params, {
          delay: this.delay,
          orchestration: this.orchestration,
          running: this.running,
          agents: this.agents,
          threads: () => this.threads,
          thread: (id) => this.thread(id),
          nextCounter: () => ++this.counter,
          sleep: (ms) => this.sleep(ms),
          notify: (msg) => this.notify(msg),
          ask: (reqMethod, reqParams) => this.ask(reqMethod, reqParams),
        });
      case "_rustcode/session/access":
        return {};
      case "_rustcode/steer": {
        const run = this.running.get(str(params.sessionId) ?? "");
        if (!run) return { accepted: false };
        run.steers.push(str(params.text) ?? "");
        return { accepted: true };
      }
      case "_rustcode/mcp/app": {
        // The mock has no MCP servers: no tool declares an app, and none can be called.
        if (params.action === "read") return { app: null };
        throw Object.assign(new Error("the MCP server that ran this call is not connected"), {
          code: -32602,
        });
      }
      case "_rustcode/agents": {
        const sid = str(params.sessionId) ?? "";
        const list = this.agents.get(sid) ?? [];
        const action = str(params.action);
        if (action === "list") return { agents: list };
        const agent = list.find((a) => a.id === params.id);
        if (!agent) throw Object.assign(new Error(`unknown subagent: ${params.id}`), { code: -32602 });
        if (action === "history") {
          return {
            agent,
            updates: [
              { sessionUpdate: "user_message_chunk", content: text(String(agent.task)) },
              {
                sessionUpdate: "tool_call",
                toolCallId: `a${agent.id}-1`,
                title: "rg",
                kind: "search",
                status: "completed",
                rawInput: { pattern: "Composer", summary: "Find the composer" },
              },
              ...(agent.status === "completed"
                ? [{ sessionUpdate: "agent_message_chunk", content: text(String(agent.completion)) }]
                : []),
            ],
          };
        }
        if (action === "cancel") {
          agent.status = "cancelled";
          agent.finishedAtMs = Date.now();
          return { settled: true };
        }
        if (action === "send") return { queued: false };
        throw Object.assign(new Error("bad action"), { code: -32602 });
      }
      case "_rustcode/workflows/list":
        return { runs: [] };
      case "_rustcode/workflows/resume":
        return {
          run: { run_id: str(obj(params)?.runId) ?? "", status: "running", driven: true },
        };
      case "_rustcode/workflows/retry":
        return {
          run: { run_id: str(obj(params)?.runId) ?? "", status: "running", driven: true },
        };
      case "_rustcode/workflows/stop":
        // The mock has no runs of its own: a staged run (state/workflows.ts) is simply stopped.
        return {
          run: { run_id: str(obj(params)?.runId) ?? "", status: "cancelled", finished_at: Date.now() },
        };
      case "_rustcode/workflows/wake":
        return { claimed: false };
      case "_rustcode/folders/sync":
        return this.foldersSync.sync(obj(params) ?? {});
      case "_rustcode/environment/sync":
        return this.machineSync(obj(params) ?? {});
      case "_rustcode/issues":
        return mockIssuesList(obj(params) ?? {});
      case "_rustcode/ports/list":
      case "_rustcode/ports/kill":
        return mockPortsCall(method, obj(params) ?? {});
      case "_rustcode/machine/stats":
        return mockMachineStats();
      case "_rustcode/machine/memory":
        return mockMachineMemory([...this.threads].map((thread) => thread.id));
      case "_rustcode/project/read": {
        // The engine's `_rustcode/project/read`: a folder's git facts.
        const path = str(obj(params)?.path) || "/Users/me/code/rustcode";
        return {
          path,
          name: path.split("/").filter(Boolean).pop() ?? path,
          is_git: true,
          remote: "https://github.com/LHagfoss/rustcode.git",
          // The website checkout sits on a feature branch, so a row shows it in place of a path.
          branch: path.endsWith("/website") ? "redesign/pricing-page" : "main",
          default_branch: "main",
        };
      }
      case "_rustcode/project/create":
        return mockCreate(obj(params) ?? {});
      case "_rustcode/project/browse":
        return mockBrowse(obj(params) ?? {});
      case "_rustcode/project/clone": {
        const ask = obj(params) ?? {};
        const parent = str(ask.parent) || "/Users/me/code";
        const name =
          str(ask.name) ||
          String(str(ask.url) ?? "cloned")
            .replace(/\/+$/, "")
            .split(/[/:]/)
            .pop()!
            .replace(/\.git$/, "");
        return {
          path: `${parent}/${name}`,
          name,
          is_git: true,
          remote: str(ask.url) ?? null,
          branch: "main",
          default_branch: "main",
          created: true,
        };
      }
      case "_rustcode/scheduled/list":
        return {
          daemon_running: true,
          tasks: [
            {
              id: "task-morning",
              name: "Morning build check",
              paused: false,
              schedule: { kind: "cron", expression: "0 9 * * 1-5", timezone: "Europe/Oslo" },
              workspace: "/Users/me/code/rustcode",
              next_due_at: new Date(new Date().setHours(9, 0, 0, 0) + 86_400_000).toISOString(),
            },
          ],
        };
      case "_rustcode/scheduled/create": {
        const ask = obj(params) ?? {};
        const prompt = str(ask.prompt) ?? "Scheduled work";
        return {
          daemon_running: true,
          task: {
            id: `task-${this.counter}`,
            name: str(ask.name) || prompt.split("\n")[0]!.slice(0, 60),
            paused: false,
            schedule: ask.schedule ?? { kind: "cron", expression: "0 9 * * *" },
            workspace: str(ask.workspace) ?? "",
            next_due_at: new Date(Date.now() + 86_400_000).toISOString(),
          },
        };
      }
      case "_rustcode/scheduled/delete":
        return this.loops.forget(str(obj(params)?.id) ?? "");
      case "_rustcode/scheduled/run":
        return this.loops.run(str(obj(params)?.id) ?? "");
      case "_rustcode/textGeneration/configure": {
        const action = str(params.action);
        const generators = arr(this.textGenerators.generators);
        if (action === "set" && obj(params.generator)) generators.push(params.generator ?? null);
        if (action === "select") this.textGenerators.selected = params.id ?? null;
        this.textGenerators.generators =
          action === "remove" ? generators.filter((g) => obj(g)?.id !== params.id) : generators;
        if (action === "remove" && this.textGenerators.selected === params.id)
          this.textGenerators.selected = null;
        return this.textGenerators;
      }
      case "_rustcode/voice/transcribe":
        // Canned text, so the dictation flow works without an engine or a key.
        if (!str(params.generatorId)) throw new Error("No transcription provider");
        if (params.cleanup === true)
          return this.textGenerators.selected
            ? { text: "Summarize what changed in this branch since main.", cleanup: "applied" }
            : { text: "um summarize what changed in this branch since main", cleanup: "unavailable" };
        return { text: "Summarize what changed in this branch since main." };
      case "_rustcode/textGeneration/generate":
        if (!this.textGenerators.selected) return { text: null };
        if (params.kind === "review_guide") return { text: MOCK_REVIEW_GUIDE };
        return {
          text: "feat(desktop): improve workspace navigation\n\nMake the workspace easier to navigate.",
        };
      case "_rustcode/git/state":
        return mockGit(this.threads, str(params.path) ?? "") as unknown as Json;
      case "_rustcode/git/run":
        return mockGitRun(this.threads, params);
      case "_rustcode/rewind": {
        const thread = this.thread(params.sessionId);
        const wanted = Number(params.userIndex);
        let n = -1;
        const at = thread.history.findIndex(
          (u) => str(obj(u.update)?.sessionUpdate) === "user_message_chunk" && ++n === wanted,
        );
        if (at < 0) throw Object.assign(new Error("No such message"), { code: -32602 });
        thread.history.splice(at);
        return {};
      }
      case "_rustcode/outside/list":
      case "_rustcode/outside/create":
      case "_rustcode/outside/update":
      case "_rustcode/outside/revoke":
      case "_rustcode/outside/answer":
      case "_rustcode/outside/signin":
      case "_rustcode/outside/code":
      case "_rustcode/outside/passkey/add":
      case "_rustcode/outside/passkey/remove":
      case "_rustcode/outside/web/sign-out":
      case "_mock/outside/signin":
      case "_mock/outside/ask":
        return this.outside.handle(method, params);
      case "_rustcode/warm":
        return {};
      case "_rustcode/session/title": {
        const title = str(params.title)?.trim();
        if (!title) throw Object.assign(new Error("A title can't be empty."), { code: -32602 });
        const thread = this.thread(params.session_id);
        if (params.user !== true && this.userTitled.has(thread.id))
          return { title: thread.title ?? title, kept: true };
        return { title: this.renameThread(thread.id, title, params.user === true), kept: false };
      }
      case "_rustcode/session/status": {
        const status = str(params.status);
        if (!status || !["review", "done", "idle"].includes(status)) {
          throw Object.assign(new Error("status must be review, done or idle"), { code: -32602 });
        }
        const thread = this.thread(params.session_id);
        thread.status = status;
        return {};
      }
      case "_rustcode/config/telemetry":
        // The same shape `_rustcode/config/telemetry` answers with (engine/src/acp/telemetry.rs).
        return { ...this.payloadCapture };
      case "_rustcode/config/telemetry/set": {
        const asked = obj(params);
        if (typeof asked?.providerPayloads !== "boolean" || typeof asked?.harnessRpcPayloads !== "boolean") {
          throw Object.assign(new Error("both switches are required"), { code: -32602 });
        }
        this.payloadCapture = {
          providerPayloads: asked.providerPayloads,
          harnessRpcPayloads: asked.harnessRpcPayloads,
        };
        return { ...this.payloadCapture };
      }
      case "_rustcode/mirror": {
        // Only the switch and the opt-outs: the mock mirrors nothing, so the page reads "Nothing
        // copied yet." (engine/src/acp/mirror.rs).
        const status = () => ({ ...this.mirror, hosts: {} });
        switch (params.action) {
          case "setSettings":
            if (typeof params.enabled === "boolean") this.mirror.enabled = params.enabled;
            if (Array.isArray(params.excludedProjects)) {
              this.mirror.excludedProjects = params.excludedProjects.filter(
                (path): path is string => typeof path === "string",
              );
            }
            return status();
          case "status":
            return status();
          case "list":
            return { enabled: this.mirror.enabled, hosts: {} };
          case "transcript":
            return { found: false };
          default:
            if (!this.mirror.enabled) {
              throw Object.assign(new Error("thread mirroring is off"), { code: -32602 });
            }
            return { stored: 0, unchanged: 0, stale: 0, skipped: 0, excluded: 0 };
        }
      }
      case "_rustcode/presence":
        return this.presenceStatus();
      case "_rustcode/presence/set":
        this.presence = params.enabled === true;
        return this.presenceStatus();
      case "_rustcode/settings/get": {
        this.serverSettings["computer-use"] ??= {
          enabled: false,
          allowed_domains: [],
          localhost: true,
          browser_available: false,
        };
        this.serverSettings["desktop-control"] ??= { ...MOCK_DESKTOP_CONTROL };
        const keys = arr(params.keys).flatMap((key) => (typeof key === "string" ? [key] : []));
        return mockSettingsAnswer(this.serverSettings, this.projectSettings, keys, str(params.project));
      }
      case "_rustcode/settings/set": {
        this.serverSettings = mockDesktopSettingsSet(this.serverSettings, this.projectSettings, params);
        return mockSettingsAnswer(this.serverSettings, this.projectSettings, [], str(params.project));
      }
      case "_rustcode/harnesses":
        return this.snapshot();
      case "_rustcode/harnesses/customModels": {
        const id = str(params.harness) ?? "";
        const entries = this.customModels.get(id) ?? [];
        if (params.action === "list") return { entries };
        if (params.action === "discover") return { models: ["qwen3:8b", "gemma3:12b", "deepseek-r1:14b"] };
        const previous = obj(params.previous)?.model;
        const next = entries.filter((e) => e.model !== previous);
        const entry = obj(params.entry);
        if (entry) {
          if (next.some((e) => e.model === entry.model)) throw new Error("This model ID already exists.");
          next.push(entry);
        }
        this.customModels.set(id, next);
        const h = this.harnesses.harnesses.find((x) => x.id === id);
        if (h)
          h.models = [
            ...h.models.filter((m) => m.id !== `custom/${previous}`),
            ...(entry ? [{ id: `custom/${entry.model}`, name: `custom/${entry.model}`, efforts: [] }] : []),
          ];
        return {};
      }
      case "_rustcode/harnesses/models": {
        const id = str(params.harness) ?? "";
        const h = this.harnesses.harnesses.find((x) => x.id === id);
        if (!h) throw Object.assign(new Error(`Unknown harness ${id}`), { code: -32602 });
        await this.sleep(this.delay * 6);
        if (!h.installed) throw new Error(`${h.name} is not installed (${h.command[0]} not on PATH).`);
        if (h.auth === "needs_login") throw new Error(`${h.name} needs you to sign in first.`);
        // A hand-added command named "broken" starts but never answers ACP.
        if (!h.known && h.command[0] === "broken")
          throw new Error(`${h.name} did not answer the ACP handshake (initialize timed out after 30 s).`);
        if (!h.builtin)
          h.models = [
            ...(HARNESS_MODELS[id] ?? (h.known ? [] : MOCK_CUSTOM_MODELS)),
            ...h.models.filter((m) => m.id.startsWith("custom/")),
          ];
        if (h.auth === "unknown") h.auth = "ok";
        return { models: h.models as unknown as Json };
      }
      case "_rustcode/harnesses/set": {
        const id = str(params.id) ?? "";
        let h = this.harnesses.harnesses.find((x) => x.id === id);
        if (!h) {
          h = {
            id,
            name: str(params.name) ?? id,
            kind: "acp",
            builtin: false,
            known: false,
            enabled: true,
            command: arr(params.command).map(String),
            // A command named "missing" is not on PATH.
            installed: arr(params.command).map(String)[0] !== "missing",
            env_names: Object.keys(obj(params.env) ?? {}),
            auth: "unknown",
            capabilities: ACP_CAPS,
            accounts: [],
            models: [],
            error: null,
          };
          this.harnesses.harnesses.push(h);
        }
        // As the engine: RustCode turns off only once another harness is the default.
        if (h.builtin && params.enabled === false && this.harnesses.default.harness === h.id)
          throw new Error("choose another default harness before turning RustCode off");
        if (typeof params.enabled === "boolean") h.enabled = params.enabled;
        if (Array.isArray(params.command)) {
          h.command = params.command.map(String);
          h.installed = h.command[0] !== "missing";
        }
        if (obj(params.env))
          h.env_names = [
            ...new Set([...Object.keys(obj(params.env)!), ...arr(params.retain_env).map(String)]),
          ];
        return this.snapshot();
      }
      case "_rustcode/harnesses/remove": {
        this.harnesses.harnesses = this.harnesses.harnesses.filter((h) => h.id !== params.id || h.known);
        return this.snapshot();
      }
      case "_rustcode/harnesses/default":
        this.harnesses.default = {
          harness: str(params.harness) ?? "rustcode",
          model: str(params.model) ?? null,
          effort: str(params.effort) ?? null,
        };
        return this.snapshot();
      case "_rustcode/harnesses/accounts/add": {
        const harness = str(params.harness) ?? "";
        const h = this.harnesses.harnesses.find((x) => x.id === harness);
        if (!h) throw Object.assign(new Error(`Unknown harness ${harness}`), { code: -32602 });
        const id = str(params.id) ?? "";
        if (!id || !/^[a-z0-9_.-]+$/.test(id))
          throw Object.assign(new Error(`invalid account id '${id}'`), { code: -32602 });
        if ((h.accounts ?? []).some((a) => a.id === id))
          throw Object.assign(new Error(`there is already a ${harness} account '${id}'`), {
            code: -32602,
          });
        const prefix = h.account_env === "CODEX_HOME" ? "~/.codex-" : "~/.claude-";
        const config_dir = str(params.config_dir) ?? `${prefix}${id}`;
        h.accounts = [
          ...(h.accounts ?? []),
          {
            id,
            name: str(params.name) ?? id,
            config_dir,
            auth: "unknown",
          },
        ];
        // A login found on this Mac is no longer offered as a discovery.
        h.discovered_accounts = (h.discovered_accounts ?? []).filter(
          (found) => found.config_dir !== config_dir,
        );
        return this.snapshot();
      }
      case "_rustcode/harnesses/accounts/remove": {
        const harness = str(params.harness) ?? "";
        const h = this.harnesses.harnesses.find((x) => x.id === harness);
        if (!h) throw Object.assign(new Error(`Unknown harness ${harness}`), { code: -32602 });
        const id = str(params.id) ?? "";
        if ((h.accounts ?? []).some((a) => a.id === id && this.threads.some((t) => t.account === id)))
          throw Object.assign(new Error(`a thread is running on the account '${id}'`), {
            code: -32602,
          });
        h.accounts = (h.accounts ?? []).filter((a) => a.id !== id);
        return this.snapshot();
      }
      case "_rustcode/harnesses/accounts/check":
        return this.snapshot();
      case "_rustcode/harnesses/remember": {
        const id = str(params.harness) ?? "";
        const h = this.harnesses.harnesses.find((x) => x.id === id);
        if (!h) throw Object.assign(new Error(`unknown harness '${id}'`), { code: -32602 });
        const model = str(params.model) ?? null;
        const effort = str(params.effort) ?? null;
        h.last = model || effort ? { model, effort } : null;
        return { harness: id, last: (h.last ?? null) as unknown as Json };
      }
      case "_rustcode/onboarding/complete":
        this.harnesses.onboarded = true;
        return this.snapshot();
      case "_rustcode/config/files/list":
      case "_rustcode/config/files/get":
      case "_rustcode/config/files/put":
      case "_rustcode/config/files/prune":
        return this.configFiles.answer(method, params);
      case "_rustcode/capabilities/plugin": {
        if (params.action === "enable" || params.action === "repair")
          this.plugin.installed = this.plugin.enabled = true;
        if (params.action === "disable") this.plugin.enabled = false;
        if (params.action === "remove") this.plugin.installed = this.plugin.enabled = false;
        return { plugins: [{ ...this.plugin }] };
      }
      case "_rustcode/capabilities":
        return {
          configPath: "~/.config/rustcode/config.toml",
          skills: MOCK_SKILLS.map(withoutSkillContent),
          mcpServers: this.mcpServers(),
        };
      case "_rustcode/skills/get": {
        const name = str(params.name);
        const path = str(params.path);
        const skill = MOCK_SKILLS.find((entry) => str(entry.name) === name && str(entry.path) === path);
        if (!skill || typeof skill.content !== "string")
          throw Object.assign(new Error(`Could not read ${name ?? "that"}'s SKILL.md`), {
            code: -32602,
          });
        return { content: skill.content };
      }
      case "_rustcode/permissions": {
        // The same shape `_rustcode/permissions` answers with (engine/src/acp/permissions.rs).
        const now = Math.floor(Date.now() / 1000);
        return {
          grants: this.grants.filter((grant) => num(grant.expiresAt)! > now),
        };
      }
      case "_rustcode/permissions/revoke": {
        const id = str(params.id);
        this.grants = this.grants.filter((grant) => str(grant.id) !== id);
        return { grants: this.grants };
      }
      case "_rustcode/themes":
        return this.themesSnapshot();
      case "_rustcode/themes/set": {
        const name = str(params.name);
        if (!name || !this.themes.some((t) => t.name === name))
          throw Object.assign(new Error(`no theme named '${name}'`), { code: -32602 });
        this.activeTheme = name;
        const snapshot = this.themesSnapshot();
        queueMicrotask(() => this.send({ method: "_rustcode/themes/changed", params: snapshot }));
        return snapshot;
      }
      case "_rustcode/themes/edit": {
        const edit = obj(params.edit);
        const from = this.themes.find((t) => t.name === str(edit?.from));
        if (!from) throw new Error("Unknown theme");
        const name = str(edit?.name);
        const tokens = { ...obj(from.tokens), ...obj(edit?.palette), ...obj(edit?.tokens) };
        if (!name) return { ...from, tokens };
        if (this.themes.some((t) => t.name === name)) throw new Error("Theme already exists");
        const theme = {
          ...from,
          name,
          tokens,
          source: "user",
          path: `~/.config/rustcode/themes/${name}.toml`,
        };
        this.themes.push(theme);
        return theme;
      }
      case "_rustcode/themes/new": {
        const name = str(params.name) ?? "";
        const from = this.themes.find((t) => t.name === (str(params.from) ?? "rustcode")) ?? this.themes[0]!;
        if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || this.themes.some((t) => t.name === name))
          throw Object.assign(new Error(`cannot create '${name}'`), { code: -32602 });
        const path = `~/.config/rustcode/themes/${name}.toml`;
        this.themes.push({ ...from, name, description: name, source: "user", path });
        return { path };
      }
      case "_rustcode/session/pin": {
        const thread = this.thread(params.session_id);
        if (typeof params.pinned !== "boolean")
          throw Object.assign(new Error("pinned must be a boolean"), { code: -32602 });
        thread.pinned = params.pinned;
        return {};
      }
      case "_rustcode/session/todos":
        this.thread(params.session_id);
        return { todos: params.todos ?? [], writable: true };
      case "_rustcode/session/show": {
        const thread = this.thread(params.session_id);
        thread.shownOn = { ...thread.shownOn, [String(params.machine)]: params.shown === true };
        return { shownOn: thread.shownOn };
      }
      case "_rustcode/capabilities/set":
        return this.handle("_rustcode/capabilities", {});
      case "_rustcode/capabilities/mcp/logout":
      case "_rustcode/capabilities/mcp/add":
      case "_rustcode/capabilities/mcp/remove":
        this.mcpAdded.apply(method, params);
        this.mcpKeys.delete(str(params.name) ?? "");
        return this.handle("_rustcode/capabilities", {});
      case "_rustcode/capabilities/mcp/update":
        this.updateMcpKeys(params);
        return this.handle("_rustcode/capabilities", {});
      case "_rustcode/capabilities/mcp/restart": {
        const name = str(params.name) ?? "";
        if (!this.mcpAdded.signIn(name) && name !== "github" && name !== "sqlite" && name !== "fagbrev")
          throw Object.assign(new Error(`MCP server '${name}' is no longer configured`), {
            code: -32602,
          });
        await this.sleep(400);
        this.mcpRestarted.add(name);
        return this.handle("_rustcode/capabilities", {});
      }
      default:
        throw Object.assign(new Error("Method not found"), { code: -32601 });
    }
  }
}

export { type MockOptions, mockSettingsAnswer, mockSettingsSet } from "./mockFixtures";
export { MockMachine } from "./mockMachine";
export { MockTransport } from "./mockTransport";
