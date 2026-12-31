import { expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import { type Link, wakeMessage } from "../state/orchestration";
import { useApp } from "../state/store";
import { emptyThread, type ToolItem } from "../state/thread";
import { type ThreadAction, threadActions } from "../state/transcriptDelegates";
import { DelegatePreview, DelegateTree } from "./DelegateTree";
import { launchOrder, StartedThreadsRow } from "./StartedThreadsRow";
import type { Row } from "./Transcript";
import { insertThreadStatus } from "./transcriptRequests";

const machine = "0123456789abcdef0123456789abcdef";
const start: ToolItem = {
  kind: "tool",
  id: "call",
  title: "mcp__rustcode__start_thread",
  status: "in_progress",
  input: { title: "Review", prompt: "Read the diff", machine, harness: "codex" },
  diffs: [],
};

const link: Link = {
  id: "parent/1",
  orchestrator: "parent",
  orchestratorTitle: "Parent",
  target: "child",
  targetTitle: "Review",
  message: "Read the diff",
  started: true,
  state: "needs_user",
  createdAt: 1,
};

function render(actions: ThreadAction[]) {
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <StartedThreadsRow actions={actions} Detail={() => null} />
    </Tooltip.Provider>,
  );
}

test("a start stays inspectable until it has a target and never claims a failed launch succeeded", () => {
  const action = (item: ToolItem) => threadActions([item], [], true).get(item.id)!;
  expect(action(start)).toMatchObject({ title: "Review", launch: "starting", check: start });
  const pending = render([action(start)]);
  expect(pending).toContain(">Starting<");
  expect(pending).not.toContain("Working");
  expect(pending).not.toContain(machine);
  const failed = action({ ...start, status: "failed", output: "Connection lost" });
  expect(failed.check?.output).toBe("Connection lost");
  expect(render([failed])).toContain("Launch failed · Connection lost");
  const completed = { ...start, status: "completed" as const };
  expect(action(completed).status).toBe("No thread ID returned");
  expect(threadActions([completed], [link], true).get(completed.id)).toMatchObject({
    target: "child",
    link,
  });
  expect(action({ ...completed, output: '{"thread_id":"child"}' })).toMatchObject({
    target: "child",
    launch: "started",
    check: undefined,
  });
});

test("starting, queued and working stay distinct in a row and in the folded summary", () => {
  const starting = threadActions([start], [], true).get(start.id)!;
  const queued = { id: "queued", link: { ...link, state: "queued" as const } };
  const working = { id: "working", link: { ...link, target: "other", state: "working" as const } };
  const row = render([queued]);
  expect(row).toContain(">Queued<");
  expect(row).not.toContain("Working");
  expect(row).not.toContain("Show beside this thread");
  expect(row).toContain('aria-label="Stop Review"');
  expect(row).not.toContain('aria-label="Remove Review"');
  expect(render([working])).toContain(">Working<");
  const summary = render([starting, queued, working]);
  expect(summary).toContain("1 starting");
  expect(summary).toContain("1 queued");
  expect(summary).toContain("1 working");
});

