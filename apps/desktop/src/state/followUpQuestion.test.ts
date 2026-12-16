import { afterEach, expect, test } from "bun:test";
import type { JsonObject } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import type { TransportEvent } from "../acp/transport";
import { Method, type PermissionRequest, permissionCancelled } from "../acp/types";
import { answerPermission, answerQuestion } from "./approvals";
import { runPrompt } from "./promptRun";
import { connect, resetForTests, selectThread, statusOf, updateThread, useApp } from "./store";
import { until } from "./store.testkit";
import { beginTurn, emptyThread, finishLoad, finishTurn } from "./thread";

afterEach(() => resetForTests());

function sampleQuestion(sessionId: string, rpcId = 42): PermissionRequest {
  return {
    rpcId,
    sessionId,
    toolCallId: "m_async:0",
    title: "What should MR 5 cover?",
    options: [
      { id: "question_option_0", name: "Load roles and check picker", kind: "allow_once" },
      { id: "question_option_1", name: "Load roles only", kind: "allow_once" },
      { id: "question_cancel", name: "Dismiss", kind: "reject_once" },
    ],
    question: {
      header: "Scope",
      text: "What should MR 5 cover?",
      descriptions: ["", ""],
      multiple: false,
    },
    diffs: [],
  };
}

class RecordingTransport extends MockTransport {
  readonly sent: JsonObject[] = [];
  private readonly onPrompt?: (id: string) => void;
  private emit?: (event: TransportEvent) => void;

  constructor(onPrompt?: (id: string) => void) {
    super({ delayMs: 0 });
    this.onPrompt = onPrompt;
  }

  override async start(onEvent: (event: TransportEvent) => void): Promise<void> {
    this.emit = onEvent;
    await super.start(onEvent);
  }

  followUp(sessionId: string): void {
    this.emit?.({
      type: "line",
      line: JSON.stringify({
        jsonrpc: "2.0",
        method: Method.sessionUpdate,
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "" },
            _meta: {
              rustcode: {
                followUpQuestion: {
                  toolCall: {
                    toolCallId: "question:m_async:0",
                    title: "Choose",
                    rawInput: { question: "Choose", options: ["One"], descriptions: [""], multiple: false },
                  },
                  options: [{ optionId: "question_option_0", name: "One", kind: "allow_once" }],
                  _meta: { rustcode: { kind: "question", version: 2 } },
                },
              },
            },
          },
        },
      }),
    });
  }

  lateQuestion(sessionId: string): void {
    this.emit?.({
      type: "line",
      line: JSON.stringify({
        jsonrpc: "2.0",
        id: 501,
        method: Method.requestPermission,
        params: {
          sessionId,
          toolCall: {
            toolCallId: "question:m_async:0",
            title: "Choose",
            rawInput: { question: "Choose", options: ["One"], descriptions: [""], multiple: false },
          },
          options: [{ optionId: "question_option_0", name: "One", kind: "allow_once" }],
          _meta: { rustcode: { kind: "question", version: 2 } },
        },
      }),
    });
  }

  override send(line: string): void {
    const message = JSON.parse(line) as JsonObject;
    this.sent.push(message);
    if (message.method === Method.sessionPrompt) {
      const params = message.params as JsonObject | undefined;
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      this.onPrompt?.(sessionId);
      queueMicrotask(() =>
        this.emit?.({
          type: "line",
          line: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } }),
        }),
      );
      return;
    }
    super.send(line);
  }
}

