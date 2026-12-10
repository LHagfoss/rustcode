// The status panel's rows and the local reply to a bare "status" (issue 3651).

import { describe, expect, test } from "bun:test";
import type { DelegatePull } from "../acp/rustcode";
import {
  canStop,
  idleText,
  isStatusQuery,
  panelLabel,
  panelLabelParts,
  panelMarks,
  pullText,
  runsOn,
  type StatusInput,
  settledStatus,
  settledSummary,
  statusReply,
  statusRows,
  statusSummary,
} from "./delegateStatus";

const pull = (over: Partial<DelegatePull> = {}): DelegatePull => ({
  number: 3649,
  title: "feat",
  state: "open",
  merged: false,
  draft: false,
  branch: "feat/x",
  headSha: "abc",
  ci: "passing",
  failing: [],
  pending: 0,
  passed: 4,
  ...over,
});

const input = (over: Partial<StatusInput> = {}): StatusInput => ({
  id: "t1",
  title: "Fix composer",
  state: "working",
  ...over,
});

describe("isStatusQuery", () => {
  test("the /status command alone, with room around it", () => {
    for (const text of ["/status", "  /status  ", "/status\n"]) {
      expect(isStatusQuery(text)).toBe(true);
    }
  });

  test("a plain status or anything longer is a message for the model", () => {
    for (const text of [
      "",
      "status",
      "Status?",
      "status of the PR?",
      "what is the status",
      "/status please",
      "/statuses",
      "/status\nand then merge",
    ]) {
      expect(isStatusQuery(text)).toBe(false);
    }
  });
});

describe("statusRows", () => {
  test("what needs the user comes first, then what works, the rest keeps its order", () => {
    const rows = statusRows(
      [
        input({ id: "a", state: "done" }),
        input({ id: "b", state: "working" }),
        input({ id: "c", state: "needs" }),
        input({ id: "d", state: "failed" }),
      ],
      0,
    );
    expect(rows.map((row) => row.id)).toEqual(["c", "b", "a", "d"]);
  });

  test("idle time is only told of a working delegate, and never negative", () => {
    const [working, done] = statusRows(
      [input({ lastAt: 90_000 }), input({ id: "t2", state: "done", lastAt: 1_000 })],
      100_000,
    );
    expect(working!.idleMs).toBe(10_000);
    expect(done!.idleMs).toBeUndefined();
    expect(statusRows([input({ lastAt: 200_000 })], 100_000)[0]!.idleMs).toBe(0);
  });
});

describe("what a row says", () => {
  test("the pull request and its checks", () => {
    expect(pullText(undefined)).toBe("—");
    expect(pullText({ pull: null })).toBe("no pull request");
    expect(pullText({ pull: null, note: "no pull request provider for this remote" })).toBe(
      "no pull request provider for this remote",
    );
    expect(pullText({ pull: pull() })).toBe("#3649 · checks passing");
    expect(pullText({ pull: pull({ ci: "pending", pending: 3 }) })).toBe("#3649 · 3 pending");
    expect(pullText({ pull: pull({ ci: "failing", failing: ["test", "lint"] }) })).toBe("#3649 · 2 failing");
    expect(pullText({ pull: pull({ ci: "none", draft: true }) })).toBe("#3649 · draft · no checks");
    expect(pullText({ pull: pull({ merged: true, state: "merged" }) })).toBe("#3649 · merged");
    expect(pullText({ pull: pull({ state: "closed" }) })).toBe("#3649 · closed");
  });

  test("idle time and what it runs on", () => {
    expect(idleText(undefined)).toBe("");
    expect(idleText(20_000)).toBe("");
    expect(idleText(125_000)).toBe("idle 2m 5s");
    expect(runsOn({ harness: "claude-code", model: "opus", account: "work" })).toBe("opus · work");
    expect(runsOn({ harness: "codex" })).toBe("codex");
    expect(runsOn({})).toBe("");
  });

  test("the summary counts each state once", () => {
    const rows = statusRows(
      [
        input({ id: "a" }),
        input({ id: "b" }),
        input({ id: "c", state: "needs" }),
        input({ id: "d", state: "done" }),
      ],
      0,
    );
    expect(statusSummary(rows)).toBe("2 running · 1 needs you · 1 done");
    expect(statusSummary([])).toBe("no delegates");
  });

  test("the reply is one line a delegate, from the same words", () => {
    const rows = statusRows(
      [
        input({
          lastAt: 40_000,
          lastTool: "Bash",
          harness: "claude-code",
          model: "opus",
          account: "work",
          branch: "feat/x",
          pull: { pull: pull({ ci: "failing", failing: ["test"] }) },
        }),
        input({ id: "t2", title: "Docs", state: "done" }),
      ],
      100_000,
    );
    expect(statusReply(rows)).toBe(
      [
        "1 running · 1 done",
        "",
        "- **Fix composer** — Working · last tool Bash · idle 1m 0s · opus · work · `feat/x` · #3649 · 1 failing",
        "- **Docs** — Done",
      ].join("\n"),
    );
    expect(statusReply([])).toBe("No delegates yet.");
  });
});

