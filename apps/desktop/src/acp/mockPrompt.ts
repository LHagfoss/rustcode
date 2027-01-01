/**
 * Mock prompt turn execution, orchestration turns, and subagent simulations.
 * Split out of `acp/mock.ts`.
 */

import { arr, type Json, type JsonObject, obj, str } from "./jsonrpc";
import { MOCK_PLAN, MOCK_REPORTS, mockContext } from "./mockFixtures";
import { APP_PATCH, type MockThread, text, update } from "./mockSeeds";
import {
  catalogReply,
  MOCK_CHARTS,
  MOCK_DASH,
  MOCK_HEADINGS,
  MOCK_HTML_RENDER,
  MOCK_KIT,
  MOCK_PROPOSAL,
  MOCK_RECONNECT_HTML,
  MOCK_RECONNECT_SHORTHAND,
  MOCK_REVIEW,
  MOCK_TABLE,
  MOCK_VIEW,
  MOCK_VIZ,
} from "./mockSmartUi";

export interface MockPromptHost {
  readonly delay: number;
  readonly orchestration: number;
  readonly running: Map<string, { cancelled: boolean; steers: string[] }>;
  readonly agents: Map<string, JsonObject[]>;
  threads(): MockThread[];
  thread(id: unknown): MockThread;
  nextCounter(): number;
  sleep(ms?: number): Promise<void>;
  notify(params: JsonObject): void;
  ask(method: string, params: JsonObject): Promise<JsonObject>;
}

/** The agent's side of orchestration: a tool call forwarded to the client, as the engine does. */
function orchestrate(host: MockPromptHost, sid: string, tool: string, args: JsonObject): Promise<JsonObject> {
  return host.ask("_rustcode/orchestration", { sessionId: sid, tool, args });
}

/** "fan out …", "ask the other thread …", "start a thread …": the v2 tools, when the client offers them. */
async function orchestrationTurn(
  host: MockPromptHost,
  sid: string,
  prompt: string,
  push: (body: JsonObject) => void,
): Promise<string | null> {
  if (/manage (this|the) thread/i.test(prompt) && host.orchestration >= 3) {
    const call = async (name: string, args: JsonObject) => {
      const callId = `orch-${host.nextCounter()}`;
      push({
        sessionUpdate: "tool_call",
        toolCallId: callId,
        title: name,
        kind: "other",
        status: "in_progress",
        rawInput: args,
      });
      const result = await orchestrate(host, sid, name, args);
      push({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: obj(result.error) ? "failed" : "completed",
        rawOutput: { content: JSON.stringify(result) },
      });
    };
    await call("list_harnesses", {});
    await call("search_sessions", { query: "login" });
    await call("list_worktrees", {});
    await call("list_projects", {});
    await call("list_pull_requests", { state: "open" });
    await call("update_session", { title: "Managed by its agent", pinned: true });
    await call("organize_threads", { session_ids: [sid], pinned: true, unread: true });
    await call("configure_session", { effort: "high" });
    return "Renamed and pinned this thread, marked it unread, and raised its effort.";
  }
  const tool = /fan.?out/i.test(prompt)
    ? "fan_out"
    : /start (a |another )?thread/i.test(prompt)
      ? "start_session"
      : /(ask|message) (the )?(other|another) thread/i.test(prompt)
        ? "message_session"
        : null;
  if (!tool) return null;
  if (host.orchestration < (tool === "message_session" ? 1 : 2)) {
    return "I can't reach other threads here: turn on Settings › Harnesses › Threads can start and message other threads, then restart the engine.";
  }
  const call = (name: string, args: JsonObject) => {
    const callId = `orch-${host.nextCounter()}`;
    push({
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: name,
      kind: "other",
      status: "in_progress",
      rawInput: args,
    });
    return orchestrate(host, sid, name, args).then((result) => {
      push({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: obj(result.error) ? "failed" : "completed",
        rawOutput: { content: JSON.stringify(result) },
      });
      return result;
    });
  };
  const task =
    prompt.replace(
      /^.*?(fan.?out|start (a |another )?thread|(ask|message) (the )?(other|another) thread)[:,]?\s*/i,
      "",
    ) || "Update the greeting";
  let links: string[] = [];
  if (tool === "fan_out") {
    const result = await call("fan_out", {
      prompt: `${task} (yolo)`,
      title: task.slice(0, 50),
      harnesses: [{ harness: "rustcode" }, { harness: "codex", model: "gpt-6-luna", effort: "low" }],
    });
    const error = obj(result.error);
    if (error) return `The fan-out did not start: ${str(error.message)}.`;
    links = arr(result.links).flatMap((l) => str(obj(l)?.link_id) ?? []);
  } else if (tool === "start_session") {
    const result = await call("start_session", { prompt: `${task} (yolo)`, title: task.slice(0, 50) });
    const error = obj(result.error);
    if (error) return `The thread did not start: ${str(error.message)}.`;
    links = [str(result.link_id) ?? ""];
  } else {
    const list = await call("list_sessions", {});
    const target = str(obj(arr(list.sessions)[0])?.session_id);
    if (!target) return "There is no other thread in this project to ask.";
    const result = await call("message_session", { session_id: target, message: `${task} (yolo)` });
    const error = obj(result.error);
    if (error) return `The message was not sent: ${str(error.message)}.`;
    links = [str(result.link_id) ?? ""];
  }
  const answers: string[] = [];
  for (let i = 0; i < 40 && answers.length < links.length; i++) {
    const pending = links.filter((_, j) => !answers[j]);
    const waited = await call("wait_session", { link_ids: pending, timeout_ms: 30_000 });
    for (const l of arr(waited.links)) {
      const o = obj(l);
      const at = links.indexOf(str(o?.link_id) ?? "");
      if (at >= 0 && str(o?.status) !== "working" && str(o?.status) !== "queued") {
        answers[at] =
          `${str(o?.title)}: ${str(o?.status)}${str(o?.answer) ? ` — ${str(o?.answer)?.split("\n")[0]}` : ""}`;
      }
    }
  }
  return `Here is what came back:\n\n${answers.map((a) => `- ${a}`).join("\n")}`;
}

