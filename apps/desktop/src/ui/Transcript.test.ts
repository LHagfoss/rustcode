import { describe, expect, test } from "bun:test";
import { Provider as TooltipProvider } from "@radix-ui/react-tooltip";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  appendSteer,
  emptyThread,
  stripMarks,
  type ThreadState,
  withPullMark,
  withWorkflowMark,
} from "../state/thread";
import { ActivityList, LIVE_LIST_CAP, LiveThoughtRow, shouldFollowActivity, WorkingRow } from "./LiveStep";
import { compactTurn, listActivityRuns, liveToolCount } from "./liveTurn";
import { ActivityDetail, TurnEndRow, TurnFoldRow, UserRow } from "./Rows";
import { estimatedRowHeight, queueRows, type Row, rowGap, shouldRevealFocus } from "./Transcript";
import { measuredRowHeight, visibleTurnRange } from "./transcriptHeight";
import { followStep } from "./useFollowBottom";
import { workingTravel } from "./workingPosition";

test("approval resizes respect manual reading until focus or keyboard expansion resumes", () => {
  expect(shouldRevealFocus("reading", 240)).toBe(false);
  expect(shouldRevealFocus("reading", 80)).toBe(false);
  expect(shouldRevealFocus(80, 240)).toBe(true);
  expect(shouldRevealFocus(80, 80)).toBe(false);
  expect(shouldRevealFocus(null, 80)).toBe(true);
});

test("arrivals respect keyboard focus even after scrolling to the bottom", () => {
  let focused = true;
  const list = { matches: (selector: string) => focused && selector === "[data-keyboard-nav] :focus-within" };
  expect(shouldFollowActivity(list, true, false)).toBe(false);
  focused = false;
  expect(shouldFollowActivity(list, true, false)).toBe(true);
  expect(shouldFollowActivity(list, false, false)).toBe(false);
  expect(shouldFollowActivity(list, true, true)).toBe(false);
});

test("opening a live step shows its detail inside that step only", () => {
  const steps = ["first", "second"].map((id) => ({
    kind: "thought" as const,
    id,
    text: `${id} thought`,
    summary: false,
    startedAt: 0,
    done: true,
  }));
  const render = (open: Set<string>) =>
    renderToStaticMarkup(
      createElement(ActivityList, { steps, open, onToggle: () => {}, Detail: ActivityDetail }),
    );
  expect(render(new Set()).match(/first thought/g)).toHaveLength(1);
  const [first, second] = render(new Set(["detail-first"])).split("</li>");
  expect(first).toContain('aria-expanded="true"');
  expect(first?.match(/first thought/g)).toHaveLength(2);
  expect(second).toContain('aria-expanded="false"');
  expect(second?.match(/second thought/g)).toHaveLength(1);
});

test("progress remains readable prose after a tool starts", () => {
  const html = renderToStaticMarkup(
    createElement(ActivityList, {
      steps: [{ kind: "assistant", id: "note", text: "Checking the list" }],
      open: new Set<string>(),
      onToggle: () => {},
      Detail: ActivityDetail,
    }),
  );
  expect(html).toContain("Checking the list");
  expect(html).not.toContain("<button");
});

test("live scrolling closes the remaining gap without overshooting a moving end", () => {
  const first = followStep(120, 16);
  expect(first).toBeGreaterThan(0);
  expect(first).toBeLessThan(120);
  expect(followStep(120 - first, 16)).toBeLessThan(first);
  expect(followStep(180 - first, 16)).toBeGreaterThan(first);
  expect(followStep(0.5, 16)).toBe(0.5);
  expect(followStep(-15, 16)).toBe(-15);
});

test("the live timer rounds elapsed time like the thread total", () => {
  const header = renderToStaticMarkup(createElement(WorkingRow, { startedAt: 1000, now: 375800 }));
  expect(header).toContain("for 6m 15s");
  expect(header).toContain("Working for 6m 15s");
  expect(header).toContain("rc-wave-line");
});

