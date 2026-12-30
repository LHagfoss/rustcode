// A tool row's own line: it stays one line while it runs, and what a call
// printed is only ever in the card it opens, labelled as an output.

import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseSessionUpdate } from "../acp/types";
import type { Link } from "../state/orchestration";
import { useApp } from "../state/store";
import { applyUpdate, beginTurn, emptyThread, finishTurn, type TranscriptItem } from "../state/thread";
import { ToolDetail, ToolRow, TurnEndRow, TurnFoldRow, UserRow, WakeRow } from "./Rows";

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

/** The row the app draws for one `npm test` call, after the updates given and its turn's end. */
const call = (bodies: Record<string, unknown>[], end = true): ToolItem => {
  let state = beginTurn(emptyThread("s", "/p"), "go");
  state = applyUpdate(
    state,
    parseSessionUpdate({
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "b1",
        title: "npm test",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "npm test", description: "Run the unit tests" },
      },
    } as never),
  );
  for (const body of bodies) {
    state = applyUpdate(
      state,
      parseSessionUpdate({
        sessionId: "s",
        update: { sessionUpdate: "tool_call_update", toolCallId: "b1", ...body },
      } as never),
    );
  }
  if (end) state = finishTurn(state, "completed");
  const item = state.items.find((i) => i.id === "b1");
  if (item?.kind !== "tool") throw new Error("the call is not a row");
  return item;
};

const render = (el: ReactElement) => renderToStaticMarkup(createElement(Tooltip.Provider, null, el));
const drawn = (item: ToolItem) => render(createElement(ToolRow, { item, cwd: "/p" }));
const detail = (item: ToolItem) => render(createElement(ToolDetail, { item }));
const runningMarks = (markup: string) => markup.split("rc-icon-pulse").length - 1;

const backgrounded = {
  status: "completed",
  content: [
    {
      type: "content",
      content: {
        type: "text",
        text: "```console\nCommand running in background with ID: bc82qcgu4. Output is written to /tmp/tasks/bc82qcgu4.output.\n```",
      },
    },
  ],
  _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } } },
};

describe("a tool row while it runs", () => {
  test("stays one line: what it printed is not drawn under it", () => {
    const item = call(
      [{ content: [{ type: "content", content: { type: "text", text: "bun test v1.3.14\n✓ 24 pass\n" } }] }],
      false,
    );
    const markup = drawn(item);
    expect(runningMarks(markup)).toBe(1);
    // The row, then nothing: no output block under the line the spinner is on.
    expect(markup).not.toContain("bun test v1.3.14");
    expect(markup).not.toContain("<pre");
  });

  test("says the call, never its description as if it were output", () => {
    const markup = drawn(call([], false));
    expect(markup).toContain("npm test");
    expect(markup).not.toContain("Run the unit tests");
  });
});

describe("a command the harness backgrounded", () => {
  test("stops spinning when the call returns and says where its work went", () => {
    const item = call([backgrounded]);
    const markup = drawn(item);
    expect(runningMarks(markup)).toBe(0);
    expect(markup).toContain("Started in background");
  });

  test("prints the task's answer without the fence the harness wrapped it in", () => {
    const markup = detail(call([backgrounded]));
    expect(markup).toContain("Command running in background with ID: bc82qcgu4.");
    expect(markup).not.toContain("```");
  });
});