/** "One agent spawns several": two children, started by `spawn_agent` calls, that finish a moment later. */
async function spawnAgents(
  host: MockPromptHost,
  sid: string,
  push: (body: JsonObject) => void,
  run: { cancelled: boolean },
) {
  const tasks: [string, string][] = [
    ["explorer", "Map where the composer handles paste and drop"],
    ["worker", "Write tests for link chips in the composer"],
  ];
  const list = host.agents.get(sid) ?? [];
  host.agents.set(sid, list);
  for (const [type, task] of tasks) {
    const id = list.length + 1;
    const callId = `spawn-${host.nextCounter()}`;
    push({
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: "spawn_agent",
      kind: "other",
      status: "in_progress",
      rawInput: { task, agent_type: type },
    });
    list.push({
      id,
      name: `agent-${id}`,
      task,
      model: "gpt-6-luna",
      agentType: type,
      status: "running",
      activeTurn: true,
      depth: 1,
      startedAtMs: Date.now(),
      lastActivityMs: Date.now(),
      toolCalls: 3,
      requests: 2,
      inputTokens: 18_000,
      outputTokens: 900,
      cachedInputTokens: 12_000,
    });
    push({
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      rawOutput: { content: `{"agent_id":${id},"name":"agent-${id}"}` },
    });
  }
  const finish = () => {
    for (const agent of list) {
      if (agent.status !== "running") continue;
      agent.status = "completed";
      agent.activeTurn = false;
      agent.finishedAtMs = Date.now();
      agent.completion = `Done: ${String(agent.task).toLowerCase()}.`;
    }
  };
  if (host.delay) setTimeout(finish, host.delay * 40);
  else finish();
  if (run.cancelled) return;
}

/**
 * "Task agents": Claude Code's subagents, as its adapter streams them. Each
 * `Agent` call's own steps carry `_meta.claudeCode.parentToolUseId`.
 */