test("compact activity keeps one live status beside a stable disclosure", () => {
  const props = { startedAt: 1000, now: 375800, tools: 0 };
  const initial = renderToStaticMarkup(createElement(WorkingRow, props));
  expect(initial).toContain("Processing request");
  expect(initial).toContain("for 6m 15s");
  expect(initial).not.toContain("<button");
  const thoughts = renderToStaticMarkup(createElement(WorkingRow, { ...props, steps: 2 }));
  expect(thoughts).toContain("2 steps");
  expect(thoughts).not.toContain("tool calls");
  const active = { ...props, tools: 1, steps: 2, failed: 1, expanded: false };
  const html = renderToStaticMarkup(createElement(WorkingRow, active));
  const [status, button] = html.split("<button");
  expect(status).toContain('role="status"');
  expect(status).toContain("rc-wave-line");
  expect(status).toContain("for 6m 15s");
  expect(button).toContain('aria-expanded="false"');
  expect(button).toContain('aria-label="View activity, 1 tool call, 1 failed"');
  expect(button?.replace(/^[^>]*>|<[^>]*>/g, "")).toBe("1");
  expect(button).not.toContain("bg-danger");
  expect(button).not.toContain("6m 15s");
  const waiting = renderToStaticMarkup(
    createElement(WorkingRow, { ...active, awaitingApproval: true, expanded: true }),
  );
  expect(waiting).toContain("Waiting for approval");
  expect(waiting).toContain('aria-expanded="true"');
  expect(waiting).toContain("Hide activity");
});

test("working stays expandable without a chevron", () => {
  const header = renderToStaticMarkup(createElement(WorkingRow, { now: 0, steps: 2, expanded: false }));
  expect(header).toContain('aria-expanded="false"');
  expect(header).not.toContain("<svg");
});

test("only the live phase has status when there are no steps", () => {
  const props = { awaitingApproval: true, steps: 0, now: 0, elapsedMs: 12000 };
  const header = renderToStaticMarkup(createElement(WorkingRow, props));
  expect(header).toContain('role="status" aria-live="polite">Waiting for approval</span>');
  expect(header).not.toContain("<button");
  const done = renderToStaticMarkup(createElement(WorkingRow, { ...props, done: true }));
  expect(done).not.toMatch(/role="status"|aria-live/);
});

test("the disclosure announces only the phase and retains elapsed time and counts", () => {
  const header = renderToStaticMarkup(
    createElement(WorkingRow, { awaitingApproval: true, steps: 19, failed: 1, now: 0, elapsedMs: 8580000 }),
  );
  expect(header).not.toContain('role="status"');
  expect(header).toContain('aria-live="polite">Waiting for approval</span>');
  expect(header).toMatch(/<button.*2h 23m.*19 steps.*1 failed.*<\/button>/);
});

test("a stopped turn shows its duration once even when the footer has changes", () => {
  const fold = {
    key: "fold-e",
    stopped: true,
    open: false,
    elapsedMs: 12000,
    answered: false,
    steps: 1,
    tools: 1,
    failed: 0,
    files: 1,
    summary: "Edited 1 file",
  };
  const header = renderToStaticMarkup(createElement(TurnFoldRow, { fold, onToggle: () => {} }));
  const footer = renderToStaticMarkup(
    createElement(TurnEndRow, {
      item: { kind: "turnEnd", id: "e", at: 100, elapsedMs: 12000, outcome: "cancelled" },
      folded: true,
      timeInFold: true,
      reply: "Before the last tool call",
      changes: "Changes",
    }),
  );
  expect(header).toMatch(/stopped/i);
  expect(header).toContain("Edited 1 file");
  expect(header).toContain("1 step");
  expect(footer).toContain("Changes");
  expect(footer).not.toContain("Copy reply");
  expect(footer).not.toMatch(/stopped/i);
  expect((header + footer).match(/12s/g)).toHaveLength(1);
});

test("compact database steps reveal the command only when opened", () => {
  const title = 'psql -Atc "select category from samples"';
  const render = (open: Set<string>) =>
    renderToStaticMarkup(
      createElement(ActivityList, {
        steps: [{ kind: "tool", id: "q", title, toolKind: "execute", status: "completed", diffs: [] }],
        open,
        onToggle: () => {},
        Detail: ActivityDetail,
      }),
    );
  expect(render(new Set())).toContain("PostgreSQL command");
  expect(render(new Set())).not.toContain("select category");
  expect(render(new Set(["detail-q"]))).toContain("select category");
});

