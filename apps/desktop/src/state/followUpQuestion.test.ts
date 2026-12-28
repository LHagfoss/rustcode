import { afterEach, expect, test } from "bun:test";
import type { JsonObject } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import type { TransportEvent } from "../acp/transport";
import { Method, type PermissionRequest, parsePermissionRequest, permissionCancelled } from "../acp/types";
import { answerPermission, answerQuestion } from "./approvals";
import { requestCompaction, runRequestedCompaction } from "./autoCompactRun";
import { runPrompt } from "./promptRun";
import { questionDraft, saveQuestionDraft } from "./questionDrafts";
import { configureQueuedPromptReceipts } from "./queuedPromptReceipt";
import { connect, resetForTests, selectThread, statusOf, updateThread, useApp } from "./store";
import { until } from "./store.testkit";
import { beginTurn, disconnectTurn, emptyThread, finishLoad, finishTurn, rejoinTurn } from "./thread";
import { connectionForThread } from "./threadMachines";

afterEach(() => resetForTests());

test("the async follow-up marker survives permission parsing", () => {
  const parsed = parsePermissionRequest(1, {
    sessionId: "thread",
    toolCall: { toolCallId: "question:m1:0", title: "Choose", rawInput: { question: "Choose" } },
    options: [],
    _meta: { rustcode: { kind: "question", version: 2, asyncFollowUp: true } },
  });
  expect(parsed?.asyncFollowUp).toBe(true);
  expect(parsed?.question?.text).toBe("Choose");
});

function sampleQuestion(sessionId: string, rpcId = 42): PermissionRequest {
  return {
    rpcId,
    sessionId,
    toolCallId: "m_async:0",
    asyncFollowUp: true,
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

let batchCounter = 0;

class RecordingTransport extends MockTransport {
  readonly sent: JsonObject[] = [];
  readonly batchId = `question-test-${++batchCounter}`;
  receiptMode: "ready" | "claimed" | "manual" = "ready";
  onReceipt?: () => void;
  promptError?: JsonObject;
  onResponse?: (message: JsonObject) => void;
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

  batch(
    sessionId: string,
    answers: (string | null)[] = [null, null],
    revision?: number,
    deliveryId = this.batchId,
    replaces: string[] = [],
  ): void {
    const prompts = [
      { id: "database", text: "Database?", options: ["Postgres", "SQLite"] },
      { id: "tests", text: "Tests?", options: ["Yes", "No"] },
    ];
    const entries = prompts.map((prompt, index) => ({
      id: prompt.id,
      answer: answers[index],
      request: {
        toolCall: {
          toolCallId: `question:${deliveryId === this.batchId ? "m_batch" : deliveryId}:${index}`,
          title: prompt.text,
          rawInput: {
            question: prompt.text,
            options: prompt.options,
            descriptions: ["", ""],
            multiple: false,
          },
        },
        options: prompt.options.map((name, optionIndex) => ({
          optionId: `question_option_${optionIndex}`,
          name,
          kind: "allow_once",
        })),
        _meta: {
          rustcode: {
            kind: "question",
            version: 2,
            step: index + 1,
            steps: prompts.length,
            answerKinds: ["options", "text", "attachments"],
          },
        },
      },
    }));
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
                followUpQuestion: entries[0]!.request,
                followUpQuestions: entries,
                followUpDeliveryId: deliveryId,
                ...(replaces.length ? { followUpReplaces: replaces } : {}),
                ...(revision === undefined ? {} : { followUpRevision: revision }),
              },
            },
          },
        },
      }),
    });
  }

  recovery(sessionId: string, revision: number): void {
    const request = {
      toolCall: {
        toolCallId: `question:recover:${this.batchId}`,
        title: "Answer delivery interrupted",
        rawInput: {
          header: "Answer delivery interrupted",
          question:
            "The answer may have reached the previous turn. Check the conversation before sending it again.\n\nDatabase? [database]: SQLite\n\nContinue with these saved answers?",
          options: ["Continue with saved answers"],
          descriptions: [""],
          multiple: false,
        },
      },
      options: [
        { optionId: "question_option_0", name: "Continue with saved answers", kind: "allow_once" },
        { optionId: "question_cancel", name: "Cancel", kind: "reject_once" },
      ],
      _meta: { rustcode: { kind: "question", version: 2, answerKinds: ["options"] } },
    };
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
                followUpQuestion: request,
                followUpQuestions: [{ id: "recovery", request, answer: null }],
                followUpDeliveryId: this.batchId,
                followUpRevision: revision,
              },
            },
          },
        },
      }),
    });
  }

  resolveBatch(
    sessionId: string,
    revision: number,
    disposition = "dismissed",
    deliveryId = this.batchId,
  ): void {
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
                followUpDeliveryId: deliveryId,
                followUpRevision: revision,
                followUpResolved: true,
                followUpDisposition: disposition,
              },
            },
          },
        },
      }),
    });
  }

  resolveAnswer(index: number, result: JsonObject): void {
    const request = this.sent.filter((message) => message.method === Method.followUpAnswer)[index]!;
    this.emit?.({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) });
  }

  activeAnswer(sessionId: string, revision: number, toolCallId: string, answer: string): void {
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
                followUpDeliveryId: this.batchId,
                followUpRevision: revision,
                followUpActiveAnswers: [{ toolCallId, answer }],
              },
            },
          },
        },
      }),
    });
  }

  resolveReceipt(index: number, status: "ready" | "claimed" | "finished"): void {
    const request = this.sent.filter((message) => message.method === Method.queuedPromptReceipt)[index]!;
    this.emit?.({
      type: "line",
      line: JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { status } }),
    });
  }

  lateQuestion(sessionId: string, deliveryId?: string): void {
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
          _meta: {
            rustcode: {
              kind: "question",
              version: 2,
              ...(deliveryId ? { followUpDeliveryId: deliveryId } : {}),
            },
          },
        },
      }),
    });
  }

  override send(line: string): void {
    const message = JSON.parse(line) as JsonObject;
    this.sent.push(message);
    if ("result" in message) this.onResponse?.(message);
    if (message.method === Method.followUpAnswer) return;
    if (message.method === Method.queuedPromptReceipt) {
      this.onReceipt?.();
      if (this.receiptMode === "manual") return;
      const status = this.receiptMode;
      queueMicrotask(() =>
        this.emit?.({
          type: "line",
          line: JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { status } }),
        }),
      );
      return;
    }
    if (message.method === Method.sessionPrompt) {
      const params = message.params as JsonObject | undefined;
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : "";
      this.onPrompt?.(sessionId);
      queueMicrotask(() =>
        this.emit?.({
          type: "line",
          line: JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            ...(this.promptError ? { error: this.promptError } : { result: { stopReason: "end_turn" } }),
          }),
        }),
      );
      return;
    }
    super.send(line);
  }
}