test("only known online children can open or show beside the parent", () => {
  const state = useApp.getInitialState();
  const { sessions, threads, connectedHosts } = state;
  const row = (target: string) => render([{ id: "call", link: { ...link, target } }]);
  try {
    state.sessions = ["child", "remote/child"].map((id) => ({ id, title: "Review", cwd: "/p" }));
    state.threads = { loaded: { ...emptyThread("loaded", "/p"), load: { phase: "loaded" } } };
    state.connectedHosts = [];
    for (const target of ["missing", "remote/child"]) {
      const html = row(target);
      expect(html).toContain("Needs you");
      expect(html).toContain("Stop Review");
      expect(html).not.toContain("Open Review");
      expect(html).not.toContain("Show beside this thread");
      const launch = { id: "call", target, title: "Review", launch: "started" as const };
      expect(render([launch])).not.toContain("<button");
      expect(render([{ ...launch, check: start }])).toContain("Inspect Review");
    }
    const working = render([{ id: "call", link: { ...link, state: "working" } }]);
    expect(working).toMatch(/<button[^>]*after:inset-0[^>]*aria-label="Open Review/);
    expect(working).toContain('aria-label="Stop Review"');
    state.connectedHosts = ["remote"];
    for (const target of ["child", "loaded", "remote/child"]) {
      const html = row(target);
      expect(html).toContain("Open Review");
      expect(html).toContain("Show beside this thread");
    }
  } finally {
    Object.assign(state, { sessions, threads, connectedHosts });
  }
});

test("delegate preview and tree only open known online threads", () => {
  const state = useApp.getInitialState();
  const { sessions, links, connectedHosts } = state;
  try {
    state.sessions = ["child", "remote/child"].map((id) => ({ id, title: "Review", cwd: "/p" }));
    state.connectedHosts = [];
    for (const target of ["missing", "remote/child", "child"]) {
      state.links = { ...links, links: [{ ...link, target, answer: "Reviewed" }] };
      const preview = renderToStaticMarkup(<DelegatePreview threadId="parent" />);
      const tree = renderToStaticMarkup(<DelegateTree threadId="parent" />);
      for (const html of [preview, tree]) {
        expect(html).toContain(">Review<");
        expect(html).toContain("Needs you");
      }
      expect(preview.includes("<button")).toBe(target === "child");
      expect(tree.includes('aria-label="Open Review"')).toBe(target === "child");
      expect(tree).toContain("Show Review");
    }
  } finally {
    Object.assign(state, { sessions, links, connectedHosts });
  }
});

test("an old unanswered start stays interrupted during the next turn", () => {
  const actions = threadActions(
    [start, { kind: "turnEnd", id: "end", outcome: "cancelled" }, { ...start, id: "new" }],
    [],
    true,
  );
  expect(actions.get(start.id)?.launch).toBe("interrupted");
  expect(actions.get("new")?.launch).toBe("starting");
  expect(threadActions([start], []).get(start.id)?.launch).toBe("interrupted");
});

test("a link arriving before the tool response replaces the launch and keeps attention visible when folded", () => {
  const active = threadActions([start], [link], true).get(start.id)!;
  const waiting = render([active]);
  expect(waiting).toContain("Needs you");
  expect(waiting).not.toContain("Working");
  expect(waiting).not.toContain("Starting");
  const actions = [
    active,
    { id: "failed", link: { ...link, target: "failed", state: "failed" as const, error: "Offline" } },
    { id: "latest", link: { ...link, target: "working", state: "working" as const } },
  ];
  expect(render(actions)).toContain("1 needs you");
  expect(render(actions)).toContain("1 failed");
  expect(render(actions)).toContain("1 working");
  expect(render(actions.slice(1))).toContain("1 failed");
  const failed = render([actions[1]!]);
  expect(failed).toContain("Offline");
  expect(render([{ id: "call", outcome: "failed", detail: "Offline" }])).not.toContain("Offline");
  expect(failed).toContain('aria-label="Remove Review"');
  expect(failed).not.toContain('aria-label="Stop Review"');
});

test("only a matching failure delivered after launch replaces the inline reason", () => {
  const launch = {
    ...start,
    status: "completed" as const,
    output: JSON.stringify({ link_id: link.id, thread_id: link.target }),
  };
  const failed: Link = {
    ...link,
    id: "parent/1~child",
    legacyId: link.id,
    state: "failed",
    error: "Offline",
    notifiedAt: 2,
  };
  function row(change?: Partial<Link>, before = false, ...others: Link[]) {
    const text = wakeMessage(
      {
        parent: "parent",
        parentTitle: "Parent",
        asking: [],
        settled: [...others, { ...failed, answer: "Offline", ...change }],
      },
      2,
    );
    const wake = { kind: "user" as const, id: "wake", wake: true, text };
    const items = !change ? [launch] : before ? [wake, launch] : [launch, wake];
    return render([...threadActions(items, [failed]).values()]);
  }
  const done = { ...link, id: "parent/2", target: "second", state: "done" } as const;
  expect(row({}, false, done)).not.toContain("Offline");
  expect(row({ id: link.id }, false, done)).not.toContain("Offline");
  expect(row({ answer: "Disk full" }, false, done)).toContain("Offline");
  expect(row()).toContain("Offline");
  expect(row({ answer: "Checking now" })).toContain("Offline");
  expect(row({ target: "other" })).toContain("Offline");
  expect(row({ id: "parent/2" })).toContain("Offline");
  expect(row({}, true)).toContain("Offline");
  expect(row({})).not.toContain("Offline");
  expect(row({ id: link.id })).not.toContain("Offline");
  expect(row({ id: link.id, target: "other" })).toContain("Offline");
});

test("one adjacent delegate question keeps its rail item and the launch controls after answering", () => {
  const message = (asking: Link[], settled: Link[] = []) =>
    wakeMessage({ parent: "parent", parentTitle: "Parent", asking, settled }, 2);
  const text = message([link]);
  const wake = { kind: "user" as const, id: "wake", wake: true, text };
  const action = { id: start.id, link };
  function layout(actions = [action], item = wake, items = [start, item]) {
    const rows: Row[] = [
      { key: "launch", threads: actions },
      { key: item.id, item },
    ];
    insertThreadStatus(rows, items);
    return rows;
  }
  for (const state of ["needs_user", "done"] as const) {
    const rows = layout([{ ...action, link: { ...link, state } }]);
    expect(rows.map((r) => r.key)).toEqual(["launch", "linked", "settled"]);
    expect(rows[0]?.item).toBe(wake);
    const html = render(rows[0]!.threads!);
    expect(html).toContain(state === "done" ? ">Done<" : ">Needs you<");
    if (state === "needs_user") expect(html).toContain("Stop Review");
  }
  for (const rows of [
    layout([action, action]),
    layout([{ ...action, link: { ...link, state: "failed" as const } }]),
    layout([action], { ...wake, wake: false }),
    layout([action], { ...wake, text: text.replace("child", "other") }),
    layout([action], { ...wake, text: text.replace("parent/1", "parent/2") }),
    layout([action], { ...wake, text: message([link, link]) }),
    layout([action], { ...wake, text: message([link], [{ ...link, state: "done" }]) }),
    layout([action], wake, [start, { ...start, id: "other" }, wake]),
  ])
    expect(rows.map((r) => r.key)).toContain("wake");
});

test("a group counts each target once and never attributes another thread’s status to the newest title", () => {
  const active = { ...link, state: "working" as const };
  const done = { ...link, id: "parent/2", target: "second", targetTitle: "Latest", state: "done" as const };
  const actions = [
    { id: "start", link: active },
    {
      id: "follow",
      link: { ...active, id: "parent/3", started: false, state: "done" as const, createdAt: 2 },
    },
    { id: "latest", link: done },
  ];
  const row = render(actions);
  expect(row).toContain('aria-expanded="false"');
  expect(row).toContain("2 delegates");
  expect(row).toContain("1 working");
  expect(row).toContain("1 done");
  expect(row).not.toContain(">Latest<");
  expect(row).not.toContain(">Review<");
  expect(render(actions.slice(0, 2))).toContain(">Review<");
  expect(render([actions[2]!])).toContain(">Done<");
});

test("completed launches stay distinct from wake summaries and missing targets do not invent failures", () => {
  const done = { ...link, state: "done" as const };
  const actions = [
    { id: "one", link: done },
    { id: "two", link: { ...done, id: "parent/2", target: "second" } },
  ];
  const row = render(actions);
  expect(row.replace(/<[^>]+>/g, "")).toBe("Started 2 delegates");
  expect(row).not.toContain("failed");
  const unknown = render([...actions, { id: "other", launch: "unknown", check: start }]);
  expect(unknown).toContain("1 unknown");
  expect(unknown).not.toContain("failed");
});

test("a later failure keeps the launch count, but a failed start does not", () => {
  const done = { id: "one", link: { ...link, state: "done" as const } };
  const summary = (other: ThreadAction) => render([done, other]).replace(/<[^>]+>/g, "");
  const failed = { ...link, id: "parent/2", target: "second", state: "failed" as const };
  expect(summary({ id: "two", link: failed })).toBe("Started 2 delegates · 1 failed");
  expect(summary({ id: "two", target: "second", outcome: "failed" })).toBe("Started 2 delegates · 1 failed");
  expect(summary({ id: "two", launch: "failed" })).toBe("2 delegates · 1 failed · 1 done");
  expect(summary({ id: "two", target: "second", outcome: "cancelled" })).toBe(
    "Started 2 delegates · 1 stopped",
  );
});

test("recorded outcomes count as delegates while standalone and mixed groups stay threads", () => {
  const recorded = { id: "one", target: "child", outcome: "done" as const };
  const standalone = { id: "two", target: "other", launch: "started" as const };
  expect(render([recorded, { id: "linked", link: { ...link, target: "other" } }])).toContain("2 delegates");
  const failed = { id: "failed", launch: "failed" as const };
  expect(render([recorded, failed])).toContain("2 delegates");
  expect(render([failed, { ...failed, id: "other" }])).toContain("2 threads");
  expect(render([recorded, standalone])).toContain("2 threads");
  expect(render([recorded, standalone, failed])).toContain("3 threads");
  expect(render([standalone, { ...standalone, id: "three", target: "third" }])).toContain("2 threads");
});

test("repeated status checks never take over the title or open raw output", () => {
  const calls: ToolItem[] = [
    { ...start, status: "completed", output: '{"thread_id":"child"}' },
    ...["check1", "check2"].map((id) => ({
      ...start,
      id,
      title: "thread_status",
      input: { thread_id: "child" },
      status: "completed" as const,
      output: '{"delegates":[]}',
    })),
  ];
  const row = render([...threadActions(calls, [link]).values()]);
  expect(row).toContain(">Review<");
  expect(row).not.toContain("Other threads");
  expect(row).not.toContain("Status checked");
  expect(row).not.toContain("delegates");
});

test("a recorded result replaces only its own launch across intervening replies", () => {
  const launch = {
    ...start,
    status: "completed" as const,
    output: JSON.stringify({ link_id: link.id, thread_id: link.target }),
  };
  const reply = { kind: "assistant" as const, id: "reply", text: "Changes pushed" };
  const result = {
    kind: "user" as const,
    id: "result",
    wake: true,
    at: 4,
    text: "Delegate finished: Review\n- link_id parent/1 · done · “Review” · Pi · worked 1m · session child",
  };
  const items = [launch, reply, result];
  const done = { ...link, state: "done" as const, settledAt: 3 };
  function layout(links: Link[], peek = false) {
    const rows: Row[] = [
      { key: "launch", threads: [...threadActions(items, links).values()] },
      { key: reply.id, item: reply },
      { key: result.id, item: result },
    ];
    insertThreadStatus(rows, items, peek);
    return rows;
  }
  for (const links of [[done], []]) {
    const rows = layout(links);
    expect(rows.map((row) => row.key)).toEqual(["reply", "result", "linked", "settled"]);
    expect(rows[1]?.item).toBe(result);
    expect(layout(links, true).map((row) => row.key)).toEqual(["reply", "result"]);
  }
  expect(layout([{ ...done, state: "working", resumedAt: 5 }])[0]?.key).toBe("launch");
});

test("a matching result quiets its launch until a newer failure or retry", () => {
  const failed = { ...link, state: "failed" as const, error: "Offline", settledAt: 3 };
  const launch = {
    ...start,
    status: "completed" as const,
    output: JSON.stringify({ link_id: link.id, thread_id: link.target }),
  };
  const result = {
    kind: "user" as const,
    id: "r",
    wake: true,
    at: 4,
    text: "Delegate failed: Review\n- link_id parent/1 · failed · “Review” · session child\n  answer: Offline",
  };
  const done = { id: "done", link: { ...link, id: "parent/2", target: "second", state: "done" as const } };
  const action = (change: Partial<Link> = {}) =>
    threadActions([launch, result], [{ ...failed, ...change }]).get(launch.id)!;
  expect(render([action()])).not.toContain("Offline");
  const label = (change: Partial<Link> = {}) => render([action(change), done]).replace(/<[^>]+>/g, "");
  expect(label()).toBe("Started 2 delegates");
  expect(label({ settledAt: 5 })).toContain("1 failed");
  expect(label({ error: "Disk full" })).toContain("1 failed");
  expect(label({ state: "working", resumedAt: 5 })).toContain("1 working");
});

test("opening launches brings late questions and failures into the first six in a stable order", () => {
  const states = ["done", "done", "done", "done", "done", "done", "failed", "needs_user", "working"] as const;
  const entries = states.map((state, index) => ({ id: String(index), state }));
  const order = launchOrder(entries);
  expect([...order.keys()]).toEqual(["7", "6", "8", "0", "1", "2", "3", "4", "5"]);
  expect(entries[0]?.id).toBe("0");
});

test("a partially reported launch labels the total separately from remaining work", () => {
  const row = render([
    { id: "done", link: { ...link, state: "done" }, outcome: "done" },
    { id: "active", link: { ...link, id: "parent/2", target: "second", state: "working" } },
  ]);
  expect(row.replace(/<[^>]+>/g, "")).toBe("Started 2 delegates · 1 working");
});