test("compact steps show the command and keep its worktree in the expanded detail", () => {
  const cwd = "/home/you/code/worktrees/feature";
  const command = `/usr/bin/zsh -lc "cd ${cwd}; git status"`;
  const render = (open: Set<string>) =>
    renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(ActivityList, {
          steps: [
            {
              kind: "tool",
              id: "cmd",
              title: "Bash",
              toolKind: "execute",
              input: { command },
              status: "in_progress",
              diffs: [],
            },
          ],
          cwd,
          open,
          onToggle: () => {},
          Detail: ActivityDetail,
        }),
      ),
    );
  const summary = render(new Set());
  expect(summary).toContain("git status");
  expect(summary).not.toContain("worktrees");
  expect(render(new Set(["detail-cmd"]))).toContain("cd ~/code/worktrees/feature; git status");
});

test("scrolling four fractional rows out of view preserves their combined height", () => {
  const heights = [34.75, 100.75, 34.75, 100.75];
  const sizes = heights.map((blockSize) =>
    measuredRowHeight({
      borderBoxSize: [{ blockSize, inlineSize: 800 }],
      contentRect: { height: blockSize - 2 } as DOMRectReadOnly,
    }),
  );
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(271);
});

const user = (id: string, text = "hi"): Row => ({ key: id, item: { kind: "user", id, text } });
const tool = (id: string): Row => ({
  key: id,
  item: { kind: "tool", id, title: "bash", status: "completed", diffs: [] },
});
test("tool totals span steers but exclude thoughts and previous turns", () => {
  expect(
    liveToolCount([
      tool("old").item!,
      user("start").item!,
      tool("read").item!,
      thought("thought", "Checking", true).item!,
      { kind: "user", id: "s", text: "also", steered: true },
      tool("edit").item!,
    ]),
  ).toBe(2);
});

test("one compact turn keeps the conversation and the latest progress in place", () => {
  const update = (id: string): Row => ({ key: id, item: { kind: "assistant", id, text: id } });
  const rows: Row[] = [
    tool("previous"),
    user("start"),
    update("early"),
    {
      key: "commands",
      group: { key: "commands", count: 2, label: "Ran 2 commands", failed: 1, open: false },
    },
    { key: "question", item: { kind: "question", id: "q", text: "How?", answer: "Yes" } },
    tool("check"),
    update("latest"),
    tool("next"),
  ];
  const expanded = [...rows];
  expect(compactTurn(rows, 2, false)).toEqual({ count: 5, failed: 1, header: 4 });
  expect(rows.map((row) => row.key)).toEqual(["previous", "start", "question", "latest"]);
  expect(compactTurn(expanded, 2, true)).toEqual({ count: 5, failed: 1, header: 7 });
  expect(expanded.map((row) => row.key)).toEqual([
    "previous",
    "start",
    "live-steps",
    "commands",
    "question",
    "live-steps-check",
    "latest",
  ]);
  expect(expanded[2]?.activity?.map((item) => item.id)).toEqual(["early"]);
  expect(expanded[5]?.activity?.map((item) => item.id)).toEqual(["check", "next"]);
  const uninterrupted = [user("u"), tool("first"), update("progress"), tool("second")];
  expect(compactTurn(uninterrupted, 1, false).header).toBe(2);
  expect(uninterrupted.map((row) => row.key)).toEqual(["u", "progress"]);
});

test("compact delegates stay visible after success until the turn ends", () => {
  const delegate: Row = { key: "delegate", threads: [{ id: "review" }] };
  const progress: Row = { key: "progress", item: { kind: "assistant", id: "p", text: "Checking" } };
  const rows = [user("u"), tool("one"), delegate, progress, tool("two")];
  const active = [...rows];
  expect(compactTurn(active, 1, false).header).toBe(3);
  expect(active.map((r) => r.key)).toEqual(["u", "progress", "delegate"]);
  const steered = [user("u"), user("pivot"), delegate, progress, tool("two")];
  expect(compactTurn(steered, 1, false).header).toBe(4);
  expect(steered.map((r) => r.key)).toEqual(["u", "pivot", "progress", "delegate"]);
  const done: Row[] = [
    user("u"),
    { key: "delegate", threads: [{ id: "review", outcome: "done" }] },
    progress,
  ];
  expect(compactTurn(done, 1, false)).toEqual({ count: 0, failed: 0, header: 3 });
  expect(done.map((r) => r.key)).toEqual(["u", "progress", "delegate"]);
  compactTurn(rows, 1, true);
  expect(rows).toContain(delegate);
});

