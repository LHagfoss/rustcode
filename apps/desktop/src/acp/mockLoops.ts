// The mock engine's Loops (issues 3892, 3937), as `_rustcode/loops/*` answers them: one healthy
// with a thread left open for review, one whose last run was skipped while the app was closed, one
// the daemon paused after three failed runs, one in script mode whose last run printed nothing; one
// more runs only from its webhook.

import { arr, type JsonObject, str } from "./jsonrpc";

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const ahead = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();

const cron = (expression: string): JsonObject => ({
  kind: "cron",
  expression,
  timezone: "Europe/Oslo",
  misfire_policy: "run_once",
});

const done = (id: string, hours: number, threadId?: string, durationSec = 42): JsonObject => {
  const started = Date.now() - hours * HOUR;
  return {
    id,
    state: "succeeded",
    scheduledAt: new Date(started).toISOString(),
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(started + durationSec * 1000).toISOString(),
    ...(threadId ? { threadId } : {}),
  };
};

const failed = (id: string, hours: number, error: string, durationSec = 14): JsonObject => {
  const started = Date.now() - hours * HOUR;
  return {
    id,
    state: "failed",
    scheduledAt: new Date(started).toISOString(),
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(started + durationSec * 1000).toISOString(),
    error,
    errorClass: "permanent",
  };
};

const HARNESS_OFF = "Claude Code cannot run a thread: it is turned off in Settings › Harnesses";

function seed(): JsonObject[] {
  return [
    {
      id: "loop-ci",
      name: "CI watch",
      paused: false,
      priority: 1,
      schedule: cron("0 */4 * * *"),
      workspace: "/Users/me/code/rustcode",
      suggestImprovements: true,
      pinnedMemory: "Use Bun for desktop checks. Treat the Windows portability job as advisory.",
      runbookHistory: ["Check CI on main."],
      prompt: "Check CI on main. Tell me only if something broke, with the failing job and its first error.",
      harness: "codex",
      model: null,
      effort: "medium",
      readOnly: true,
      nextDueAt: ahead(1.5),
      runs: [
        {
          ...done("run-ci-3", 2.5, "mock-loop-ci-3"),
          outcome: "attention",
          verdict: "CI on main failed in desktop-tests (missing snapshot)",
          suggestion: "Group repeated failures by test name and report only new failures.",
          note: "Checked runs since PR 4730; desktop-tests fails on a missing snapshot",
          tokens: 42_300,
          costUsd: 0.18,
        },
        {
          ...done("run-ci-2", 6.5),
          outcome: "clear",
          verdict: "All checks green on main",
          note: "Checked runs since PR 4722, all green",
          tokens: 18_500,
          costUsd: 0.07,
        },
        {
          ...done("run-ci-1", 10.5),
          outcome: "clear",
          tokens: 16_200,
          costUsd: 0.06,
        },
      ],
    },
    {
      id: "loop-red-main",
      name: "Red main alert",
      paused: false,
      priority: 1,
      schedule: cron("*/30 * * * *"),
      workspace: "/Users/me/code/rustcode",
      prompt: "Main is red. Find the failing job and its first error, and say who should look.",
      script: "gh run list --branch main --status failure --limit 3",
      harness: null,
      model: null,
      effort: null,
      readOnly: true,
      nextDueAt: ahead(0.3),
      runs: [{ ...done("run-red-2", 0.2), quiet: true, silent: true }, done("run-red-1", 0.7)],
    },
    {
      id: "loop-issues",
      name: "New issues digest",
      paused: false,
      priority: 2,
      schedule: cron("0 9 * * 1-5"),
      workspace: "/Users/me/code/rustcode",
      prompt: "Summarize the GitHub issues opened since yesterday morning, grouped by area.",
      harness: null,
      model: null,
      effort: null,
      readOnly: true,
      nextDueAt: ahead(20),
      runs: [
        {
          id: "run-issues-2",
          state: "cancelled",
          scheduledAt: ago(27),
          errorClass: "cancelled",
          skipped: "RustCode was not open, so the run was skipped",
        },
        done("run-issues-1", 51),
      ],
    },
    {
      id: "loop-triage",
      name: "Issue triage",
      paused: false,
      priority: 3,
      schedule: { kind: "manual", misfire_policy: "run_once" },
      workspace: "/Users/me/code/rustcode",
      prompt: "Label the new issue by area, and ask for a reproduction if it has none.",
      harness: null,
      model: null,
      effort: null,
      readOnly: true,
      webhook: true,
      nextDueAt: null,
      runs: [{ ...done("run-triage-1", 5), input: '{"action":"opened"}' }],
    },
    {
      id: "loop-deps",
      name: "Dependency audit",
      paused: true,
      priority: 2,
      autoRetryAt: ahead(1),
      schedule: cron("0 8 * * 1"),
      workspace: "/Users/me/code/site",
      prompt: "Run the dependency audit and list anything with a known advisory.",
      harness: "claude-code",
      model: null,
      effort: null,
      readOnly: true,
      nextDueAt: ahead(100),
      runs: [
        failed("run-deps-3", 3, HARNESS_OFF),
        failed("run-deps-2", 27, HARNESS_OFF),
        failed("run-deps-1", 51, HARNESS_OFF),
      ],
    },
  ];
}

