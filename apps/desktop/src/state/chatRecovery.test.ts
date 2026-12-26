import { afterEach, expect, test } from "bun:test";
import type { JsonObject } from "../acp/jsonrpc";
import { MockTransport } from "../acp/mock";
import { Method, parseSessionUpdate } from "../acp/types";
import { commandSubmission } from "./compose";
import { composerText, setComposerText } from "./composerInsert";
import {
  answerPermission,
  cancelEdit,
  commandsFor,
  connect,
  editMessage,
  resetForTests,
  retryMessage,
  retryThread,
  setProjectCwd,
  submit,
  submitEdit,
  updateThread,
  useApp,
} from "./store";
import { selected, until } from "./store.testkit";
import { applyUpdate, beginTurn, emptyThread, finishTurn, turnCompletion } from "./thread";
import { canRewind } from "./threadActions";

afterEach(() => resetForTests());

class Capture extends MockTransport {
  prompts: unknown[] = [];
  rewinds = 0;
  override send(line: string) {
    const { method, params } = JSON.parse(line);
    if (method === Method.sessionPrompt) this.prompts.push(params.prompt);
    if (method === Method.rewind) this.rewinds++;
    super.send(line);
  }
}

async function start(rewind: boolean) {
  resetForTests();
  const transport = new Capture({ delayMs: 0 });
  await connect(transport);
  await until(() => useApp.getState().engine.phase === "ready");
  setProjectCwd("/tmp/project");
  useApp.setState((s) => ({ agent: { ...s.agent!, rewind } }));
  return transport;
}

const image = { kind: "image" as const, id: "i", name: "a.png", mimeType: "image/png", data: "YQ==" };

test("bare draft actions leave private files and links out of setup and reports", async () => {
  const transport = await start(true);
  const extras = {
    links: ["https://private.example"],
    attachments: [{ kind: "file" as const, id: "f", name: "private.txt", text: "secret" }],
  };
  useApp.setState({ extras: { new: extras } });
  await submit("/copy", extras);
  expect(selected()).toBeUndefined();
  await submit(" /status ", extras);
  await until(() => !!useApp.getState().report);
  expect(useApp.getState().extras.new).toBe(extras);
  const command = commandsFor(useApp.getState(), selected()!.id).find((c) => c.name === "/context")!;
  useApp.setState({ report: null });
  await submit("", { ...extras, command });
  await until(() => !!useApp.getState().report);
  expect(transport.prompts).toEqual([
    [{ type: "text", text: "/status" }],
    [{ type: "text", text: "/context" }],
  ]);
  await submit("/status details", extras);
  await until(() => transport.prompts.length === 3);
  expect(JSON.stringify(transport.prompts[2])).toContain("secret");
});

test("a rejected rewind keeps the edit and its attachments", async () => {
  const transport = await start(true);
  await submit("fail this turn");
  await until(() => !!selected()?.error);
  const { id } = selected()!;
  updateThread(id, (t) => ({
    ...t,
    items: [
      ...t.items,
      {
        kind: "user",
        id: "missing",
        text: "edited",
        attachments: [{ kind: "file", name: "sent", text: "body" }],
      },
    ],
  }));
  editMessage(id, "missing");
  const edit = useApp.getState().editing[id];
  expect(edit?.extras.attachments[0]).toMatchObject({ name: "sent", text: "body" });
  expect(await submitEdit(id)).toBe(false);
  expect(transport.rewinds).toBe(1);
  expect(transport.prompts).toHaveLength(1);
  expect(useApp.getState().editing[id]).toBe(edit);
});

test("editing a message with report arguments sends the full text and attachment", async () => {
  const transport = await start(true);
  await submit("fail this turn");
  await until(() => !!selected()?.error);
  const { id, items } = selected()!;
  editMessage(id, items.find((item) => item.kind === "user")!.id);
  const extras = { links: [], attachments: [image] };
  const edit = { ...useApp.getState().editing[id]!, text: "/status details", extras };
  useApp.setState({ editing: { [id]: edit } });
  expect(await submitEdit(id)).toBe(true);
  await until(() => transport.prompts.length === 2);
  expect(transport.rewinds).toBe(1);
  expect(JSON.stringify(transport.prompts[1])).toContain(edit.text);
  expect(JSON.stringify(transport.prompts[1])).toContain(image.data);
});