describe("a call's detail", () => {
  test("names the command, and never passes it off as the output", () => {
    const markup = detail(call([], false));
    expect(markup).toContain(">Command<");
    expect(markup).toContain("npm test");
    expect(markup).not.toContain(">Output<");
    // The description is the row's summary already; the body does not repeat it as JSON.
    expect(markup).not.toContain("{");
  });

  test("a command that failed says its exit code in the danger colour", () => {
    const markup = detail({ ...call([], false), output: "boom", exitCode: 2 });
    expect(markup).toContain(">Output<");
    expect(markup.replaceAll("<!-- -->", "")).toContain(`text-danger">Exit code 2`);
  });

  test("an MCP call lists its arguments as rows, not one JSON blob", () => {
    const item: ToolItem = {
      kind: "tool",
      id: "m1",
      title: "mcp__linear__create_issue",
      status: "completed",
      input: { title: "Bug", labels: ["a"], priority: 2 },
      diffs: [],
    };
    const markup = detail(item);
    expect(markup).toContain(">Arguments<");
    expect(markup).toContain(">title</dt>");
    expect(markup).toContain(">Bug</dd>");
    expect(markup).toContain(">2</dd>");
    expect(markup).not.toContain('"title"');
  });

  test("says there is no output when the call printed nothing", () => {
    const item = call([], false);
    expect(detail({ ...item, input: undefined })).toContain("No output");
  });
});

describe("a tool row whose call is over (issue 3711)", () => {
  const open = call([{ status: "in_progress" }], false);

  test("spins while its turn runs, and settles when no call is in flight", () => {
    expect(runningMarks(drawn(open))).toBe(1);
    // The thread is not running: nothing is in flight, so the row does not spin for good.
    const idle = renderToStaticMarkup(
      createElement(ToolRow, { item: open, cwd: "/p", threadId: "no-such-thread" }),
    );
    expect(runningMarks(idle)).toBe(0);
  });

  test("detailed failures preview only additional output", () => {
    const state = useApp.getInitialState();
    const { activityDetail } = state;
    try {
      state.activityDetail = "detailed";
      const item = { ...call([]), status: "failed" as const, output: "Build failed\n" };
      expect(drawn(item)).not.toContain("<pre");
      expect(drawn(item)).toContain("Build failed");
      expect(drawn({ ...item, output: `${item.output}More detail` })).toContain("More detail");
    } finally {
      state.activityDetail = activityDetail;
    }
  });

  test("a failed call says why, with the harness's error wrapper taken off", () => {
    const failed = call(
      [
        {
          status: "failed",
          content: [
            {
              type: "content",
              content: {
                type: "text",
                text: "<tool_use_error>Error calling tool (mcp__rustcode__start_session): </tool_use_error>",
              },
            },
          ],
        },
      ],
      false,
    );
    const markup = drawn(failed);
    expect(markup).not.toContain("tool_use_error");
    expect(markup).toContain("The tool gave no reason");
    expect(detail(failed)).not.toContain("tool_use_error");
  });
});

test("large wakes keep failures and questions visible above a counted disclosure", () => {
  const done = Array.from(
    { length: 23 },
    (_, i) => `Delegate finished: Task ${i}\n- link_id a${i} · done · “Task ${i}”`,
  );
  const failed = "Delegate failed: B\n- link_id b · failed · “B”\n  answer: Offline";
  const opened = render(createElement(WakeRow, { text: done, expanded: true }));
  expect(opened).toContain("Show 17 more");
  expect(opened).toContain("Task 5");
  expect(opened).not.toContain("Task 6");
  const batch = [
    "24 delegates finished · 1 failed",
    ...[...done, failed].map((s) => s.slice(s.indexOf("\n"))),
  ].join("");
  for (const [text, expected] of [
    [batch, "Offline"],
    [[...done, "Delegate stalled: Build"], "Build"],
    [[...done, failed], "Offline"],
    [[...done, "Delegate asks: Review"], "Review"],
  ] as const) {
    const markup = render(createElement(WakeRow, { text }));
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain(expected);
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain("23 others finished");
    expect(markup).not.toContain("Task 0");
  }
});