async function stateReached(predicate: () => boolean): Promise<void> {
  if (predicate()) return;
  await new Promise<void>((resolve) => {
    const unsubscribe = useApp.subscribe(() => {
      if (predicate()) {
        unsubscribe();
        resolve();
      }
    });
  });
}

async function readyThread(transport: RecordingTransport): Promise<string> {
  await connect(transport);
  await stateReached(
    () => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0,
  );
  const id = useApp.getState().sessions[0]!.id;
  selectThread(id);
  await stateReached(() => useApp.getState().threads[id]?.load.phase === "loaded");
  return id;
}

test("repeated submissions of a live question send and display only the first answer", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.lateQuestion(id);
  await stateReached(() => useApp.getState().threads[id]?.permissions[0]?.rpcId === 501);
  const question = useApp.getState().threads[id]!.permissions[0]!;
  const choice = { options: [], text: "Use SQLite", attachments: [] };
  expect(answerQuestion(question, choice)).toBe(true);
  const repeated = answerQuestion(question, choice);
  answerPermission(question, null);
  expect(transport.sent.filter((message) => message.id === 501 && "result" in message)).toHaveLength(1);
  expect(useApp.getState().threads[id]?.items.filter((item) => item.kind === "question")).toMatchObject([
    { answer: "Use SQLite" },
  ]);
  expect(repeated).toBe(false);
});

test("a blocking request comes before a background question without losing it", async () => {
  const transport = new RecordingTransport(() => {});
  const id = await readyThread(transport);
  const thread = useApp.getState().threads[id]!;
  const background = sampleQuestion(id);
  useApp.setState((s) => ({ threads: { ...s.threads, [id]: { ...thread, permissions: [background] } } }));
  transport.lateQuestion(id);
  await stateReached(() => useApp.getState().threads[id]?.permissions.length === 2);
  expect(useApp.getState().threads[id]?.permissions.map((p) => p.rpcId)).toEqual([501, background.rpcId]);
});