test("a steer stays between the live steps before and after the change of direction", () => {
  const steer: Row = {
    key: "steer",
    item: { kind: "user", id: "steer", text: "Change scope", steered: true },
  };
  const rows = [user("start"), tool("one"), steer, tool("two")];
  expect(compactTurn(rows, 1, true)).toEqual({ count: 2, failed: 0, header: 4 });
  expect(rows.map((row) => row.key)).toEqual(["start", "live-steps", "steer", "live-steps-two"]);
});

test("compact activity follows a progress report when work resumes after it", () => {
  const rows: Row[] = [
    user("start"),
    tool("first"),
    { key: "statuses", statusGroup: { count: 3, open: false, items: [] } },
    { key: "progress", item: { kind: "assistant", id: "progress", text: "Here is the report" } },
    {
      key: "report",
      item: {
        kind: "tool",
        id: "report",
        title: "html_render",
        status: "completed",
        input: { html: "<p>Report</p>" },
        diffs: [],
      },
    },
    tool("next"),
  ];
  const closed = [...rows];
  expect(compactTurn(closed, 1, false).header).toBe(4);
  expect(closed.map((row) => row.key)).toEqual(["start", "statuses", "progress", "report"]);
  expect(compactTurn(rows, 1, true)).toEqual({ count: 2, failed: 0, header: 5 });
  expect(rows.map((row) => row.key)).toEqual(["start", "statuses", "progress", "report", "live-steps"]);
  expect(rows[4]?.activity?.map((item) => item.id)).toEqual(["first", "next"]);
});

test("compact mode keeps the latest thought inside activity while calls run", () => {
  const onlyThought = [user("start"), thought("t", "Checking", false)];
  expect(compactTurn(onlyThought, 1, false)).toEqual({ count: 1, failed: 0, header: 1 });
  expect(onlyThought.map((row) => row.key)).toEqual(["start"]);

  const runningTool: Row = {
    key: "live",
    item: { kind: "tool", id: "live", title: "bash", status: "in_progress", diffs: [] },
  };
  const rows: Row[] = [
    user("start"),
    thought("t1", "Earlier note", true),
    tool("read"),
    thought("t2", "Found a complete cache miss in the release job.", true),
    tool("done-after"),
    runningTool,
  ];
  const closed = [...rows];
  expect(compactTurn(closed, 1, false)).toEqual({ count: 5, failed: 0, header: 1 });
  expect(closed.map((row) => row.key)).toEqual(["start"]);
  const finished = [...rows.slice(0, -1), tool("live")];
  compactTurn(finished, 1, false);
  expect(finished).toEqual(closed);

  const expanded = [...rows];
  expect(compactTurn(expanded, 1, true)).toEqual({ count: 5, failed: 0, header: 4 });
  expect(expanded.map((row) => row.key)).toEqual(["start", "live-steps", "t2", "live-steps-done-after"]);
  expect(expanded[1]?.activity?.map((item) => item.id)).toEqual(["t1", "read"]);
  expect(expanded[2]?.liveThought).toBe(true);
  expect(expanded[3]?.activity?.map((item) => item.id)).toEqual(["done-after", "live"]);

  const replied: Row[] = [
    user("start"),
    thought("t2", "Found a complete cache miss.", true),
    tool("read"),
    { key: "reply", item: { kind: "assistant", id: "reply", text: "Here is the fix." } },
  ];
  expect(compactTurn(replied, 1, false)).toEqual({ count: 2, failed: 0, header: 2 });
  expect(replied.map((row) => row.key)).toEqual(["start", "reply"]);
  expect(replied.some((row) => row.liveThought)).toBe(false);
});

test("compact thoughts keep streaming prose behind a disclosure", () => {
  const shortHtml = renderToStaticMarkup(
    createElement(LiveThoughtRow, {
      item: {
        kind: "thought",
        id: "t1",
        text: "Checking cache keys.",
        summary: false,
        startedAt: 0,
        done: false,
      },
      live: true,
    }),
  );
  expect(shortHtml).toContain("Thinking…");
  expect(shortHtml).not.toContain("Checking cache keys.");
  expect(shortHtml).toContain('aria-expanded="false"');

  const longHtml = renderToStaticMarkup(
    createElement(LiveThoughtRow, {
      item: { kind: "thought", id: "t2", text: "x ".repeat(400), summary: false, startedAt: 0, done: true },
      live: false,
    }),
  );
  expect(longHtml).toContain("Thought");
  expect(longHtml).not.toContain("x ".repeat(20));
});