test("completing a turn cancels pending question RPCs, clears Working, and keeps the question clickable", async () => {
  let targetId = "";
  let injected = false;
  const transport = new RecordingTransport((sessionId) => {
    if (injected || !targetId || sessionId !== targetId) return;
    injected = true;
    updateThread(targetId, (t) => ({ ...t, permissions: [sampleQuestion(targetId, 99)] }));
  });
  await connect(transport);
  await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
  const id = useApp.getState().sessions[0]!.id;
  targetId = id;
  selectThread(id);
  await until(() => useApp.getState().threads[id]?.load.phase === "loaded");

  const outcome = await runPrompt(id, "continue");
  expect(outcome).toBe("completed");

  const cancelledReply = transport.sent.find((m) => m.id === 99 && "result" in m);
  expect(cancelledReply?.result).toEqual(permissionCancelled);

  const thread = useApp.getState().threads[id];
  expect(thread?.permissions).toEqual([]);
  expect(thread?.followUpQuestion?.rpcId).toBe(99);
  expect(statusOf(useApp.getState(), id)).toBe("idle");

  const promptsBefore = transport.sent.filter((m) => m.method === Method.sessionPrompt).length;
  const answered = answerQuestion(thread!.followUpQuestion!, {
    options: [thread!.followUpQuestion!.options[0]!],
    text: "",
    attachments: [],
  });
  expect(answered).toBe(true);
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();

  await until(() => transport.sent.filter((m) => m.method === Method.sessionPrompt).length > promptsBefore);
  const followUp = transport.sent.filter((m) => m.method === Method.sessionPrompt).at(-1);
  const promptBlocks = (followUp?.params as JsonObject | undefined)?.prompt as
    | { text?: string }[]
    | undefined;
  expect(promptBlocks?.[0]?.text).toBe("Load roles and check picker");
});

test("the follow-up survives completion when its permission has not arrived", async () => {
  let id = "";
  const transport = new RecordingTransport(() => transport.followUp(id));
  await connect(transport);
  await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
  id = useApp.getState().sessions[0]!.id;
  selectThread(id);
  await until(() => useApp.getState().threads[id]?.load.phase === "loaded");
  expect(await runPrompt(id, "continue")).toBe("completed");
  const question = useApp.getState().threads[id]?.followUpQuestion;
  expect(question?.question?.text).toBe("Choose");
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
  transport.lateQuestion(id);
  await until(() => transport.sent.some((m) => m.id === 501 && "result" in m));
  expect(transport.sent.find((m) => m.id === 501)?.result).toEqual(permissionCancelled);
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
  expect(useApp.getState().threads[id]?.followUpQuestion?.toolCallId).toBe("question:m_async:0");
});

test("dismissing a follow-up question clears it without sending a prompt", () => {
  const id = "dismiss-follow-up";
  const question = sampleQuestion(id, 77);
  const finished = finishTurn(
    { ...beginTurn(finishLoad(emptyThread(id, "/")), "hi"), permissions: [question] },
    "completed",
    Date.now(),
  );
  expect(finished.followUpQuestion?.rpcId).toBe(77);
  useApp.setState({ threads: { [id]: finished } });

  answerPermission(question, null);
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
});

test("only completed turns preserve questions as follow-ups, never approvals or cancelled turns", () => {
  const id = "no-follow-up";
  const base = beginTurn(finishLoad(emptyThread(id, "/")), "hi");
  const question = sampleQuestion(id, 11);
  const approval: PermissionRequest = {
    rpcId: 12,
    sessionId: id,
    toolCallId: "cmd-1",
    title: "Run cargo check",
    options: [{ id: "allow", name: "Allow", kind: "allow_once" }],
    diffs: [],
  };

  expect(finishTurn({ ...base, permissions: [question] }, "cancelled").followUpQuestion).toBeUndefined();
  expect(finishTurn({ ...base, permissions: [question] }, "failed").followUpQuestion).toBeUndefined();
  expect(finishTurn({ ...base, permissions: [approval] }, "completed").followUpQuestion).toBeUndefined();

  const kept = finishTurn({ ...base, permissions: [question] }, "completed");
  expect(kept.followUpQuestion?.rpcId).toBe(11);
  expect(beginTurn(kept, "manual reply").followUpQuestion).toBeUndefined();
});