async function claudeAgents(
  host: MockPromptHost,
  push: (body: JsonObject) => void,
  run: { cancelled: boolean },
) {
  const agents: [string, string, string, [string, string, JsonObject][]][] = [
    [
      "Explore",
      "Map the composer's paste handling",
      "explore",
      [
        ["Grep", "search", { pattern: "onPaste", path: "src/ui" }],
        ["Read Composer.tsx", "read", { file_path: "src/ui/Composer.tsx" }],
        ["Read compose.ts", "read", { file_path: "src/state/compose.ts" }],
      ],
    ],
    [
      "general-purpose",
      "Write tests for link chips",
      "worker",
      [
        ["Read Markdown.tsx", "read", { file_path: "src/ui/Markdown.tsx" }],
        ["Write Markdown.test.tsx", "edit", { file_path: "src/ui/Markdown.test.tsx" }],
        ["bun test src/ui", "execute", { command: "bun test src/ui" }],
      ],
    ],
  ];
  const ids = agents.map(([type, description]) => {
    const id = `agent-${host.nextCounter()}`;
    push({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: description,
      kind: "think",
      status: "in_progress",
      rawInput: { description, prompt: `${description}.`, subagent_type: type },
      _meta: { claudeCode: { toolName: "Agent" } },
    });
    return id;
  });
  const longest = Math.max(...agents.map((a) => a[3].length));
  for (let step = 0; step < longest; step++) {
    for (const [i, agent] of agents.entries()) {
      const s = agent[3][step];
      if (!s || run.cancelled) continue;
      const id = `${ids[i]}-${step}`;
      const meta = { claudeCode: { toolName: s[0].split(" ")[0] ?? s[0], parentToolUseId: ids[i] ?? "" } };
      push({
        sessionUpdate: "tool_call",
        toolCallId: id,
        title: s[0],
        kind: s[1],
        status: "in_progress",
        rawInput: s[2],
        _meta: meta,
      });
      await host.sleep(host.delay * 8);
      push({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", _meta: meta });
    }
  }
  for (const [i, agent] of agents.entries()) {
    push({
      sessionUpdate: "tool_call_update",
      toolCallId: ids[i]!,
      status: "completed",
      rawOutput: { content: `Done: ${agent[1].toLowerCase()}. Three files touched, all tests pass.` },
    });
    await host.sleep(host.delay * 4);
  }
}

export async function runMockPrompt(params: JsonObject, host: MockPromptHost): Promise<Json> {
  const thread = host.thread(params.sessionId);
  const prompt = arr(params.prompt)
    .map((b) => str(obj(b)?.text) ?? "")
    .join("");
  const sid = thread.id;
  const run = { cancelled: false, steers: [] as string[] };
  host.running.set(sid, run);
  const push = (body: JsonObject) => {
    const line = update(sid, body);
    thread.history.push(line);
    host.notify(line);
  };
  thread.history.push(update(sid, { sessionUpdate: "user_message_chunk", content: text(prompt) }));
  thread.updatedAt = Date.now();
  const started = Date.now();
  const done = (stopReason: string) => {
    host.running.delete(sid);
    return { stopReason, _meta: { rustcode: { unusedSteers: run.steers } } };
  };
  try {
    // Report commands answer like the engine's: marked as a report, kept out of the transcript.
    const report = MOCK_REPORTS[prompt.trim()];
    if (report) {
      for (const chunk of report) {
        host.notify(
          update(sid, {
            sessionUpdate: "agent_message_chunk",
            content: text(chunk),
            _meta: { rustcode: { report: true } },
          }),
        );
        await host.sleep();
      }
      return done("end_turn");
    }
    if (prompt.trim() === "/fork") {
      // Like the engine: a copy of the chat in a new thread that records this one as its parent.
      const title = `${thread.title ?? "Forked chat"} (fork)`;
      host.threads().unshift({
        ...thread,
        id: `mock-${Date.now().toString(36)}-${host.nextCounter()}`,
        title,
        updatedAt: Date.now(),
        parent: { id: thread.id, title: thread.title, relationship: "fork" },
        history: [...thread.history],
        checkpoints: [],
      });
      push({
        sessionUpdate: "agent_message_chunk",
        content: text(`**Fork**\n\nForked this chat into **${title}**. Open it from the chat list.`),
      });
      return done("end_turn");
    }
    // `/compact` says it is compacting while it runs, then replaces that line with its card. Two
    // variants stage the other states: `/compact hold` keeps compacting until stopped, and
    // `/compact fail` ends without compacting, with the reason. Neither line is history: a
    // reopened thread replays the card only.
    const compact = /^\/compact(?:\s+(hold|fail))?$/.exec(prompt.trim());
    if (compact) {
      const compacting = (phase: string, line: string) =>
        host.notify(
          update(sid, {
            sessionUpdate: "agent_message_chunk",
            content: text(line),
            _meta: { rustcode: { kind: "compaction", phase } },
          }),
        );
      compacting("started", "Compacting context…");
      if (compact[1] === "hold") {
        for (let i = 0; i < 600 && !run.cancelled; i++) await host.sleep(1_000);
        return done(run.cancelled ? "cancelled" : "end_turn");
      }
      if (compact[1] === "fail") {
        await host.sleep();
        compacting("failed", "Context compaction failed: the summary request timed out.");
        return done("end_turn");
      }
      thread.compactions = (thread.compactions ?? 0) + 1;
      const before = 18_400;
      const after = 15_500;
      // A harness compacts with a call of its own (Claude Code's `Compact conversation`) and then
      // says so; the app keeps the call out of a turn it started itself, so one notice is the
      // record of it and the answer above stays where the reader left it (`state/thread.ts`).
      const compactId = `compact-${host.nextCounter()}`;
      push({
        sessionUpdate: "tool_call",
        toolCallId: compactId,
        title: "Compact conversation",
        kind: "think",
        status: "in_progress",
        rawInput: { summary: "Summarize the conversation" },
      });
      await host.sleep();
      push({
        sessionUpdate: "tool_call_update",
        toolCallId: compactId,
        status: "completed",
        rawOutput: { content: "Summarized the conversation." },
      });
      push({
        sessionUpdate: "agent_message_chunk",
        content: text(`Context compacted: reduced from ${before / 1_000}k to ${after / 1_000}k tokens.`),
        _meta: { rustcode: { kind: "compaction" } },
      });
      host.notify(
        update(sid, {
          sessionUpdate: "usage_update",
          used: after,
          size: 272_000,
          _meta: {
            rustcode: {
              estimated: false,
              inputTokens: 90_000,
              outputTokens: 3_200,
              cachedTokens: 61_000,
              context: mockContext(after, {
                count: thread.compactions,
                reclaimed: before - after,
                before,
              }),
            },
          },
        }),
      );
      return done("end_turn");
    }
    if (!thread.title) {
      thread.title = prompt.split("\n")[0]?.slice(0, 60) || "New thread";
      host.notify(update(sid, { sessionUpdate: "session_info_update", title: thread.title }));
    }
    // Two row states that only exist while something happens, so the sidebar's status chip can be
    // seen without a model: "keep working" leaves a turn running for two minutes (`Working 0:12`
    // with its clock, then `Waiting`), and "fail this turn" ends it with an error (`Failed` until
    // the row is opened). `?scenario=delegates` covers `Waiting`, `Needs you` and the stack.
    if (/\bfail this turn\b/i.test(prompt)) throw new Error("The mock failed this turn, as asked.");
    if (/\bkeep working\b/i.test(prompt)) {
      const callId = `live-${host.nextCounter()}`;
      push({
        sessionUpdate: "tool_call",
        toolCallId: callId,
        title: "bash",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "bun test --watch", summary: "Keep the turn running" },
      });
      for (let i = 0; i < 60 && !run.cancelled; i++) {
        await host.sleep(2_000);
        push({
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          _meta: { rustcode: { outputDelta: `✓ ${i + 1} tests still passing\n` } },
        });
      }
      if (run.cancelled) return done("cancelled");
      push({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        status: "completed",
        rawOutput: { content: "✓ 60 pass, 0 fail\n", exitCode: 0 },
      });
      return done("end_turn");
    }
    for (const chunk of [
      "**Reading the request**\n",
      "Checking which files are involved ",
      "before editing.",
    ]) {
      if (run.cancelled) return done("cancelled");
      push({ sessionUpdate: "agent_thought_chunk", content: text(chunk) });
      await host.sleep();
    }
    if (/^From thread/.test(prompt) === false) {
      const answer = await orchestrationTurn(host, sid, prompt, push);
      if (answer !== null) {
        push({ sessionUpdate: "agent_message_chunk", content: text(answer) });
        return done("end_turn");
      }
    }
    // Claude Code's own words when a plan's limit stops a turn: a reply, not a failure.
    if (/\bhit the limit\b/i.test(prompt)) {
      push({
        sessionUpdate: "agent_message_chunk",
        content: text("You've hit your 5-hour limit · resets 11:59pm"),
      });
      return done("end_turn");
    }
    if (/\btask agents\b/i.test(prompt)) await claudeAgents(host, push, run);
    else if (/\bagents\b|subagents?/i.test(prompt)) await spawnAgents(host, sid, push, run);
    push({
      sessionUpdate: "plan",
      entries: MOCK_PLAN,
    });
    // A prompt about a plan stops there, with the plan still open: Thread info's to-dos have
    // something left to do and offer Implement.
    if (/\bplan\b/i.test(prompt)) {
      push({
        sessionUpdate: "agent_message_chunk",
        content: text("Here's how I'd do it. Say the word and I'll start."),
      });
      push({
        sessionUpdate: "plan",
        entries: [
          { content: "Read the composer and the transcript", status: "completed", priority: "medium" },
          { content: "Move the approval to its tool row", status: "pending", priority: "high" },
          { content: "Keep a resolved question in the transcript", status: "pending", priority: "medium" },
          { content: "Draw the to-dos in Thread info", status: "pending", priority: "medium" },
          { content: "Persist drafts across restarts", status: "pending", priority: "low" },
          { content: "Write the design.md paragraphs", status: "pending", priority: "low" },
          { content: "Add a mock state for each of the three", status: "pending", priority: "low" },
          { content: "Run the checks", status: "pending", priority: "high" },
        ],
      });
      return done("end_turn");
    }
    if (/request_secret|secret card/i.test(prompt)) {
      const id = `secret:${crypto.randomUUID()}`;
      const answered = host
        .ask("session/request_permission", {
          sessionId: sid,
          toolCall: {
            toolCallId: id,
            title: "Secret API_KEY",
            rawInput: {
              name: "API_KEY",
              reason: "Authenticate the deployment",
              destination: ".env.local",
              env: true,
            },
          },
          options: [
            { optionId: "secret_save", name: "Save", kind: "allow_once" },
            { optionId: "secret_decline", name: "Decline", kind: "reject_once" },
          ],
          _meta: { rustcode: { kind: "secret", version: 1, secretReceipt: true } },
        })
        .then((answer) =>
          host.notify(
            update(sid, {
              sessionUpdate: "agent_message_chunk",
              content: text(""),
              _meta: {
                rustcode: {
                  secretResult: {
                    id,
                    status: obj(answer.outcome)?.optionId === "secret_save" ? "saved" : "declined",
                  },
                },
              },
            }),
          ),
        );
      if (/yield/i.test(prompt)) return done("end_turn");
      await answered;
    }
    if (/question/i.test(prompt)) {
      const answer = await host.ask("session/request_permission", {
        sessionId: sid,
        toolCall: {
          toolCallId: "q-1",
          title: "Which test runner?",
          rawInput: {
            header: "Tests",
            question: "Which test runner should I use?",
            options: ["bun test", "vitest"],
            descriptions: ["Built in, no dependency", "Familiar, needs a dependency"],
            multiple: false,
          },
        },
        options: [
          { optionId: "question_option_0", name: "bun test", kind: "allow_once" },
          { optionId: "question_option_1", name: "vitest", kind: "allow_once" },
          { optionId: "question_cancel", name: "Cancel", kind: "reject_once" },
        ],
        _meta: {
          rustcode: {
            kind: "question",
            version: 2,
            questionId: "q-1",
            answerKinds: ["options", "text", "attachments"],
          },
        },
      });
      if (
        str(obj(answer.outcome)?.outcome) === "cancelled" ||
        obj(answer.outcome)?.optionId === "question_cancel"
      ) {
        return done("cancelled");
      }
    }
    // One usage update per round, as the engine sends it: the session's
    // running totals. The app's Trace subtracts them to price each call, so a
    // mock turn shows where its money went too.
    const round = (input: number, output: number, cost: number) => {
      const used = 24_000 + Math.round((Date.now() - started) / 10);
      push({
        sessionUpdate: "usage_update",
        used,
        size: 272_000,
        cost: { amount: cost, currency: "USD" },
        _meta: {
          rustcode: {
            estimated: false,
            inputTokens: input,
            outputTokens: output,
            cachedTokens: Math.round(input * 0.55),
            context: mockContext(used),
          },
        },
      });
    };
    round(120_000, 4_100, 0.0276);
    // A live call's id never reuses one the replayed history already has: an
    // update keyed the same would replace an old row instead of adding one.
    const callId = `live-${host.nextCounter()}`;
    push({
      sessionUpdate: "tool_call",
      toolCallId: callId,
      title: "bash",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "bun test src", summary: "Run the unit tests" },
    });
    for (const line of ["bun test v1.3.14\n", "src/state/reducer.test.ts:\n", "✓ 24 pass, 0 fail\n"]) {
      if (run.cancelled) return done("cancelled");
      await host.sleep();
      push({
        sessionUpdate: "tool_call_update",
        toolCallId: callId,
        _meta: { rustcode: { outputDelta: line } },
      });
    }
    push({
      sessionUpdate: "tool_call_update",
      toolCallId: callId,
      status: "completed",
      rawOutput: {
        content: "bun test v1.3.14\nsrc/state/reducer.test.ts:\n✓ 24 pass, 0 fail\n",
        exitCode: 0,
      },
    });
    round(147_000, 4_900, 0.0341);
    // "trace" asks for the whole picture: a few more calls and one delegate,
    // so the Trace chip under the turn draws every kind of row.
    const forTrace = /\b(trace|waterfall|delegate)\b/i.test(prompt);
    if (forTrace) {
      const readId = `live-${host.nextCounter()}`;
      push({
        sessionUpdate: "tool_call",
        toolCallId: readId,
        title: "read src/ui/Composer.tsx",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "src/ui/Composer.tsx", summary: "Read the composer" },
      });
      await host.sleep(host.delay * 3);
      push({
        sessionUpdate: "tool_call_update",
        toolCallId: readId,
        status: "completed",
        rawOutput: {
          content: "export function Composer() {\n  const [draft, setDraft] = useState('');\n  ...\n}\n",
        },
      });
      round(166_000, 5_400, 0.0402);
    }
    const editId = `live-${host.nextCounter()}`;
    const diff = {
      type: "diff",
      path: "src/app.ts",
      oldText: 'const greeting = "hello";\nexport default greeting;',
      newText: 'const greeting = "hello, world";\nexport default greeting;',
      _meta: { rustcode: { oldStart: 1, newStart: 1 } },
    };
    push({
      sessionUpdate: "tool_call",
      toolCallId: editId,
      title: "edit src/app.ts",
      kind: "edit",
      status: "pending",
      rawInput: { path: "src/app.ts", summary: "Update the greeting" },
    });
    thread.checkpoints.push({
      turn: (thread.checkpoints.at(-1)?.turn ?? 0) + 1,
      prompt: prompt.slice(0, 80),
      created_at: new Date().toISOString(),
      files: [{ path: "src/app.ts", status: "modified", insertions: 1, deletions: 1, patch: APP_PATCH }],
    });
    if (thread.worktree) thread.worktree.dirty = true;
    if (!/yolo/i.test(prompt) && !/^From thread/.test(prompt)) {
      const answer = await host.ask("session/request_permission", {
        sessionId: sid,
        toolCall: {
          toolCallId: editId,
          title: "edit src/app.ts",
          kind: "edit",
          content: [diff],
          rawInput: { path: "src/app.ts" },
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "always", name: "Always allow edits", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      const outcome = obj(answer.outcome);
      if (str(outcome?.outcome) === "cancelled") return done("cancelled");
      if (outcome?.optionId === "reject") {
        push({
          sessionUpdate: "tool_call_update",
          toolCallId: editId,
          status: "failed",
          rawOutput: { content: "Rejected by the user." },
        });
      } else {
        push({
          sessionUpdate: "tool_call_update",
          toolCallId: editId,
          status: "completed",
          content: [diff],
        });
      }
    } else {
      push({ sessionUpdate: "tool_call_update", toolCallId: editId, status: "completed", content: [diff] });
    }
    if (forTrace) {
      round(184_000, 6_100, 0.0493);
      // A delegate: one call folded into the trace's single dotted row. Its
      // agent is recorded like `spawnAgents` records one, so its row and its
      // steps answer from the engine rather than from nothing.
      const task = "Check the composer tests for the focus fix";
      const agents = host.agents.get(sid) ?? [];
      host.agents.set(sid, agents);
      const agentId = agents.length + 1;
      agents.push({
        id: agentId,
        name: `agent-${agentId}`,
        task,
        model: "gpt-6-luna",
        agentType: "explorer",
        status: "running",
        activeTurn: true,
        depth: 1,
        startedAtMs: Date.now(),
        lastActivityMs: Date.now(),
        toolCalls: 1,
        requests: 1,
        inputTokens: 12_000,
        outputTokens: 600,
        cachedInputTokens: 8_000,
      });
      const delegateId = `spawn-${host.nextCounter()}`;
      push({
        sessionUpdate: "tool_call",
        toolCallId: delegateId,
        title: "spawn_agent",
        kind: "other",
        status: "in_progress",
        rawInput: { task, agent_type: "explorer" },
      });
      await host.sleep(host.delay * 10);
      const agent = agents.find((a) => a.id === agentId);
      if (agent) {
        agent.status = "completed";
        agent.activeTurn = false;
        agent.finishedAtMs = Date.now();
        agent.completion = "The composer tests pass; nothing to change.";
      }
      push({
        sessionUpdate: "tool_call_update",
        toolCallId: delegateId,
        status: "completed",
        rawOutput: {
          content: JSON.stringify({ agent_id: agentId, name: `agent-${agentId}`, status: "completed" }),
        },
      });
    }
    // A message the turn read mid-step (`_rustcode/steer`): it says so where it read it, and the
    // plan moves on, so the app has a step that was active when the note landed and a next step
    // whose clock starts (`state/steer.ts`). A steer that arrives after this is still answered at
    // the foot of the turn, below.
    if (run.steers.length) {
      const read = run.steers.splice(0);
      push({
        sessionUpdate: "agent_message_chunk",
        content: text(`Noted ${read.map((steer) => `“${steer}”`).join(", ")}.\n\n`),
      });
      push({
        sessionUpdate: "plan",
        entries: [
          { content: "Find the code", status: "completed", priority: "medium" },
          { content: "Make the change", status: "completed", priority: "medium" },
          { content: "Run the checks", status: "in_progress", priority: "low" },
        ],
      });
    }
    const renders = /\brender\b/i.test(prompt);
    if (renders) {
      const toolCallId = `render-${host.nextCounter()}`;
      push({
        sessionUpdate: "tool_call",
        toolCallId,
        title: "mcp__rustcode__html_render",
        kind: "other",
        status: "in_progress",
        rawInput: { title: "New issues", html: MOCK_HTML_RENDER },
      });
      await host.sleep();
      push({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", content: [] });
    }
    const reply =
      catalogReply(prompt) ??
      (renders
        ? ["Should I take the first one next?"]
        : /\bshorthand\b/i.test(prompt)
          ? MOCK_RECONNECT_SHORTHAND
          : /\breconnect\b/i.test(prompt)
            ? MOCK_RECONNECT_HTML
            : /\breview\b/i.test(prompt)
              ? MOCK_REVIEW
              : /\bheadings?\b/i.test(prompt)
                ? MOCK_HEADINGS
                : /\bdashboard\b/i.test(prompt)
                  ? MOCK_DASH
                  : /\bkit\b/i.test(prompt)
                    ? MOCK_KIT
                    : /\bproposal\b/i.test(prompt)
                      ? MOCK_PROPOSAL
                      : /\b(hover|trend|graph)\b/i.test(prompt)
                        ? MOCK_CHARTS
                        : /\btable\b/i.test(prompt)
                          ? MOCK_TABLE
                          : /\bview\b/i.test(prompt)
                            ? MOCK_VIEW
                            : /\bcharts?\b/i.test(prompt)
                              ? MOCK_VIZ
                              : [
                                  "Done. ",
                                  "I updated the greeting in `src/app.ts` ",
                                  "and the tests pass.\n\n",
                                  "```ts\n",
                                  'const greeting = "hello, world";\n',
                                  "export default greeting;\n",
                                  "```\n\n",
                                  "| Check | Result |\n|---|---|\n| tests | 24 pass |\n| lint | clean |\n",
                                ]);
    for (const chunk of reply) {
      if (run.cancelled) return done("cancelled");
      await host.sleep();
      push({ sessionUpdate: "agent_message_chunk", content: text(chunk) });
    }
    for (const steer of run.steers.splice(0)) {
      push({ sessionUpdate: "agent_message_chunk", content: text(`\n\nNoted: “${steer}”.`) });
    }
    push({
      sessionUpdate: "plan",
      entries: [
        { content: "Find the code", status: "completed" },
        { content: "Make the change", status: "completed" },
        { content: "Run the checks", status: "completed" },
      ],
    });
    round(214_000, 7_100, 0.0612);
    return done("end_turn");
  } finally {
    host.running.delete(sid);
  }
}
