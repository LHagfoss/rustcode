import { describe, expect, test } from "bun:test";
import type { PermissionRequest, SessionSummary } from "../acp/types";
import {
  DECIDED_MAX,
  deriveInbox,
  foldDecided,
  groupInbox,
  type InboxItem,
  readOnlyApprovals,
} from "./inbox";
import type { Link } from "./orchestration";

const NOW = 1_700_000_000_000;

function session(id: string, title: string, cwd = "/code/app"): SessionSummary {
  return { id, title, cwd };
}

function request(
  sessionId: string,
  rpcId: number,
  at: number,
  extra: Partial<PermissionRequest> = {},
): PermissionRequest {
  return {
    rpcId,
    sessionId,
    toolCallId: `call-${rpcId}`,
    title: "bash",
    options: [
      { id: "allow", name: "Allow", kind: "allow_once" },
      { id: "reject", name: "Reject", kind: "reject_once" },
    ],
    diffs: [],
    at,
    ...extra,
  };
}

function link(overrides: Partial<Link> = {}): Link {
  return {
    id: "parent/1",
    orchestrator: "parent",
    target: "child",
    orchestratorTitle: "Parent",
    targetTitle: "Child",
    message: "Do the thing",
    state: "needs_user",
    createdAt: NOW - 5_000,
    ...overrides,
  };
}

const sessions = [
  session("one", "Fix the composer"),
  session("two", "Pricing page", "/code/website"),
  session("child", "The delegated one", "/code/website"),
];

describe("the needs-you inbox", () => {
  test("ranks requests by distinct active ancestors, then recency", () => {
    const items = deriveInbox({
      sessions,
      threads: {
        one: { permissions: [request("one", 1, NOW)] },
        child: { permissions: [request("child", 2, NOW - 5000)] },
      },
      failed: {},
      links: [
        link(),
        link({ id: "parent/2" }),
        link({ id: "root/1", orchestrator: "root", target: "parent", state: "working" }),
        link({ id: "old/1", target: "one", state: "done" }),
        link({ id: "other/1", orchestrator: "other", target: "two", createdAt: NOW - 1000 }),
      ],
    });
    expect(items.map((i) => [i.threadId, i.dependents])).toEqual([
      ["child", 2],
      ["two", 1],
      ["one", undefined],
    ]);
  });

  test("lists approvals and questions newest first, with their thread and folder", () => {
    const items = deriveInbox(
      {
        sessions,
        threads: {
          one: { permissions: [request("one", 1, NOW - 60_000)] },
          two: {
            permissions: [
              request("two", 2, NOW - 1_000, {
                question: { header: "Tests", text: "Which runner?", descriptions: [], multiple: false },
              }),
            ],
          },
        },
        failed: {},
        links: [],
      },
      NOW,
    );
    expect(items.map((item) => [item.kind, item.threadId, item.detail])).toEqual([
      ["question", "two", "Which runner?"],
      ["approval", "one", "Wants to bash"],
    ]);
    expect(items[1]!.project).toBe("/code/app");
    expect(items[0]!.title).toBe("Pricing page");
  });

  test("one thread's approvals carry their place in the set", () => {
    const items = deriveInbox(
      {
        sessions,
        threads: {
          one: { permissions: [request("one", 1, NOW - 3_000), request("one", 2, NOW - 2_000)] },
        },
        failed: {},
        links: [],
      },
      NOW,
    );
    expect(items.map((item) => [item.number, item.pending])).toEqual([
      [2, 2],
      [1, 2],
    ]);
  });

  test("failed turns are rows, from the store's map and from a replayed last turn", () => {
    const items = deriveInbox(
      {
        sessions,
        threads: {
          two: {
            permissions: [],
            items: [{ kind: "turnEnd", outcome: "failed", at: NOW - 500 }],
          },
        },
        failed: { one: NOW - 1_000 },
        links: [],
      },
      NOW,
    );
    expect(items.map((item) => [item.kind, item.threadId, item.at])).toEqual([
      ["failed", "two", NOW - 500],
      ["failed", "one", NOW - 1_000],
    ]);
  });

  test("the thread on screen has no row for its replayed failure", () => {
    const items = deriveInbox(
      {
        sessions,
        threads: { two: { permissions: [], items: [{ kind: "turnEnd", outcome: "failed", at: NOW - 500 }] } },
        failed: {},
        links: [],
        viewing: "two",
      },
      NOW,
    );
    expect(items.filter((item) => item.kind === "failed")).toEqual([]);
  });

  test("a settled thread's failed turn is no row, from either source", () => {
    const settled = sessions.map((s) => (s.id === "one" ? { ...s, status: "done" as const } : s));
    const items = deriveInbox(
      {
        sessions: settled,
        threads: {
          two: {
            permissions: [],
            items: [{ kind: "turnEnd", outcome: "failed", at: NOW - 500 }],
          },
        },
        failed: { one: NOW - 1_000 },
        archived: { two: NOW },
        links: [],
      },
      NOW,
    );
    expect(items).toEqual([]);
  });

  test("a delegate that asks is one row, and not a second one beside its request", () => {
    const items = deriveInbox(
      {
        sessions,
        threads: { child: { permissions: [request("child", 7, NOW - 100)] } },
        failed: {},
        links: [link()],
      },
      NOW,
    );
    expect(items.map((item) => item.kind)).toEqual(["approval"]);

    const asking = deriveInbox({ sessions, threads: {}, failed: {}, links: [link()] }, NOW);
    expect(asking.map((item) => [item.kind, item.threadId, item.title])).toEqual([
      ["delegate", "child", "The delegated one"],
    ]);
  });

  test("a thread the user snoozed waits until its snooze is over", () => {
    const read = {
      sessions,
      threads: {
        one: { permissions: [request("one", 1, NOW - 60_000)] },
        two: { permissions: [], items: [{ kind: "turnEnd", outcome: "failed", at: NOW - 500 }] },
      },
      failed: { one: NOW - 1_000 },
      links: [] as Link[],
    };
    expect(deriveInbox(read, NOW).map((item) => item.threadId)).toEqual(["two", "one", "one"]);
    // Both threads sleep: nothing of theirs is a row.
    const asleep = deriveInbox({ ...read, snoozed: { one: NOW + 100, two: NOW + 100 } }, NOW);
    expect(asleep).toEqual([]);
    // One wakes and keeps its request: its own row is back, the other's still waits.
    const partly = deriveInbox({ ...read, snoozed: { two: NOW + 100 } }, NOW);
    expect(partly.every((item) => item.threadId === "one")).toBe(true);
  });
});