const thought = (id: string, text: string, done: boolean): Row => ({
  key: id,
  item: { kind: "thought", id, text, summary: false, startedAt: 0, done },
});

describe("the air above a transcript row", () => {
  test("a turn starts and ends on the wide gap, its steps sit tight", () => {
    const rows = [user("m1"), tool("c1"), tool("c2"), user("m2")];
    expect(rowGap(rows, 0)).toBe(0);
    // A sent bubble ends on its own 24px time line, so the turn under it takes the narrow gap.
    expect(rowGap(rows, 1)).toBe(12);
    expect(rowGap(rows, 2)).toBe(4);
    // The message that starts the next turn takes the wide gap again.
    expect(rowGap(rows, 3)).toBe(28);
  });

  test("the first line under a divider sits on the narrow gap", () => {
    const rows: Row[] = [
      { key: "n", item: { kind: "notice", id: "n", text: "Compacted", tone: "info" } },
      tool("c1"),
      { key: "w", item: { kind: "user", id: "w", text: "A delegate finished", wake: true } },
      tool("c2"),
    ];
    expect(rowGap(rows, 1)).toBe(12);
    expect(rowGap(rows, 2)).toBe(12);
    // A wake divider is the turn's own first line: the work under it sits on it.
    expect(rowGap(rows, 3)).toBe(12);
    const continued: Row = {
      key: "c",
      item: { kind: "user", id: "c", text: "Continued after compaction", continued: true },
    };
    expect(rowGap([tool("last"), continued], 1)).toBe(12);
    expect(estimatedRowHeight(continued)).toBe(28);
  });

  test("an answer's footer sits 16px under it, and an opened fold 8px over its steps", () => {
    const reply: Row = { key: "r", item: { kind: "assistant", id: "r", text: "Done." } };
    const end: Row = { key: "e", item: { kind: "turnEnd", id: "e", outcome: "completed" } };
    expect(rowGap([reply, end], 1)).toBe(16);
    const wake: Row = {
      key: "wake",
      item: { kind: "user", id: "wake", wake: true, text: "Delegate finished: Review" },
    };
    expect(rowGap([reply, end, wake], 1)).toBe(4);
    expect(rowGap([reply, end, wake], 2)).toBe(4);
    const fold = { key: "f", fold: { key: "f" } } as Row;
    expect(rowGap([fold, tool("c1")], 1)).toBe(4);
    expect(rowGap([{ key: "w", working: {} } as Row, { key: "steps", activity: [] }], 1)).toBe(4);
    expect(rowGap([fold, reply], 1)).toBe(8);
    const steered: Row = { key: "s", item: { kind: "user", id: "s", text: "pivot", steered: true } };
    expect(rowGap([fold, steered], 1)).toBe(16);
    expect(rowGap([fold, user("m2")], 1)).toBe(28);
  });

  test("open and closed folds keep the same header without a trailing rule", () => {
    for (const open of [false, true]) {
      const fold = {
        key: "f",
        open,
        answered: false,
        elapsedMs: 300,
        steps: 1,
        tools: 1,
        failed: 0,
        files: 0,
      };
      const html = renderToStaticMarkup(createElement(TurnFoldRow, { fold, onToggle: () => {} }));
      expect(html).toContain(`aria-expanded="${open}"`);
      expect(html).toContain("Worked");
      expect(html).toContain("1s");
      expect(html).not.toContain("after:bg-border");
    }
  });
});

