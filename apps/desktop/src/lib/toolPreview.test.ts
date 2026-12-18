import { expect, test } from "bun:test";
import { PREVIEW_LINES, toolPreview } from "./toolPreview";

const done = { status: "completed", diffs: [] };

test("a command shows its first lines and counts the rest", () => {
  const output = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
  const preview = toolPreview({ ...done, input: { command: "ls" }, output, exitCode: 0 }, "execute");
  expect(preview?.lines).toHaveLength(PREVIEW_LINES);
  expect(preview?.lines[0]).toBe("line 0");
  expect(preview?.more).toBe(10 - PREVIEW_LINES);
  expect(preview?.failed).toBe(false);
});

test("a non-zero exit reads as failed", () => {
  expect(toolPreview({ ...done, output: "boom", exitCode: 2 }, "execute")?.failed).toBe(true);
});

test("no preview while running, for reads, diffs or empty output", () => {
  expect(toolPreview({ status: "in_progress", output: "x", diffs: [] }, "execute")).toBeUndefined();
  expect(toolPreview({ ...done, output: "file text" }, "read")).toBeUndefined();
  expect(toolPreview({ status: "completed", output: "x", diffs: [{}] }, "edit")).toBeUndefined();
  expect(toolPreview({ ...done, output: "  \n" }, "execute")).toBeUndefined();
});
