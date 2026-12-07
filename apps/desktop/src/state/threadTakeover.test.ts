import { describe, expect, test } from "bun:test";
import type { CachedTranscript } from "./machineCache";
import { base64Chunks, takeoverBundle, takeoverHistory } from "./threadTakeoverRun";

const cached: CachedTranscript = {
  key: "gw-vps/t1",
  cwd: "/home/lucas/code/app",
  title: "Fix the login",
  harness: { id: "claude-code", account: "work", capabilities: {} as never },
  savedAt: 0,
  items: [
    { kind: "user", id: "u1", text: "Fix the login", at: Date.UTC(2026, 11, 7) },
    { kind: "thought", id: "th", text: "thinking", summary: false, startedAt: 0, done: true },
    { kind: "assistant", id: "a1", text: "Looking." },
    { kind: "assistant", id: "a2", text: "Fixed it." },
    { kind: "user", id: "w", text: "children finished", wake: true },
    { kind: "user", id: "u2", text: "  " },
  ],
};

describe("takeoverHistory", () => {
  test("keeps what was typed and answered, merging an answer's parts and dropping wakes", () => {
    expect(takeoverHistory(cached.items)).toEqual([
      { role: "user", content: "Fix the login", timestamp: "2026-12-07T00:00:00.000Z" },
      { role: "assistant", content: "Looking.\n\nFixed it.", timestamp: "" },
    ]);
  });
});

describe("takeoverBundle", () => {
  test("is a version 1 bundle under the new id with the folder and harness the copy had", () => {
    const bundle = takeoverBundle(cached, "new-id");
    expect(bundle).toMatchObject({
      version: 1,
      sessionId: "new-id",
      title: "Fix the login",
      cwd: "/home/lucas/code/app",
      harness: { harness: "claude-code", account: "work" },
    });
    expect((bundle.history as unknown[]).length).toBe(2);
  });
});

describe("base64Chunks", () => {
  test("splits UTF-8 bytes into chunks that reassemble to the text", () => {
    const text = `${"å".repeat(10)}é`;
    const chunks = base64Chunks(text, 4);
    expect(chunks.map((c) => c.offset)).toEqual([0, 4, 8, 12, 16, 20]);
    const bytes = chunks.flatMap((c) => [...atob(c.data)].map((ch) => ch.charCodeAt(0)));
    expect(new TextDecoder().decode(new Uint8Array(bytes))).toBe(text);
  });

  test("sends one empty chunk for empty text", () => {
    expect(base64Chunks("")).toEqual([{ offset: 0, data: "" }]);
  });
});