describe("the height a row is reserved at", () => {
  test("a sent message is its bubble and the time line under it", () => {
    // 12px of padding each way, one 24px line, then the line the time keeps.
    expect(estimatedRowHeight(user("m1"))).toBe(12 * 2 + 24 + 24);
    // Pictures and files add their chip row above the bubble.
    expect(estimatedRowHeight(user("m1", "hi")) + 32).toBe(
      estimatedRowHeight({
        key: "m2",
        item: { kind: "user", id: "m2", text: "hi", attachments: [{ kind: "file", name: "a.ts" }] },
      }),
    );
  });

  test("the turn's own lines are the heights they are drawn at", () => {
    expect(
      estimatedRowHeight({ key: "working", working: { steps: 0, expanded: false, stepKey: "test" } }),
    ).toBe(28);
  });

  test("the live list reserves each row up to its scroll cap", () => {
    for (const count of [1, 3, LIVE_LIST_CAP, 500]) {
      const steps = Array.from({ length: count }, (_, i) => ({
        kind: "assistant" as const,
        id: String(i),
        text: "Progress",
      }));
      expect(estimatedRowHeight({ key: "live-steps", activity: steps })).toBe(
        Math.min(count, LIVE_LIST_CAP) * 32,
      );
    }
  });

  test("keeps the height of a collapsed thought stable as its text streams", () => {
    expect(estimatedRowHeight(thought("t", "one line", false))).toBe(24);
    expect(estimatedRowHeight(thought("t", "x".repeat(2_000), false))).toBe(24);
    expect(estimatedRowHeight(thought("t", "x".repeat(2_000), true))).toBe(24);
    expect(estimatedRowHeight({ ...thought("t", "Checking cache keys.", false), liveThought: true })).toBe(
      28,
    );
    expect(
      rowGap(
        [
          { key: "w", working: {} } as Row,
          { ...thought("t", "Checking cache keys.", false), liveThought: true },
        ],
        1,
      ),
    ).toBe(4);
  });

  test("a row's estimate and its gap are the whole size it mounts at", () => {
    const rows: Row[] = [
      tool("c0"),
      user("m1"),
      { key: "working", working: { steps: 0, expanded: false, stepKey: "test" } },
    ];
    const reserved = rows.map((row, i) => rowGap(rows, i) + estimatedRowHeight(row));
    expect(reserved[1]).toBe(28 + 12 * 2 + 24 + 24);
    expect(reserved[2]).toBe(12 + 28);
  });

  test("a footer nothing draws takes no room, gap included", () => {
    const rows = [user("m1"), { key: "end" } as Row];
    expect(estimatedRowHeight(rows[1], true)).toBe(0);
  });
});

describe("a notice queued behind a running turn (issue 3709)", () => {
  const thread = (queue: { id: string; text: string }[]) => ({
    ...emptyThread("s", "/p"),
    turn: { kind: "user" as const, startedAt: 0 },
    queue,
  });

  test("a steer and queued follow-up both precede the live timer", () => {
    const rows = [
      user("start"),
      { key: "steer", item: { kind: "user", id: "s", text: "also", steered: true } } as Row,
    ];
    const live = { key: "working", working: { steps: 1, tools: 1, stepKey: "start", expanded: false } };
    rows.push(...queueRows(thread([{ id: "q", text: "next" }]), [], live));
    expect(rows.map((row) => row.key)).toEqual(["start", "steer", "queued-q", "working"]);
  });

  test("a pull request notice is a divider row, never a bubble, and shows no marker", () => {
    const rows = queueRows(
      thread([
        { id: "q1", text: withPullMark("Pull request #3678: Already merged") },
        { id: "q2", text: "and fix the tests" },
        { id: "q3", text: withWorkflowMark("Workflow review: done\nthree agents") },
      ]),
      [],
    );
    expect(rows.map((r) => r.key)).toEqual(["queued-q1", "queued-q2", "queued-q3"]);
    expect(rows[0]?.queueNotice?.line).toBe("Pull request #3678: Already merged");
    expect(rows[0]?.queued).toBeUndefined();
    // The user's own message keeps its bubble, numbered among the messages only.
    expect(rows[1]?.queued?.index).toBe(0);
    expect(rows[1]?.queued?.count).toBe(1);
    expect(rows[2]?.queueNotice?.line).toBe("Workflow review: done");
    for (const row of rows) expect(JSON.stringify(row)).not.toContain("<!--" + " rustcode");
  });

  test("a held queue of notices is resumable but counts no messages", () => {
    const held = {
      ...thread([{ id: "q1", text: withPullMark("Pull request #1: Merged") }]),
      turn: undefined,
      queueHeld: true,
    };
    const rows = queueRows(held, []);
    expect(rows.map((r) => r.key)).toEqual(["queued-q1", "queue-resume"]);
    expect(rows[1]?.resume?.count).toBe(0);
  });

  test("a hidden marker is never drawn as text in a sent message either", () => {
    expect(stripMarks("Pull request #1: Merged\n\n<!-- rustcode:pull -->")).toBe("Pull request #1: Merged");
    const markup = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(UserRow, {
          item: { kind: "user", id: "u", text: "hello\n\n<!-- rustcode:resumed -->" },
        }),
      ),
    );
    expect(markup).toContain("hello");
    expect(markup).not.toContain("rustcode:resumed");
  });
});