test("a live question keeps its draft when the turn delivers the follow-up batch", async () => {
  const transport = new RecordingTransport((sessionId) => {
    const live = { ...sampleQuestion(sessionId), toolCallId: "question:m_batch:0" };
    updateThread(sessionId, (thread) => ({ ...thread, permissions: [live] }));
    saveQuestionDraft(live, {
      text: "Local cache",
      ticked: ["question_option_1"],
      attachments: [{ id: "file", kind: "file", name: "schema.sql" }],
    });
    transport.batch(sessionId);
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  const first = useApp.getState().threads[id]!.followUpQuestion!;
  expect(questionDraft(first)).toEqual({
    text: "Local cache",
    ticked: ["question_option_1"],
    attachments: [{ id: "file", kind: "file", name: "schema.sql" }],
  });
  expect(answerQuestion(first, { options: [], text: "SQLite", attachments: [] })).toBe(true);
  expect(questionDraft(first).text).toBe("");
});

test("a follow-up batch asks each question in order and sends one combined prompt", async () => {
  let count = 0;
  let sent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    if (++count === 1) transport.batch(sessionId);
    else sent();
  });
  const id = await readyThread(transport);
  expect(await runPrompt(id, "continue")).toBe("completed");
  const first = useApp.getState().threads[id]!.followUpQuestion!;
  expect(first.question?.text).toBe("Database?");
  expect(first.options.map((option) => option.name)).toEqual(["Postgres", "SQLite"]);
  expect(answerQuestion(first, { options: [first.options[1]!], text: "", attachments: [] })).toBe(true);
  expect(answerQuestion(first, { options: [first.options[0]!], text: "", attachments: [] })).toBe(false);
  const second = useApp.getState().threads[id]!.followUpQuestion!;
  expect(second.question?.text).toBe("Tests?");
  expect(second.options.map((option) => option.name)).toEqual(["Yes", "No"]);
  expect(count).toBe(1);
  expect(answerQuestion(second, { options: [second.options[0]!], text: "", attachments: [] })).toBe(true);
  await nextPrompt;
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(2);
  const blocks = (prompts[1]!.params as JsonObject).prompt as { text?: string }[];
  expect(blocks[0]?.text).toBe("Database? [database]: SQLite\nTests? [tests]: Yes");
});

test("a follow-up batch keeps each attached answer with its question", async () => {
  let count = 0;
  let sent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    if (++count === 1) transport.batch(sessionId);
    else sent();
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  const first = useApp.getState().threads[id]!.followUpQuestion!;
  expect(
    answerQuestion(first, {
      options: [],
      text: "",
      attachments: [
        { id: "paste", kind: "text", text: "first paste", at: 0 },
        { id: "file1", kind: "file", name: "same.txt", text: "first file" },
        { id: "image1", kind: "image", name: "schema.png", mimeType: "image/png", data: "Zmlyc3Q=" },
      ],
    }),
  ).toBe(true);
  const second = useApp.getState().threads[id]!.followUpQuestion!;
  expect(
    answerQuestion(second, {
      options: [second.options[0]!],
      text: "",
      attachments: [
        { id: "file2", kind: "file", name: "same.txt", text: "second file" },
        { id: "image2", kind: "image", name: "tests.png", mimeType: "image/png", data: "c2Vjb25k" },
      ],
    }),
  ).toBe(true);
  await nextPrompt;
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(2);
  const blocks = (prompts[1]!.params as JsonObject).prompt as {
    type: string;
    text?: string;
    data?: string;
  }[];
  expect(blocks[0]?.text).toBe(
    "Database? [database]: Pasted text:\nfirst paste\nAttached file `same.txt`:\nfirst file\nAttached image 1: schema.png\n" +
      "Tests? [tests]: Yes\nAttached file `same.txt`:\nsecond file\nAttached image 2: tests.png",
  );
  expect(blocks.filter((block) => block.type === "image").map((block) => block.data)).toEqual([
    "Zmlyc3Q=",
    "c2Vjb25k",
  ]);
});

test("queued prompts wait until a follow-up batch is answered", async () => {
  let count = 0;
  let sent!: () => void;
  const allPrompts = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    count++;
    if (count === 1) {
      updateThread(sessionId, (thread) => ({
        ...thread,
        queue: [
          { id: "queued-before-question", text: "A queued message", extras: { links: [], attachments: [] } },
        ],
      }));
      transport.batch(sessionId);
    } else if (count === 3) sent();
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  expect(count).toBe(1);
  const first = useApp.getState().threads[id]!.followUpQuestion!;
  expect(first.question?.text).toBe("Database?");
  expect(answerQuestion(first, { options: [first.options[1]!], text: "", attachments: [] })).toBe(true);
  const second = useApp.getState().threads[id]!.followUpQuestion!;
  expect(answerQuestion(second, { options: [second.options[0]!], text: "", attachments: [] })).toBe(true);
  await allPrompts;
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(3);
  expect(
    prompts.map((message) => ((message.params as JsonObject).prompt as { text?: string }[])[0]?.text),
  ).toEqual(["continue", "A queued message", "Database? [database]: SQLite\nTests? [tests]: Yes"]);
});