for (const mode of ["typed", "picker", "token", "busy"]) {
  test(`a ${mode} report leaves the sent edit and private extras intact`, async () => {
    const transport = await start(true);
    await submit("fail this turn");
    await until(() => !!selected()?.error);
    const { id, items } = selected()!;
    const name = mode === "typed" ? "/status" : "/context";
    const command = commandsFor(useApp.getState(), id).find((c) => c.name === name && c.report)!;
    editMessage(id, items.find((item) => item.kind === "user")!.id);
    const extras = {
      links: ["https://private.example"],
      attachments: [{ kind: "file" as const, id: "f", name: "private.txt", text: "secret" }],
    };
    const message =
      mode === "picker"
        ? commandSubmission(command, extras)
        : mode === "token"
          ? { text: "private", extras: { ...extras, command } }
          : { text: name, extras };
    const edit = { ...useApp.getState().editing[id]!, ...message };
    useApp.setState({ editing: { [id]: edit }, drafts: { [id]: "draft" } });
    if (mode === "busy") updateThread(id, (t) => beginTurn(t, "scheduled"));
    expect(await submitEdit(id)).toBe(mode !== "busy");
    if (mode !== "busy") {
      await until(() => !!useApp.getState().report);
      expect(transport.prompts[1]).toEqual([{ type: "text", text: name }]);
    }
    expect(transport.prompts).toHaveLength(mode === "busy" ? 1 : 2);
    expect(transport.rewinds).toBe(0);
    expect(selected()!.queue).toHaveLength(0);
    expect(useApp.getState().editing[id]).toBe(edit);
    expect(useApp.getState().drafts[id]).toBe("draft");
  });
}

test("local actions keep attached edits out of rewind and submission", async () => {
  const transport = await start(true);
  await submit("fail this turn");
  await until(() => !!selected()?.error);
  const { id, items } = selected()!;
  editMessage(id, items.find((item) => item.kind === "user")!.id);
  const edit = useApp.getState().editing[id]!;
  const extras = { links: [], attachments: [image] };
  useApp.setState({ editing: { [id]: { ...edit, text: "/model", extras } } });
  expect(await submitEdit(id)).toBe(true);
  expect(useApp.getState().modelPickerAsk).toEqual({ toggle: false });
  expect(useApp.getState().editing[id]).toMatchObject({ text: "", extras });
  const command = {
    name: "/model",
    description: "",
    action: "model_picker",
    report: false,
    takesArguments: false,
  };
  useApp.setState({ editing: { [id]: { ...edit, extras: { ...extras, command } } }, modelPickerAsk: null });
  expect(await submitEdit(id)).toBe(true);
  expect(useApp.getState().modelPickerAsk).toEqual({ toggle: false });
  const kept = useApp.getState().editing[id]!;
  expect(kept.text).toBe(edit.text);
  expect(kept.extras.command).toBeUndefined();
  updateThread(id, (t) => beginTurn(t, "scheduled"));
  expect(await submitEdit(id)).toBe(false);
  expect(useApp.getState().editing[id]).toBe(kept);
  expect(transport.rewinds).toBe(0);
  expect(transport.prompts).toHaveLength(1);
});

