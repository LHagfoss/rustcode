import { describe, expect, test } from "bun:test";
import { describeProcesses, harnessOwner, memoryTotals, parseEngineMemory } from "./machineMemory";

describe("machine memory", () => {
  const engine = parseEngineMemory({
    engineBytes: 100,
    harnesses: [
      {
        pid: 10,
        harness: "claude-code",
        thread: "one",
        bytes: 375,
        processes: [{ name: "claude", count: 1, bytes: 375 }],
      },
      { pid: 20, harness: "codex", thread: null, bytes: 50, processes: [] },
      { harness: "no pid" },
    ],
    other: { bytes: 7, processes: [{ name: "mcp-server", count: 1, bytes: 7 }] },
  });

  test("reads the engine's answer and drops what is not a harness", () => {
    expect(engine?.harnesses.map((h) => [h.harness, h.thread, h.bytes])).toEqual([
      ["claude-code", "one", 375],
      ["codex", null, 50],
    ]);
    expect(engine?.other.bytes).toBe(7);
    expect(parseEngineMemory({ error: "stopped" })).toBeNull();
  });

  test("keeps harness memory out of RustCode's own total", () => {
    expect(memoryTotals({ engine, app: { appBytes: 30, webviewBytes: 400 } })).toEqual({
      own: 530,
      harnesses: 425,
    });
    expect(memoryTotals({ engine, app: { appBytes: 30, webviewBytes: null } }).own).toBe(130);
    expect(memoryTotals({ engine: null, app: null })).toEqual({ own: 0, harnesses: 0 });
  });

  test("names the largest processes and counts the rest", () => {
    const processes = [
      { name: "claude", count: 1, bytes: 3 },
      { name: "node", count: 3, bytes: 2 },
      { name: "npm", count: 1, bytes: 1 },
    ];
    expect(describeProcesses(processes)).toBe("claude, node ×3, npm");
    expect(describeProcesses(processes, 2)).toBe("claude, node ×3 and 1 more");
  });
});

test("memory only links a matching local owner and never infers idle from a missing turn", () => {
  const tree = { pid: 1, harness: "codex", thread: "one", processes: [], bytes: 1 };
  const session = { id: "one", cwd: "/", harness: "codex" };
  expect(harnessOwner({ ...tree, thread: null }, undefined)).toEqual({ label: "No thread assigned" });
  for (const stale of [
    undefined,
    { ...session, id: "two" },
    { ...session, host: "remote" },
    { ...session, harness: "pi" },
  ]) {
    expect(harnessOwner(tree, stale)).toEqual({ label: "Thread unavailable" });
  }
  expect(harnessOwner(tree, session, "idle")).toEqual({ id: "one", title: "one", label: "Activity unknown" });
  const idle = { ...session, execution: "idle" as const };
  expect(harnessOwner(tree, idle).label).toBe("Idle");
  expect(harnessOwner(tree, idle, "running").label).toBe("Running");
  expect(harnessOwner(tree, { ...idle, execution: "needs_input" }, "idle").label).toBe("Needs you");
});