test("dismissing a follow-up lets a queued prompt continue", async () => {
  let count = 0;
  let sent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    if (++count === 1) {
      updateThread(sessionId, (thread) => ({
        ...thread,
        queue: [
          { id: "queued-before-dismissal", text: "A queued message", extras: { links: [], attachments: [] } },
        ],
      }));
      transport.batch(sessionId);
    } else sent();
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  expect(count).toBe(1);
  const question = useApp.getState().threads[id]!.followUpQuestion!;
  answerPermission(question, null);
  await nextPrompt;
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(2);
  expect(((prompts[1]!.params as JsonObject).prompt as { text?: string }[])[0]?.text).toBe(
    "A queued message",
  );
});

test("requested compaction waits for a follow-up to be dismissed", async () => {
  let count = 0;
  let sent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    if (++count === 1) transport.batch(sessionId);
    else sent();
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  expect(requestCompaction(id, false)).toBe(true);
  await runRequestedCompaction(id);
  expect(count).toBe(1);
  const question = useApp.getState().threads[id]!.followUpQuestion!;
  expect(question.question?.text).toBe("Database?");
  answerPermission(question, null);
  await nextPrompt;
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(2);
  expect(((prompts[1]!.params as JsonObject).prompt as { text?: string }[])[0]?.text).toBe("/compact");
});

test("a follow-up uses the batch's stable receipt when the server supports it", async () => {
  let count = 0;
  let sent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    if (++count === 1) transport.batch(sessionId, ["SQLite", null]);
    else sent();
  });
  const id = await readyThread(transport);
  configureQueuedPromptReceipts(connectionForThread(id)!, {
    agentCapabilities: { _meta: { rustcode: { queuedPromptReceipts: 1 } } },
  });
  await runPrompt(id, "continue");
  const question = useApp.getState().threads[id]!.followUpQuestion!;
  expect(answerQuestion(question, { options: [question.options[0]!], text: "", attachments: [] })).toBe(true);
  await nextPrompt;
  const receipt = transport.sent.find((message) => message.method === Method.queuedPromptReceipt);
  expect(receipt).toBeDefined();
  expect((receipt!.params as JsonObject).deliveryId).toBe(transport.batchId);
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  const metadata = (prompts[1]!.params as JsonObject)._meta as {
    rustcode: { queuedPromptDeliveryId: string };
  };
  expect(metadata.rustcode.queuedPromptDeliveryId).toBe(transport.batchId);
});

test("an answer submitted before completion is retained once when the batch arrives", async () => {
  let count = 0;
  let sent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    if (++count > 1) {
      sent();
      return;
    }
    const first = { ...sampleQuestion(sessionId, 99), toolCallId: "question:m_batch:0" };
    updateThread(sessionId, (thread) => ({ ...thread, permissions: [first] }));
    expect(answerQuestion(first, { options: [first.options[0]!], text: "", attachments: [] })).toBe(true);
    transport.batch(sessionId, [null, "Yes"]);
    transport.batch(sessionId, [null, "Yes"]);
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  await nextPrompt;
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(2);
  const blocks = (prompts[1]!.params as JsonObject).prompt as { text?: string }[];
  expect(blocks[0]?.text).toBe("Database? [database]: Load roles and check picker\nTests? [tests]: Yes");
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
  expect(transport.sent.filter((message) => message.id === 99 && "result" in message)).toHaveLength(1);
});