for (const rewind of [true, false]) {
  test(`sent edits isolate the draft and send once with rewind=${rewind}`, async () => {
    const transport = await start(rewind);
    await submit("fail this turn", { links: [], attachments: [image] });
    await until(() => !!selected()?.error);
    const { id, items } = selected()!;
    const item = items.find((i) => i.kind === "user")!;
    const extras = {
      links: [],
      attachments: [{ kind: "file" as const, id: "draft", name: "private", text: "secret" }],
    };
    useApp.setState({ drafts: { [id]: "later" }, extras: { [id]: extras } });
    editMessage(id, item.id);
    expect(composerText(useApp.getState())).toBe(item.text);
    setComposerText(id, "");
    expect(composerText(useApp.getState())).toBe("");
    useApp.setState({ queuedEdits: { [id]: { queuedId: "q", text: "queued", extras } } });
    expect(composerText(useApp.getState())).toBe("queued");
    setComposerText(id, "changed");
    expect(useApp.getState().queuedEdits[id]?.text).toBe("changed");
    useApp.setState({ queuedEdits: {} });
    expect(composerText(useApp.getState())).toBe("");
    cancelEdit(id);
    expect(useApp.getState().drafts[id]).toBe("later");
    expect(useApp.getState().extras[id]).toBe(extras);
    editMessage(id, item.id);
    const edit = useApp.getState().editing[id]!;
    const sending = submitEdit(id);
    const duplicate = submitEdit(id);
    useApp.setState({ editing: { [id]: { ...edit, text: "more typing" } }, selectedId: null });
    expect(await sending).toBe(true);
    expect(await duplicate).toBe(false);
    await until(() => transport.prompts.length === 2);
    expect(transport.prompts[1]).toEqual(transport.prompts[0]);
    expect(transport.rewinds).toBe(Number(rewind));
    expect(useApp.getState().editing[id]?.text).toBe("more typing");
    expect(useApp.getState().editing[id]?.original).toBeUndefined();
    expect(useApp.getState().extras[id]).toBe(extras);
  });

  test(`retry preserves the original blocks once with rewind=${rewind}`, async () => {
    const transport = await start(rewind);
    await submit("fail this turn", {
      links: [],
      attachments: [
        image,
        { kind: "file", id: "f", name: "a.txt", text: "total 46" },
        { kind: "text", id: "p", text: "pasted ", at: 0 },
      ],
    });
    await until(() => !!selected()?.error);
    const thread = selected()!;
    expect(canRewind(thread)).toBe(rewind);
    expect(transport.prompts[0]).toEqual([
      { type: "text", text: expect.stringContaining("total 46") },
      { type: "image", mimeType: image.mimeType, data: image.data },
    ]);
    await retryThread(thread.id);
    await until(() => transport.prompts.length === 2 && !!selected()?.error);
    expect(transport.rewinds).toBe(Number(rewind));
    expect(transport.prompts[1]).toEqual(transport.prompts[0]);
  });

  test(`image-only row retry with rewind=${rewind}`, async () => {
    const transport = await start(rewind);
    await submit("", { links: [], attachments: [image] });
    const finish = async () => {
      await until(() => !!selected()?.permissions.length);
      const request = selected()!.permissions[0]!;
      answerPermission(request, request.options[0]!);
      await until(() => selected()?.items.at(-1)?.kind === "turnEnd");
    };
    await finish();
    const thread = selected()!;
    retryMessage(thread.id, thread.items.find((i) => i.kind === "user")!.id);
    await finish();
    expect(transport.prompts).toEqual(
      Array(2).fill([{ type: "image", mimeType: image.mimeType, data: image.data }]),
    );
    expect(transport.rewinds).toBe(Number(rewind));
  });

  test(`unavailable attachments stop retry before rewind=${rewind}`, async () => {
    const transport = await start(rewind);
    await submit("fail this turn", {
      links: [],
      attachments: [image, { kind: "file", id: "f", name: "private", path: "/tmp/private", text: "stale" }],
    });
    await until(() => !!selected()?.error);
    const id = selected()!.id;
    await retryThread(id);
    updateThread(id, (t) => ({
      ...t,
      items: [{ kind: "user", id: "old", text: "look\n![image](file:///tmp/stale)" }],
    }));
    retryMessage(id, "old");
    expect(transport.rewinds).toBe(0);
    expect(transport.prompts).toHaveLength(1);
    expect(selected()?.items[0]?.id).toBe("old");
  });
}

test("Pi streams output once and a final snapshot takes precedence", async () => {
  const lines = await Bun.file(
    new URL("../../../../rustcode/engine/src/fixtures/harness/pi.jsonl", import.meta.url),
  ).text();
  let t = emptyThread("id", "/");
  for (const line of lines.trim().split("\n")) {
    const frame = JSON.parse(line);
    if (frame.method === "session/update") t = applyUpdate(t, parseSessionUpdate(frame.params));
  }
  expect(t.items[0]).toMatchObject({
    title: "npm test",
    output: "1 passing\n1 failing\n",
    exitCode: 1,
    status: "failed",
  });
  t = applyUpdate(
    t,
    parseSessionUpdate({
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        rawOutput: { content: "final", exitCode: 0 },
        _meta: { terminal_output: { data: "duplicate" }, terminal_exit: { exit_code: 1 } },
      },
    }),
  );
  expect(t.items[0]).toMatchObject({ output: "final", exitCode: 0 });
});

for (const mode of ["stop", "live", "replay"]) {
  test(`${mode} keeps partial output and the earlier genuine failure`, () => {
    let t = beginTurn(emptyThread("id", "/"), "check");
    const call = { sessionUpdate: "tool_call", title: "bash", rawInput: { command: "bun test" } };
    const marker = "Interrupted before the harness reported completion.";
    const fold = (update: JsonObject) => {
      t = applyUpdate(t, parseSessionUpdate({ update }));
    };
    fold({ ...call, toolCallId: "a", status: "failed", rawOutput: { exitCode: 1 } });
    fold({
      ...call,
      toolCallId: "b",
      status: mode === "replay" ? "failed" : "in_progress",
      rawOutput: { content: mode === "replay" ? `partial\n${marker}` : "partial" },
    });
    if (mode === "live")
      fold({
        sessionUpdate: "tool_call_update",
        toolCallId: "b",
        status: "failed",
        _meta: { rustcode: { outputDelta: `\n${marker}` } },
      });
    t = finishTurn(t, "cancelled");
    expect(t.items[2]).toMatchObject({ status: "interrupted", output: expect.stringContaining("partial") });
    expect(turnCompletion(t.items, t.items.length - 1)?.checks).toEqual([
      { command: "bun test", outcome: "failed" },
    ]);
  });
}
