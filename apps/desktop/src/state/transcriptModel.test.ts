/** Unit tests for WeakMap-cached transcript derivations. */

import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "./thread";
import {
  cachedFoldedRows,
  cachedIdleTurnItems,
  cachedTurnTitle,
  foldStateKey,
  transcriptBaseModel,
  turnsOpenByDefault,
} from "./transcriptModel";

function sampleItems(): TranscriptItem[] {
  return [
    { kind: "user", id: "u1", text: "First prompt", at: 1_000 },
    { kind: "thought", id: "th1", text: "Planning", summary: true, startedAt: 1_100, done: true },
    { kind: "tool", id: "t1", title: "rg", status: "completed", diffs: [] },
    { kind: "tool", id: "t2", title: "bun test", status: "completed", diffs: [] },
    { kind: "assistant", id: "a1", text: "First answer", at: 2_000 },
    { kind: "turnEnd", id: "e1", outcome: "completed", at: 2_500, elapsedMs: 1_500 },
    { kind: "user", id: "u2", text: "Second prompt", at: 3_000 },
    { kind: "assistant", id: "a2", text: "Second answer", at: 4_000 },
    { kind: "turnEnd", id: "e2", outcome: "completed", at: 4_500, elapsedMs: 1_500 },
  ];
}

describe("transcriptModel caches", () => {
  test("reuses base model, idle turn items, folded rows and turn titles for identical items", () => {
    const items = sampleItems();
    const first = transcriptBaseModel(items);
    const second = transcriptBaseModel(items);
    expect(second).toBe(first);
    expect(first.latestEndId).toBe("e2");
    expect(first.turnReply.byEnd.e1?.text).toBe("First answer");
    expect(first.turnReply.byEnd.e2?.userTurnIndex).toBe(1);

    expect(cachedIdleTurnItems(items)).toBe(cachedIdleTurnItems(items));

    const empty = new Set<string>();
    const rowsA = cachedFoldedRows(items, first.visible, false, empty, "compact", false, empty, "Continue");
    const rowsB = cachedFoldedRows(items, first.visible, false, empty, "compact", false, empty, "Continue");
    expect(rowsB).toBe(rowsA);

    const openOne = new Set(["fold-e1"]);
    const rowsOpen = cachedFoldedRows(
      items,
      first.visible,
      false,
      openOne,
      "compact",
      false,
      openOne,
      "Continue",
    );
    expect(rowsOpen).not.toBe(rowsA);
    expect(rowsOpen.length).toBeGreaterThan(rowsA.length);

    const userItem = items[0] as Extract<TranscriptItem, { kind: "user" }>;
    let calls = 0;
    const format = (text: string) => {
      calls++;
      return text.toUpperCase();
    };
    expect(cachedTurnTitle(userItem, format)).toBe("FIRST PROMPT");
    expect(cachedTurnTitle(userItem, format)).toBe("FIRST PROMPT");
    expect(calls).toBe(1);
  });

  test("produces distinct fold keys for different open sets and flags", () => {
    const a = new Set(["fold-2", "fold-1"]);
    const b = new Set(["fold-1", "fold-2"]);
    expect(foldStateKey(false, "hidden", false, a)).toBe(foldStateKey(false, "hidden", false, b));
    expect(foldStateKey(true, "hidden", false, a)).not.toBe(foldStateKey(false, "hidden", false, a));
    expect(foldStateKey(false, "compact", false, a)).not.toBe(foldStateKey(false, "hidden", false, a));
    expect(foldStateKey(false, "detailed", false, a)).not.toBe(foldStateKey(false, "compact", false, a));
  });

  test("Detailed opens every finished turn and keeps each call on its own row", () => {
    const items = sampleItems();
    const { visible } = transcriptBaseModel(items);
    const none = new Set<string>();
    const keys = (rows: { key: string; group?: unknown }[]) => rows.map((r) => (r.group ? "group" : r.key));

    const compact = cachedFoldedRows(items, visible, false, none, "compact", false, none, "Continue");
    expect(keys(compact)).not.toContain("t1");

    const detailed = cachedFoldedRows(
      items,
      visible,
      false,
      turnsOpenByDefault(none),
      "detailed",
      false,
      none,
      "Continue",
    );
    expect(keys(detailed)).toEqual(expect.arrayContaining(["th1", "t1", "t2"]));
    expect(keys(detailed)).not.toContain("group");

    const closed = new Set(["fold-e1"]);
    const reclosed = cachedFoldedRows(
      items,
      visible,
      false,
      turnsOpenByDefault(closed),
      "detailed",
      false,
      closed,
      "Continue",
    );
    expect(keys(reclosed)).not.toContain("t1");
  });
});