test("expanded wakes list each named stall once without inventing thread links", () => {
  const stalls =
    "2 delegates stalled\n- Delegate “Build” has made no progress for 12m\n- Delegate “Ship” has made no progress for 8m";
  for (const text of [
    stalls,
    ["Delegate asks: Review", stalls],
    ["Delegate stalled: Build", "Delegate stalled: Ship"],
  ]) {
    const markup = render(createElement(WakeRow, { text, expanded: true }));
    expect(markup).toContain(
      Array.isArray(text) && text[0]?.includes("asks") ? "3 delegate updates" : "2 delegate updates",
    );
    expect(markup.match(/Build|Ship/g)).toEqual(["Build", "Ship"]);
    expect(markup.match(/<button/g)).toHaveLength(1);
  }
});

test("wake rows disclose adjacent results without a divider or a hidden failure", () => {
  const done = "Delegate finished: A\n- link_id a · done · “A” · Pi · worked 1m";
  const failed = "Delegate failed: B\n- link_id b · failed · “B” · Codex · worked 2m\n  answer: Offline";
  const combined = render(createElement(WakeRow, { text: done + failed.slice(failed.indexOf("\n")) }));
  expect(combined).toContain('aria-expanded="true"');
  expect(combined).toContain("Offline");
  const group = render(createElement(WakeRow, { text: [done, failed], expanded: true }));
  expect(group).toContain('aria-expanded="true"');
  expect(group).toContain("2 delegate updates");
  expect(group).toContain("1 other finished");
  expect(group).toMatch(/Failed.*Offline/);
  expect(group).not.toContain(">Done<");
  const closed = render(createElement(WakeRow, { text: [done, failed], expanded: false }));
  expect(closed).toContain('aria-expanded="false"');
  expect(closed).toContain('>2 delegates · <span class="text-danger">1 failed</span>');
  expect(closed).not.toMatch(/text-danger[^>]*>2 delegates/);
  expect(closed).toContain("A, B");
  expect(closed).toContain("2m");
  expect(closed).not.toContain("Offline");
  expect(group).not.toContain("bg-border");
  const success = render(createElement(WakeRow, { text: done }));
  expect(success).toMatch(/Done.*· 1m.*· Pi/);
  const single = render(createElement(WakeRow, { text: failed }));
  expect(single).toMatch(/<span class="[^"]*overflow-wrap:anywhere[^"]*">Offline<\/span>/);
  expect(single).not.toContain("line-clamp");
  expect(single).not.toContain("<button");
  expect(single).toMatch(/Failed.*· 2m.*· Codex/);
});