describe("what the inbox holds", () => {
  const read = (overrides: Partial<Parameters<typeof deriveInbox>[0]> = {}) =>
    deriveInbox({ sessions, threads: {}, failed: {}, links: [], ...overrides }, NOW);

  test("is empty when nothing waits", () => {
    expect(read()).toEqual([]);
  });

  test("a thread marked for review is not something that waits on you", () => {
    // Review is a mark the user sets to come back to; it asks nothing of them.
    const review = [{ ...session("three", "Read this later"), status: "review" as const }];
    expect(read({ sessions: review })).toEqual([]);
    expect(read({ sessions: [...sessions, ...review] })).toEqual([]);
  });

  test("holds an approval, a question, a failed turn and a delegate", () => {
    const approval = read({ threads: { one: { permissions: [request("one", 1, NOW)] } } });
    const question = read({
      threads: {
        two: {
          permissions: [
            request("two", 2, NOW, {
              question: { header: "Tests", text: "Which runner?", descriptions: [], multiple: false },
            }),
          ],
        },
      },
    });
    const failed = read({ failed: { one: NOW } });
    const delegate = read({ links: [link()] });
    for (const items of [approval, question, failed, delegate]) expect(items).toHaveLength(1);
  });
});

describe("the list's grouping", () => {
  const row = (threadId: string, at: number): InboxItem => ({
    key: `${threadId}:${at}`,
    kind: "approval",
    threadId,
    title: threadId === "one" ? "Add the login form" : "Pricing page",
    project: "/code/app",
    detail: "Wants to bash",
    at,
    pending: 1,
    number: 1,
  });

  test("interleaved rows from one thread collapse under one header ordered by newest item", () => {
    const groups = groupInbox([row("one", 4), row("one", 3), row("two", 2), row("one", 1)]);
    expect(groups.map((group) => [group.threadId, group.title, group.items.map((item) => item.at)])).toEqual([
      ["one", "Add the login form", [4, 3, 1]],
      ["two", "Pricing page", [2]],
    ]);
  });
});

describe("the decided section", () => {
  const kept: InboxItem = {
    key: "one:request:1",
    kind: "approval",
    threadId: "one",
    title: "Fix the composer",
    project: "/code/app",
    detail: "Wants to bash",
    at: NOW - 1_000,
    pending: 1,
    number: 1,
  };
  const gone: InboxItem = { ...kept, key: "one:request:2", at: NOW - 2_000 };

  test("a row that left with an answer is folded in, with what was done", () => {
    const decided = foldDecided([kept, gone], [kept], [], {
      now: NOW,
      labels: { [gone.key]: "Approved" },
    });
    expect(decided.map((item) => [item.key, item.label, item.decidedAt])).toEqual([
      [gone.key, "Approved", NOW],
    ]);
  });

  test("a first render folds nothing, and the list stays capped", () => {
    expect(foldDecided([], [kept], [])).toEqual([]);
    const many = Array.from({ length: DECIDED_MAX + 4 }, (_, i) => ({
      ...gone,
      key: `${gone.key}:${i}`,
      decidedAt: NOW + i,
      label: "Opened",
    }));
    const folded = foldDecided([gone], [], many, { now: NOW });
    expect(folded).toHaveLength(DECIDED_MAX);
    expect(folded[0]!.key).toBe(gone.key);
  });
});

describe("allowing the read-only approvals", () => {
  test("only plainly read-only calls count, never a write, an unknown call or a question", () => {
    const items = deriveInbox(
      {
        sessions,
        threads: {
          one: {
            permissions: [
              request("one", 1, NOW - 4_000, { title: "read_file src/a.ts", toolKind: "read" }),
              request("one", 2, NOW - 3_000, { input: { command: "rm -rf build" } }),
              request("one", 3, NOW - 2_000, { title: "mystery_tool" }),
            ],
          },
          two: {
            permissions: [
              request("two", 4, NOW - 1_000, { title: "grep needle", toolKind: "search" }),
              request("two", 5, NOW - 500, {
                title: "Pick one",
                question: { multiple: false } as PermissionRequest["question"],
              }),
            ],
          },
        },
        failed: {},
        links: [],
      },
      NOW,
    );
    expect(
      readOnlyApprovals(items)
        .map((item) => item.request?.rpcId)
        .sort(),
    ).toEqual([1, 4]);
  });
});