test("a batch already answered on another client is delivered once after completion", async () => {
  let count = 0;
  const transport = new RecordingTransport((sessionId) => {
    if (++count === 1) {
      transport.batch(sessionId, ["SQLite", "Yes"]);
      transport.batch(sessionId, ["SQLite", "Yes"]);
    }
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(2);
  const blocks = (prompts[1]!.params as JsonObject).prompt as { text?: string }[];
  expect(blocks[0]?.text).toBe("Database? [database]: SQLite\nTests? [tests]: Yes");
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
});

test("a competing follow-up claim keeps the other window's turn and one answer", async () => {
  const transport = new RecordingTransport((sessionId) => {
    transport.resolveBatch(sessionId, 2, "claimed");
    updateThread(sessionId, (t) => ({
      ...t,
      enginePhase: { startedAt: 42 },
      items: [...t.items, { id: "peer", kind: "user", text: "SQLite" }],
    }));
  });
  const id = await readyThread(transport);
  transport.promptError = {
    code: -32602,
    message: "Invalid params",
    data: { code: "follow_up_already_claimed", deliveryId: transport.batchId },
  };
  const dispatch = { id: transport.batchId, text: "SQLite", followUpDelivery: true, dispatchPending: true };
  const outcome = await runPrompt(id, dispatch.text, undefined, { queueDelivery: dispatch, queued: true });
  const thread = useApp.getState().threads[id]!;
  expect(outcome).toBe("skipped");
  expect(thread.turn).toMatchObject({ kind: "rejoined", startedAt: 42 });
  expect(thread.items.filter((item) => item.kind === "user" && item.text === "SQLite")).toEqual([
    { id: "peer", kind: "user", text: "SQLite" },
  ]);
  expect(thread.queueDispatch).toBeUndefined();
  expect(thread.queue).toEqual([]);
  expect(thread.error).toBeUndefined();
});

test("another client's claimed follow-up clears its duplicate and releases the queue", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  configureQueuedPromptReceipts(connectionForThread(id)!, {
    agentCapabilities: { _meta: { rustcode: { queuedPromptReceipts: 1 } } },
  });
  transport.receiptMode = "claimed";
  transport.batch(id, ["SQLite", "Yes"], 1);
  await stateReached(() => useApp.getState().threads[id]?.followUpReceiptHold === transport.batchId);
  updateThread(id, (thread) => ({
    ...thread,
    queue: [...thread.queue, { id: "later", text: "later message" }],
  }));
  transport.receiptMode = "ready";
  transport.resolveBatch(id, 2, "finished");
  await stateReached(() => transport.sent.some((message) => message.method === Method.sessionPrompt));
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(1);
  expect(((prompts[0]!.params as JsonObject).prompt as { text?: string }[])[0]?.text).toBe("later message");
  expect(useApp.getState().threads[id]?.queue.some((item) => item.id === transport.batchId)).toBe(false);
  expect(useApp.getState().threads[id]?.followUpReceiptHold).toBeUndefined();
});

test("an active answer from another client settles the card and rejects late delivery", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  const question = {
    ...sampleQuestion(id, 99),
    toolCallId: "question:m_async:0",
    followUpDeliveryId: transport.batchId,
  };
  updateThread(id, (thread) => ({ ...thread, permissions: [question] }));
  transport.activeAnswer(id, 1, question.toolCallId, "One");
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 1);
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
  expect(useApp.getState().threads[id]?.items.filter((item) => item.kind === "question")).toMatchObject([
    { answer: "One" },
  ]);
  expect(transport.sent.find((message) => message.id === 99)?.result).toEqual(permissionCancelled);
  const late = Promise.withResolvers<void>();
  transport.onResponse = (message) => {
    if (message.id === 501) late.resolve();
  };
  transport.activeAnswer(id, 1, question.toolCallId, "One");
  transport.lateQuestion(id);
  await late.promise;
  expect(useApp.getState().threads[id]?.items.filter((item) => item.kind === "question")).toHaveLength(1);
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
});

test("a dismissed batch rejects a permission delivered after its resolution", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.resolveBatch(id, 1);
  await stateReached(() => useApp.getState().threads[id]?.followUpResolvedDeliveryId === transport.batchId);
  const late = Promise.withResolvers<void>();
  transport.onResponse = (message) => {
    if (message.id === 501) late.resolve();
  };
  transport.lateQuestion(id, transport.batchId);
  await late.promise;
  expect(transport.sent.find((message) => message.id === 501)?.result).toEqual(permissionCancelled);
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
});

test("another batch's resolution does not close the current question", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.batch(id, [null, null], 1);
  await stateReached(() => useApp.getState().threads[id]?.followUpQuestion !== undefined);
  transport.resolveBatch(id, 2, "finished", "earlier-delivery");
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 2);
  expect(useApp.getState().threads[id]?.followUpQuestion?.question?.text).toBe("Database?");
  expect(useApp.getState().threads[id]?.followUpDeliveryId).toBe(transport.batchId);
});

