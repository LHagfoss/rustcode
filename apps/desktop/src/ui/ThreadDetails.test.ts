import { expect, test } from "bun:test";
import type { TranscriptItem } from "../state/thread";
import { itemFacts } from "./ThreadDetails";

const user = (id: string, text: string) => ({ kind: "user", id, text, at: 1 }) as TranscriptItem;
const reply = (text: string) => ({ kind: "assistant", id: "a", text }) as unknown as TranscriptItem;
const start = { running: false, counts: { messages: 0, tools: 0, startedAt: undefined }, entries: [] };

test("a streamed chunk keeps the details' counts and turns the same objects", () => {
  const first = itemFacts(start, [user("u", "Fix it"), reply("Look")], true);
  const next = itemFacts(first, [user("u", "Fix it"), reply("Looking at it")], true);
  expect(next.counts).toBe(first.counts);
  expect(next.entries).toBe(first.entries);
  expect(first.counts.messages).toBe(1);
});

test("a new message changes the counts", () => {
  const first = itemFacts(start, [user("u", "Fix it")], true);
  const next = itemFacts(first, [user("u", "Fix it"), user("v", "And this")], true);
  expect(next.counts.messages).toBe(2);
  expect(next.counts).not.toBe(first.counts);
});