test("single wakes open known sessions or unique links directly and keep unavailable outcomes as text", () => {
  const state = useApp.getInitialState();
  const { sessions, links, connectedHosts } = state;
  const link: Link = {
    id: "p/1",
    target: "child",
    orchestrator: "p",
    orchestratorTitle: "Parent",
    targetTitle: "Review",
    state: "done",
    message: "Review the code",
    createdAt: 1,
  };
  const message = (id: string, session?: string) =>
    `Delegate finished: Review\n- link_id ${id} · done · “Review · Pi” · Pi · worked 1m${session ? ` · session ${session}` : ""}`;
  const detail = (id: string, session?: string) =>
    render(createElement(WakeRow, { text: message(id, session) }));
  try {
    state.sessions = ["child", "other", "remote/child"].map((id) => ({ id, title: "Review", cwd: "/p" }));
    state.connectedHosts = [];
    state.links = { ...links, links: [link, { ...link, id: "p/2", legacyId: "old" }] };
    for (const html of [detail("pruned", "child"), detail("p/1"), detail("old")]) {
      expect(html.match(/<button/g)).toHaveLength(1);
      expect(html).not.toContain("aria-expanded");
      expect(html).toContain("Open thread");
      expect(html).toContain("/harnesses/pi.svg");
      expect(html.match(/\bPi\b/g)).toHaveLength(1);
      expect(html).toContain("1m");
      expect(html).toContain("Done");
    }
    const ask = () =>
      render(
        createElement(WakeRow, {
          text: "Delegate asks: Review\n- link_id p/1 · needs_user · “Review” · session child",
        }),
      );
    expect(ask()).toContain("Asked for input");
    expect(ask()).not.toContain("Needs you");
    expect(ask()).toContain("Open thread");
    state.sessions = state.sessions.map((s) => (s.id === "child" ? { ...s, status: "needs_input" } : s));
    expect(ask()).toContain("Asked for input");
    link.state = "working";
    expect(ask()).toContain("Needs you");
    link.state = "needs_user";
    expect(ask()).toContain("Needs you");
    const { threads, sessions: activeSessions } = state;
    const first = {
      kind: "user",
      id: "first",
      text: "Delegate asks: Review\n- link_id p/1 · needs_user · “Review” · session child",
      wake: true,
    } as const;
    const second = { ...first, id: "second", steered: true };
    const parent = emptyThread("p", "/p");
    const row = (item: typeof first | typeof second) => render(createElement(UserRow, { item }));
    try {
      state.threads = { ...threads, p: parent };
      parent.items = [first];
      expect(row(first)).toContain("Needs you");
      parent.items = [first, second, { ...first, id: "third", text: first.text.replace("child", "other") }];
      expect(row(first)).toContain("Asked for input");
      expect(row(second)).toContain("Needs you");
      parent.queue = [{ id: "queued", text: first.text, wake: true }];
      expect(row(second)).toContain("Asked for input");
      expect(ask()).toContain("Needs you");
      parent.queue = [];
      link.state = "working";
      state.sessions = sessions;
      expect(row(first)).toContain("Asked for input");
      expect(row(second)).toContain("Asked for input");
      link.state = "needs_user";
    } finally {
      state.sessions = activeSessions;
      state.threads = threads;
    }
    const group = render(
      createElement(WakeRow, {
        text: [message("p/1").replace("· done ·", "· failed ·"), "Delegate asks: Help"],
        expanded: true,
      }),
    );
    expect(group.match(/<button/g)).toHaveLength(2);
    expect(group).toContain("Open thread");
    expect(group).toContain("Needs you");
    state.links = {
      ...state.links,
      links: [...state.links.links, { ...link, id: "p/3", legacyId: "old", target: "other" }],
    };
    for (const html of [
      detail("old"),
      detail("unknown"),
      detail("p/1", "missing"),
      detail("p/1", "constructor"),
      detail("remote", "remote/child"),
    ]) {
      expect(html).not.toContain("<button");
      expect(html).toContain("Review · Pi");
      expect(html).toContain("Done");
    }
  } finally {
    Object.assign(state, { sessions, links, connectedHosts });
  }
});

test("cancelled and interrupted delegates are stopped, and stalled delegates keep their own label", () => {
  for (const state of ["cancelled", "interrupted"]) {
    const text = `Delegate finished: Review\n- link_id p/1 · ${state} · “Review”`;
    const single = render(createElement(WakeRow, { text }));
    expect(single).toContain("Stopped");
    expect(single).not.toContain("finished");
    expect(render(createElement(WakeRow, { text, expanded: true }))).toBe(single);
  }
  const stalled = render(createElement(WakeRow, { text: "Delegate stalled: Check build" }));
  expect(stalled).toContain("Delegate stalled: Check build");
  expect(stalled).not.toContain("<button");
  const asking = render(createElement(WakeRow, { text: "Delegate asks: Review" }));
  expect(asking).toContain("Review");
  expect(asking).toContain("Needs you");
  expect(asking).not.toContain("<button");
});