test("unanswered batches remain in order across updates and another client's resolution", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.batch(id, [null, null], 1);
  transport.batch(id, [null, null], 1, "later-delivery");
  await stateReached(() => useApp.getState().threads[id]?.followUpBacklog?.length === 1);
  expect(useApp.getState().threads[id]?.followUpDeliveryId).toBe(transport.batchId);
  transport.batch(id, ["SQLite", null], 2, "later-delivery");
  await stateReached(() => useApp.getState().threads[id]?.followUpRevisions?.["later-delivery"] === 2);
  expect(useApp.getState().threads[id]?.followUpDeliveryId).toBe(transport.batchId);
  transport.resolveBatch(id, 2, "dismissed", transport.batchId);
  await stateReached(() => useApp.getState().threads[id]?.followUpDeliveryId === "later-delivery");
  const thread = useApp.getState().threads[id]!;
  expect(thread.followUpQuestion?.question?.text).toBe("Tests?");
  expect(thread.followUpBatch?.[0]?.answer?.text).toBe("SQLite");
  expect(thread.followUpBacklog).toEqual([]);
});

test("a stored follow-up survives another turn starting and being cancelled", () => {
  const id = "stored-follow-up";
  const request = { ...sampleQuestion(id), followUpDeliveryId: "saved-delivery" };
  const idle = {
    ...finishLoad(emptyThread(id, "/")),
    followUpQuestion: request,
    followUpBatch: [{ id: "q1", request }],
    followUpDeliveryId: "saved-delivery",
  };
  const running = beginTurn(idle, "another message");
  expect(running.followUpQuestion).toEqual(request);
  const cancelled = finishTurn(running, "cancelled");
  expect(cancelled.followUpQuestion).toEqual(request);
  expect(cancelled.followUpBatch).toEqual(idle.followUpBatch);
});

test("an earlier answered batch does not replace a later unanswered question", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.batch(id, [null, null], 4);
  await stateReached(() => useApp.getState().threads[id]?.followUpQuestion !== undefined);

  transport.batch(id, ["SQLite", "Yes"], 2, "earlier-delivery");
  await stateReached(
    () => !!useApp.getState().threads[id]?.queue.some((entry) => entry.id === "earlier-delivery"),
  );
  expect(useApp.getState().threads[id]?.followUpDeliveryId).toBe(transport.batchId);
  expect(useApp.getState().threads[id]?.followUpQuestion?.question?.text).toBe("Database?");
  transport.resolveBatch(id, 3, "finished", "earlier-delivery");
  await stateReached(
    () => !!useApp.getState().threads[id]?.followUpResolvedDeliveryIds?.includes("earlier-delivery"),
  );
  expect(useApp.getState().threads[id]?.followUpQuestion?.question?.text).toBe("Database?");
  expect(useApp.getState().threads[id]?.queue.some((entry) => entry.id === "earlier-delivery")).toBe(false);
});

test("an interrupted answer waits for an explicit decision before sending again", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.recovery(id, 1);
  await stateReached(() => useApp.getState().threads[id]?.followUpQuestion !== undefined);
  const request = useApp.getState().threads[id]!.followUpQuestion!;
  expect(request.question?.text).toContain("Database? [database]: SQLite");
  expect(transport.sent.filter((message) => message.method === Method.sessionPrompt)).toHaveLength(0);

  answerPermission(request, request.options[0]!);
  await stateReached(() => transport.sent.some((message) => message.method === Method.followUpAnswer));
  expect(transport.sent.filter((message) => message.method === Method.sessionPrompt)).toHaveLength(0);
  transport.resolveAnswer(0, { result: "accepted" });
  transport.batch(id, ["SQLite", "Yes"], 2);
  await stateReached(() => transport.sent.some((message) => message.method === Method.sessionPrompt));
  expect(transport.sent.filter((message) => message.method === Method.sessionPrompt)).toHaveLength(1);
});

test("retrying an interrupted claimed delivery uses its replacement identity", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.recovery(id, 1);
  await stateReached(() => useApp.getState().threads[id]?.followUpQuestion !== undefined);
  const request = useApp.getState().threads[id]!.followUpQuestion!;
  answerPermission(request, request.options[0]!);
  await stateReached(() => transport.sent.some((message) => message.method === Method.followUpAnswer));
  transport.resolveAnswer(0, { result: "accepted" });
  transport.batch(id, ["SQLite", "Yes"], 2, "replacement-delivery", [transport.batchId]);
  await stateReached(() => transport.sent.some((message) => message.method === Method.sessionPrompt));
  expect(useApp.getState().threads[id]?.followUpResolvedDeliveryIds).toContain(transport.batchId);
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
  expect(transport.sent.filter((message) => message.method === Method.sessionPrompt)).toHaveLength(1);
});