/** What `MockLoops` answers: the Jobs page's methods and its workflow picker's. */
export const isLoopMethod = (method: string) =>
  method.startsWith("_rustcode/loops/") || method === "_rustcode/workflows/saved";

export class MockLoops {
  private loops: JsonObject[];
  private counter = 0;

  constructor(initial: JsonObject[] = seed()) {
    this.loops = initial;
  }

  /** `_rustcode/loops/*`. */
  answer(method: string, params: JsonObject): JsonObject {
    switch (method) {
      case "_rustcode/loops/list":
        return { daemonRunning: true, loops: this.loops };
      case "_rustcode/loops/save": {
        const id = str(params.id);
        const before = this.loops.find((loop) => loop.id === id);
        const saved = this.save(params);
        // A new webhook secret is answered once, as the engine does.
        const made = params.webhook === true && (before?.webhook !== true || params.rotateWebhook === true);
        if (!made) return { loop: saved };
        const secret = "5e3c".repeat(16);
        const url = `http://127.0.0.1:43871/hooks/${str(saved.id)}/${secret}`;
        return { loop: saved, webhook: { url, localUrl: url, public: false, secret } };
      }
      case "_rustcode/loops/set_paused": {
        const id = str(params.id) ?? "";
        const paused = params.paused === true;
        this.loops = this.loops.map((loop) => (loop.id === id ? { ...loop, paused } : loop));
        return { id, paused };
      }
      case "_rustcode/loops/run":
        return this.run(str(params.id) ?? "");
      case "_rustcode/loops/cancel":
        return this.cancel(str(params.id) ?? "");
      case "_rustcode/loops/delete":
        return this.forget(str(params.id) ?? "");
      case "_rustcode/loops/start_daemon":
        return { daemonRunning: true, pid: 4242 };
      case "_rustcode/workflows/saved":
        return { names: ["nightly-triage", "release-check"] };
      default:
        return {};
    }
  }

  /** `_rustcode/scheduled/delete`: a loop leaves the list. */
  forget(id: string): JsonObject {
    this.loops = this.loops.filter((loop) => loop.id !== id);
    return { id, deleted: true };
  }

  /** `_rustcode/scheduled/run`: a loop shows a run going. */
  run(id: string): JsonObject {
    const at = new Date().toISOString();
    this.loops = this.loops.map((loop) =>
      loop.id === id
        ? {
            ...loop,
            runs: [
              { id: `run-${id}-${++this.counter}`, state: "running", scheduledAt: at, startedAt: at },
              ...(Array.isArray(loop.runs) ? loop.runs : []),
            ],
          }
        : loop,
    );
    return { id, state: "claimed" };
  }

  /** `_rustcode/loops/cancel`: stop a running mock run. */
  cancel(id: string): JsonObject {
    const at = new Date().toISOString();
    this.loops = this.loops.map((loop) => {
      if (loop.id !== id || !Array.isArray(loop.runs)) return loop;
      return {
        ...loop,
        runs: loop.runs.map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
          const run = entry as JsonObject;
          return run.state === "running" || run.state === "claimed"
            ? { ...run, state: "cancelled", finishedAt: at }
            : run;
        }),
      };
    });
    return { id, cancelled: true };
  }

  private save(params: JsonObject): JsonObject {
    const id = str(params.id) || `loop-new-${++this.counter}`;
    const existing = this.loops.find((loop) => loop.id === id);
    const schedule =
      params.schedule && typeof params.schedule === "object" ? params.schedule : cron("0 */4 * * *");
    const saved: JsonObject = {
      paused: false,
      runs: [],
      ...existing,
      id,
      name: str(params.name) ?? "Loop",
      workspace: str(params.workspace) ?? "",
      prompt: str(params.prompt) ?? "",
      pinnedMemory: params.pinnedMemory ?? existing?.pinnedMemory ?? "",
      results: params.results ?? "smart",
      suggestImprovements: params.suggestImprovements ?? existing?.suggestImprovements ?? false,
      runbookHistory:
        existing?.prompt && existing.prompt !== params.prompt
          ? [existing.prompt, ...arr(existing.runbookHistory)].slice(0, 5)
          : arr(existing?.runbookHistory),
      schedule: { ...(schedule as JsonObject), misfire_policy: "run_once" },
      harness: str(params.harness) ?? null,
      account: str(params.account) ?? null,
      threadId: str(params.threadId) ?? null,
      script: str(params.script) ?? null,
      director: params.director === true,
      model: str(params.model) ?? null,
      effort: str(params.effort) ?? null,
      readOnly: params.readOnly !== false,
      webhook: params.webhook === true,
      webhookEvents:
        params.webhook === true && Array.isArray(params.webhookEvents) ? params.webhookEvents : [],
      machine: str(params.machine) ?? null,
      workflow: str(params.workflow) ?? null,
      args: params.workflow ? (params.args ?? {}) : null,
      priority: typeof params.priority === "number" ? params.priority : (existing?.priority ?? 3),
      nextDueAt: (schedule as JsonObject).kind === "manual" ? null : ahead(4),
    };
    this.loops = existing
      ? this.loops.map((loop) => (loop.id === id ? saved : loop))
      : [...this.loops, saved];
    return saved;
  }
}