describe("a steered message (issue 3711)", () => {
  test("is drawn once: its bubble says Steered, and no divider repeats it", () => {
    let state: ThreadState = { ...emptyThread("s", "/p"), turn: { kind: "user", startedAt: 0 } };
    state = appendSteer(state, "dont cut new release", 1000);
    // The note stays on the thread, and none of it is a transcript row of its own.
    expect(state.steers).toHaveLength(1);
    const rows = queueRows(state, []);
    expect(rows.some((r) => "steerNote" in r)).toBe(false);
    const item = state.items[0];
    if (item?.kind !== "user") throw new Error("not a message");
    const markup = renderToStaticMarkup(
      createElement(TooltipProvider, null, createElement(UserRow, { item })),
    );
    expect(markup.split("Steered").length - 1).toBe(1);
    expect(markup).not.toContain("↳");
    expect(markup).toContain("·");
  });

  test("consecutive user bubbles soften the inner corners they share", () => {
    const first = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(UserRow, { item: { kind: "user", id: "1", text: "first" }, before: true }),
      ),
    );
    const second = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(UserRow, { item: { kind: "user", id: "2", text: "second" }, after: true }),
      ),
    );
    expect(first).toContain("rounded-br-md");
    expect(first).not.toContain("rounded-tr-md");
    expect(second).toContain("rounded-tr-md");
    expect(second).not.toContain("rounded-br-md");
  });
});

test("detailed history retains every call in order without absorbing text", () => {
  const calls = Array.from({ length: 20 }, (_, i) => tool(String(i)));
  const rows = [...calls, thought("note", "Checking", true), tool("last")];
  listActivityRuns(rows, "detailed");
  expect(rows.map((row) => row.key)).toEqual(["calls-0", "note", "calls-last"]);
  expect(rows[0]?.activity?.map((item) => item.id)).toEqual(calls.map((row) => row.key));
});

test("compact history scrolls mixed steps together and leaves the reply outside", () => {
  const update: Row = { key: "update", item: { kind: "assistant", id: "update", text: "Checking" } };
  const folded = [tool("first"), update, thought("t", "Review", true), tool("last")].map((row) => ({
    ...row,
    inFold: "fold-end",
  }));
  const reply: Row = { key: "reply", item: { kind: "assistant", id: "reply", text: "Done" } };
  const rows = [...folded, reply, tool("live")];
  listActivityRuns(rows, "compact");
  expect(rows.map((row) => row.key)).toEqual(["calls-first", "reply", "live"]);
  expect(rows[0]?.activity?.map((item) => item.id)).toEqual(["first", "update", "t", "last"]);
});

test("live movement follows the visible position and carries unfinished travel across wraps", () => {
  expect(workingTravel(658, 658, 0)).toBe(0);
  expect(workingTravel(300, 324, -6)).toBe(-30);
  expect(workingTravel(324, 300, -24)).toBe(0);
  expect(workingTravel(300, 700, 0)).toBe(-40);
});

test("visibleTurnRange binary-searches reading and visible turns", () => {
  const turns = [{ row: 0 }, { row: 2 }, { row: 4 }, { row: 6 }];
  const starts = [
    { start: 0 },
    { start: 50 },
    { start: 100 },
    { start: 150 },
    { start: 200 },
    { start: 250 },
    { start: 300 },
  ];
  expect(visibleTurnRange(turns, starts, 0, 120)).toEqual({ at: 0, onScreen: 1 });
  expect(visibleTurnRange(turns, starts, 150, 280)).toEqual({ at: 1, onScreen: 2 });
  expect(visibleTurnRange(turns, starts, 116, 200)).toEqual({ at: 1, onScreen: 1 });
  expect(visibleTurnRange(turns, starts, 350, 500)).toEqual({ at: 3, onScreen: 3 });
});