test("later resolutions do not revive an older resolved question", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.resolveBatch(id, 1, "dismissed", "earlier-delivery");
  transport.resolveBatch(id, 1, "dismissed");
  await stateReached(() => (useApp.getState().threads[id]?.followUpResolvedDeliveryIds?.length ?? 0) === 2);
  const late = Promise.withResolvers<void>();
  transport.onResponse = (message) => {
    if (message.id === 501) late.resolve();
  };
  transport.lateQuestion(id, "earlier-delivery");
  await late.promise;
  expect(transport.sent.find((message) => message.id === 501)?.result).toEqual(permissionCancelled);
  expect(useApp.getState().threads[id]?.permissions).toEqual([]);
});

test("another client resolving before the receipt reply does not hold the next message", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  configureQueuedPromptReceipts(connectionForThread(id)!, {
    agentCapabilities: { _meta: { rustcode: { queuedPromptReceipts: 1 } } },
  });
  let receiptArrived!: () => void;
  const receipt = new Promise<void>((resolve) => {
    receiptArrived = resolve;
  });
  transport.receiptMode = "manual";
  transport.onReceipt = receiptArrived;
  transport.batch(id, ["SQLite", "Yes"], 1);
  await receipt;
  updateThread(id, (thread) => ({
    ...thread,
    queue: [...thread.queue, { id: "later", text: "later message" }],
  }));
  transport.resolveBatch(id, 2, "finished");
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 2);
  transport.receiptMode = "ready";
  transport.resolveReceipt(0, "claimed");
  await stateReached(() => transport.sent.some((message) => message.method === Method.sessionPrompt));
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(1);
  expect(((prompts[0]!.params as JsonObject).prompt as { text?: string }[])[0]?.text).toBe("later message");
  expect(useApp.getState().threads[id]?.queueHeld).toBeUndefined();
});

test("a batch resumes at its first unanswered question and retains the earlier answer", async () => {
  let count = 0;
  let sent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const transport = new RecordingTransport((sessionId) => {
    if (++count === 1) transport.batch(sessionId, ["SQLite", null]);
    else sent();
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  const question = useApp.getState().threads[id]!.followUpQuestion!;
  expect(question.question?.text).toBe("Tests?");
  expect(answerQuestion(question, { options: [question.options[1]!], text: "", attachments: [] })).toBe(true);
  await nextPrompt;
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(2);
  const blocks = (prompts[1]!.params as JsonObject).prompt as { text?: string }[];
  expect(blocks[0]?.text).toBe("Database? [database]: SQLite\nTests? [tests]: No");
});

test("dismissing an active question before its batch arrives does not reopen it", async () => {
  const transport = new RecordingTransport((sessionId) => {
    const first = { ...sampleQuestion(sessionId, 99), toolCallId: "question:m_batch:0" };
    updateThread(sessionId, (thread) => ({ ...thread, permissions: [first] }));
    answerPermission(first, first.options.find((option) => option.kind === "reject_once")!);
    transport.batch(sessionId);
  });
  const id = await readyThread(transport);
  await runPrompt(id, "continue");
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
  expect(useApp.getState().threads[id]?.followUpBatch).toBeUndefined();
  expect(transport.sent.filter((message) => message.method === Method.sessionPrompt)).toHaveLength(1);
  expect(transport.sent.filter((message) => message.id === 99 && "result" in message)).toHaveLength(1);
});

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
  expect(answerQuestion(thread!.followUpQuestion!, { options: [], text: "Again", attachments: [] })).toBe(
    false,
  );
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
  expect(useApp.getState().threads[id]?.followUpQuestion?.asyncFollowUp).toBe(true);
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

test("a completed foreground turn leaves a background permission answerable", () => {
  const id = "background-question";
  const question = { ...sampleQuestion(id), asyncFollowUp: false };
  const base = beginTurn(finishLoad(emptyThread(id, "/")), "hi");
  const finished = finishTurn({ ...base, waiting: 1, permissions: [question] }, "completed");
  expect(finished.permissions).toEqual([question]);
  expect(finished.followUpQuestion).toBeUndefined();
});

test("finishing a prompt does not cancel a background question", async () => {
  let targetId = "";
  let injected = false;
  const transport = new RecordingTransport((sessionId) => {
    if (injected || !targetId || sessionId !== targetId) return;
    injected = true;
    const request = { ...sampleQuestion(targetId, 101), asyncFollowUp: false };
    updateThread(targetId, (thread) => ({ ...thread, waiting: 1, permissions: [request] }));
  });
  await connect(transport);
  await until(() => useApp.getState().engine.phase === "ready" && useApp.getState().sessions.length > 0);
  targetId = useApp.getState().sessions[0]!.id;
  selectThread(targetId);
  await until(() => useApp.getState().threads[targetId]?.load.phase === "loaded");
  expect(await runPrompt(targetId, "continue")).toBe("completed");
  expect(transport.sent.some((message) => message.id === 101 && "result" in message)).toBe(false);
  expect(useApp.getState().threads[targetId]?.permissions.map((request) => request.rpcId)).toEqual([101]);
  expect(useApp.getState().threads[targetId]?.followUpQuestion).toBeUndefined();
});

test("a follow-up received before a disconnect survives rejoining the turn", () => {
  const id = "rejoining-question";
  const request = sampleQuestion(id);
  const answer = { text: "One", attachments: [] };
  const running = {
    ...beginTurn(finishLoad(emptyThread(id, "/")), "hi"),
    followUpQuestion: request,
    followUpBatch: [{ id: "q1", request }],
    followUpDeliveryId: "question-delivery",
    questionAnswers: { earlier: answer },
  };
  const disconnected = disconnectTurn(running, "other computer");
  expect(disconnected.followUpQuestion).toEqual(request);
  expect(disconnected.followUpBatch).toEqual(running.followUpBatch);
  expect(disconnected.followUpDeliveryId).toBe("question-delivery");
  expect(disconnected.questionAnswers).toEqual({ earlier: answer });
  const rejoined = rejoinTurn({ ...disconnected, enginePhase: { startedAt: 1 } });
  expect(rejoined.followUpQuestion).toEqual(request);
  expect(rejoined.followUpBatch).toEqual(running.followUpBatch);
  expect(rejoined.questionAnswers).toEqual({ earlier: answer });
});

test("a fresh load resumes the first unanswered question and ignores older snapshots", async () => {
  const transport = new RecordingTransport();
  const id = await readyThread(transport);
  transport.batch(id, ["SQLite", null], 8);
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 8);
  expect(useApp.getState().threads[id]?.followUpQuestion?.question?.text).toBe("Tests?");
  expect(useApp.getState().threads[id]?.followUpBatch?.[0]?.answer?.text).toBe("SQLite");
  const pending = useApp.getState().threads[id]!.followUpQuestion!;

  transport.batch(id, [null, null], 7);
  transport.resolveBatch(id, 9);
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 9);
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
  expect(answerQuestion(pending, { options: [pending.options[0]!], text: "", attachments: [] })).toBe(false);
  expect(transport.sent.some((message) => message.method === Method.followUpAnswer)).toBe(false);
  transport.batch(id, [null, null], 8);
  transport.resolveBatch(id, 10);
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 10);
  expect(useApp.getState().threads[id]?.followUpQuestion).toBeUndefined();
});