test("a folded tool row renders as a flat non-expandable line unless detailed or searched", () => {
  const state = useApp.getInitialState();
  const { activityDetail } = state;
  try {
    state.activityDetail = "compact";
    const item = call([]);
    const flat = render(createElement(ToolRow, { item, cwd: "/p", foldKey: "fold-e" }));
    expect(flat).toContain("npm test");
    expect(flat).not.toContain("<button");
    expect(flat).not.toContain("aria-expanded");
    const grouped = render(createElement(ToolRow, { item, cwd: "/p", foldKey: "tools-a" }));
    expect(grouped).toContain('aria-expanded="false"');
    const searched = render(createElement(ToolRow, { item, cwd: "/p", foldKey: "fold-e", query: "npm" }));
    expect(searched).toContain('aria-expanded="false"');
    state.activityDetail = "detailed";
    const detailed = render(createElement(ToolRow, { item, cwd: "/p", foldKey: "fold-e" }));
    expect(detailed).toContain('aria-expanded="false"');
  } finally {
    state.activityDetail = activityDetail;
  }
});

test("an unanswered finished fold uses WorkingRow without a trailing whisker", () => {
  const fold = {
    key: "fold-bg",
    open: false,
    elapsedMs: 432000,
    steps: 4,
    tools: 4,
    failed: 0,
    files: 0,
    answered: false,
    summary: "Ran 4 commands",
    time: 123456789,
  };
  const html = render(createElement(TurnFoldRow, { fold, onToggle: () => {} }));
  expect(html).toContain("Worked");
  expect(html).toContain("7m 12s");
  expect(html).toContain("Ran 4 commands");
  expect(html).not.toContain("after:w-10");
});

test("a failed fold announces the failure once and keeps footer content", () => {
  const fold = {
    key: "e",
    open: false,
    elapsedMs: 57000,
    steps: 1,
    tools: 1,
    failed: 1,
    files: 0,
    answered: false,
    failedTurn: true,
  };
  const header = render(createElement(TurnFoldRow, { fold, onToggle: () => {} }));
  expect(header).toMatch(/text-danger.*>Failed<.*> after <.*>57s</);
  expect(header).toContain('aria-expanded="false"');
  const item = { kind: "turnEnd", id: "e", at: 123456789, outcome: "failed" } as const;
  expect(render(createElement(TurnEndRow, { item }))).toContain("The turn failed");
  const footer = render(createElement(TurnEndRow, { item, folded: true, changes: "Changes" }));
  expect(footer).toContain("Changes");
  expect(footer).not.toContain("The turn failed");
});

test("an open mixed result counts all the updates and names each exception", () => {
  const text = [
    "Delegate failed: A\n- link_id a · failed · “A”\n  answer: Offline",
    "Delegate finished: B",
    "Delegate asks: C",
    "Delegate stalled: D",
  ];
  const opened = render(createElement(WakeRow, { text }));
  expect(opened).toContain("4 delegate updates");
  expect(opened).toMatch(/Needs you.*Offline.*Stalled.*1 other finished/);
  const closed = render(createElement(WakeRow, { text, expanded: false }));
  expect(closed.replace(/<[^>]+>/g, "")).toContain("4 delegates · 1 failed · 1 asked · 1 stalled");
});

test("longer answers without steps keep their duration in the footer", () => {
  const footer = (elapsedMs: number, folded = false) =>
    render(
      createElement(TurnEndRow, {
        item: { kind: "turnEnd", id: "e", outcome: "completed", at: 123456789, elapsedMs },
        reply: "Reply",
        folded,
      }),
    );
  expect(footer(7000)).toContain(" · 7s");
  expect(footer(7000, true)).not.toContain(" · 7s");
  expect(footer(4000)).not.toContain(" · 4s");
});

test("a legacy failure count survives alongside individually named updates", () => {
  for (const text of [
    ["2 delegates failed", "Delegate finished: Build"],
    ["2 delegates failed", "Delegate asks: Check", "Delegate stalled: Review"],
    ["Delegate finished: Build", "2 delegates need you", "Delegate finished: Run"],
  ]) {
    const expected = text[0]?.includes("failed") ? /2 (?:delegates )?failed/ : /2 delegates need you/;
    for (const expanded of [true, false]) {
      const row = render(createElement(WakeRow, { text, expanded }));
      expect(row.replace(/<[^>]+>/g, "")).toMatch(expected);
    }
  }
});
