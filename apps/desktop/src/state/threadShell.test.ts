import { describe, expect, test } from "bun:test";
import { emptyThread } from "./thread";
import { sameThreadShell } from "./threadShell";

describe("sameThreadShell", () => {
  test("ignores streaming items, toolIndex, and usage changes after first item", () => {
    const base = {
      ...emptyThread("t1", "/repo", "Test"),
      items: [{ kind: "assistant" as const, id: "a1", text: "hello" }],
    };
    const next = {
      ...base,
      items: [{ kind: "assistant" as const, id: "a1", text: "hello world" }],
      toolIndex: { call1: 0 },
      usage: { used: 100, size: 1000, estimated: false },
    };
    expect(sameThreadShell(base, next)).toBe(true);
  });

  test("detects transition between empty and non-empty items", () => {
    const empty = emptyThread("t1", "/repo", "Test");
    const nonEmpty = {
      ...empty,
      items: [{ kind: "user" as const, id: "u1", text: "hi" }],
    };
    expect(sameThreadShell(empty, nonEmpty)).toBe(false);
    expect(sameThreadShell(nonEmpty, empty)).toBe(false);
  });

  test("detects non-streaming shell field changes", () => {
    const base = {
      ...emptyThread("t1", "/repo", "Test"),
      items: [{ kind: "user" as const, id: "u1", text: "hi" }],
    };
    expect(sameThreadShell(base, { ...base, title: "Renamed" })).toBe(false);
    expect(sameThreadShell(base, { ...base, error: "boom" })).toBe(false);
    expect(sameThreadShell(base, { ...base, plan: [{ content: "step", status: "pending" }] })).toBe(false);
    expect(sameThreadShell(base, undefined)).toBe(false);
  });
});