test("stored answers wait for the owner and send a batch only once", async () => {
  let promptSent!: () => void;
  const nextPrompt = new Promise<void>((resolve) => {
    promptSent = resolve;
  });
  const transport = new RecordingTransport(() => promptSent());
  const id = await readyThread(transport);
  transport.batch(id, [null, null], 1);
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 1);
  const first = useApp.getState().threads[id]!.followUpQuestion!;
  expect(answerQuestion(first, { options: [first.options[1]!], text: "", attachments: [] })).toBe(true);
  expect(answerQuestion(first, { options: [first.options[0]!], text: "", attachments: [] })).toBe(false);
  expect(useApp.getState().threads[id]?.followUpQuestion?.question?.text).toBe("Database?");
  const sent = transport.sent.find((message) => message.method === Method.followUpAnswer)!;
  expect((sent.params as JsonObject).toolCallId).toBe("question:m_batch:0");

  transport.batch(id, ["SQLite", null], 2);
  transport.resolveAnswer(0, { result: "accepted", phase: "follow_up" });
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 2);
  const second = useApp.getState().threads[id]!.followUpQuestion!;
  expect(second.question?.text).toBe("Tests?");
  expect(answerQuestion(second, { options: [second.options[0]!], text: "", attachments: [] })).toBe(true);
  transport.batch(id, ["SQLite", "Yes"], 3);
  transport.resolveAnswer(1, { result: "accepted", phase: "follow_up" });
  await nextPrompt;
  transport.batch(id, ["SQLite", "Yes"], 3);
  transport.resolveBatch(id, 4);
  await stateReached(() => useApp.getState().threads[id]?.followUpRevision === 4);
  const prompts = transport.sent.filter((message) => message.method === Method.sessionPrompt);
  expect(prompts).toHaveLength(1);
  const blocks = (prompts[0]!.params as JsonObject).prompt as { text?: string }[];
  expect(blocks[0]?.text).toBe("Database? [database]: SQLite\nTests? [tests]: Yes");
});
