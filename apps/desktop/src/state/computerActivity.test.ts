import { expect, test } from "bun:test";
import { computerActivity } from "./computerActivity";
import type { ToolItem } from "./threadFormat";

function tool(title: string, rest: Partial<ToolItem> = {}): ToolItem {
  return { kind: "tool", id: title, title, status: "completed", diffs: [], ...rest };
}

test("activity keeps the latest request and omits typed values, URLs and unrelated servers", () => {
  const rows = computerActivity([
    tool("computer_windows"),
    { kind: "user", id: "u", text: "test" },
    tool("mcp__other__browser_type"),
    tool("mcp__rustcode__call_tool", { input: { name: "browser_type", arguments: { text: "private" } } }),
    tool("browser_open", { input: { url: "https://private" }, output: '{"loaded":false}' }),
    tool("computer_wait", { output: '{"timed_out":true}' }),
  ]);
  expect(rows.map((r) => r.status)).toEqual(["Timed out", "Unconfirmed", "Done"]);
  expect(JSON.stringify(rows)).not.toContain("private");
});

test("desktop window names and click positions stay on their machine and source capture", () => {
  const input = { pid: 7, window_id: 42 };
  const capture = tool("computer_screenshot", {
    input,
    images: [{ src: "data:image/png;base64,abc" }],
    output: '{"width":400,"height":200}',
  });
  const click = tool("computer_click", { input: { ...input, x: 100, y: 100 } });
  const rows = computerActivity([
    tool("computer_windows", { output: '{"windows":[{"pid":7,"app":"Notes"}]}' }),
    capture,
    click,
  ]);
  expect(rows[0]?.target).toBe("Notes · Window 42");
  expect(rows[1]?.point).toEqual({ x: 25, y: 50 });
  expect(rows[0]?.point).toBeUndefined();
  expect(
    computerActivity([capture, { ...click, input: { ...input, machine: "Other", x: 100, y: 100 } }])[1]
      ?.point,
  ).toBeUndefined();
});

test("recent actions are bounded and show approval and partial results", () => {
  const rows = computerActivity([
    ...Array.from({ length: 15 }, () => tool("computer_snapshot")),
    tool("computer_batch", { output: '{"stopped":{"step":2}}' }),
    tool("browser_click", { status: "pending", waits: [{ from: 1 }] }),
  ]);
  expect(rows).toHaveLength(12);
  expect(rows[0]?.status).toBe("Approval");
  expect(rows[1]?.status).toBe("Stopped");
});