describe("the collapsed panel", () => {
  const rows = statusRows(
    [
      input({ id: "a", state: "done" }),
      input({ id: "b", state: "working", harness: "codex" }),
      input({ id: "c", state: "needs", harness: "claude" }),
      input({ id: "d", state: "failed" }),
    ],
    0,
  );

  test("summarizes delegates concisely without redundant prefix", () => {
    expect(panelLabel(rows)).toBe("1 needs you · 1 failed · 1 running · 1 finished");
    expect(panelLabel(statusRows([input({ state: "done" }), input({ id: "t2", state: "stopped" })], 0))).toBe(
      "2 finished",
    );
    expect(panelLabel(statusRows([input()], 0))).toBe("1 delegate running");
    expect(panelLabel(statusRows([input({ id: "a" }), input({ id: "b" }), input({ id: "c" })], 0))).toBe(
      "3 delegates running",
    );
    expect(panelLabel([])).toBe("No delegates");
  });

  test("tags each count with its state, so only what needs the reader is tinted", () => {
    expect(panelLabelParts(rows)).toEqual([
      { text: "1 needs you", state: "needs" },
      { text: "1 failed", state: "failed" },
      { text: "1 running", state: "working" },
      { text: "1 finished" },
    ]);
  });

  test("draws one harness mark per live delegate, what needs you first, and none for the settled", () => {
    expect(panelMarks(rows).map((m) => [m.id, m.state, m.harness])).toEqual([
      ["c", "needs", "claude"],
      ["b", "working", "codex"],
    ]);
  });

  test("offers Stop only on work under way or waiting", () => {
    expect(rows.filter(canStop).map((row) => row.id)).toEqual(["c", "b"]);
  });
});

test("settled summary folds cleaned successes and keeps actionable delegates visible", () => {
  const rows = statusRows(
    [
      ...Array.from(
        { length: 18 },
        (_, i): StatusInput => ({
          id: String(i),
          title: "Merged",
          state: "stopped",
          cleaned: true,
          pull: { pull: pull({ merged: true, state: "closed" }) },
        }),
      ),
      { id: "run", title: "Running", state: "working" },
      { id: "fail", title: "Failure", state: "failed", cleaned: true },
      { id: "ask", title: "Needs you", state: "needs", cleaned: true },
    ],
    0,
  );
  const settled = rows.filter(settledStatus);
  expect(settledSummary(settled)).toBe("18 merged and cleaned up");
  expect(rows.filter((row) => !settledStatus(row)).map((row) => row.id)).toEqual(["ask", "run", "fail"]);
  expect(pullText(settled[0]?.pull)).toBe("#3649 · merged");
});
