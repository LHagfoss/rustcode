import { expect, test } from "bun:test";
import { replayCanWait } from "./replayPace";
import { emptyThread } from "./thread";

const update = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a" } });
const answer = JSON.stringify({ jsonrpc: "2.0", id: 4, result: {} });
const request = JSON.stringify({ id: 9, jsonrpc: "2.0", method: "session/request_permission", params: {} });
const loading = { ...emptyThread("a", "/code/app"), load: { phase: "loading" as const } };
const loaded = { ...emptyThread("a", "/code/app"), load: { phase: "loaded" as const } };

test("only a session update waits, and only while the thread on screen loads", () => {
  expect(replayCanWait(update, loading)).toBe(true);
  expect(replayCanWait(answer, loading)).toBe(false);
  expect(replayCanWait(request, loading)).toBe(false);
  expect(replayCanWait(update, loaded)).toBe(false);
  expect(replayCanWait(update, undefined)).toBe(false);
});
