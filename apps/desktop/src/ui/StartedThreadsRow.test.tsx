import { expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { Link } from "../state/orchestration";
import { type ThreadAction, type ToolItem, threadActions } from "../state/thread";
import { StartedThreadsRow } from "./AgentViews";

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

function render(actions: ThreadAction[], open = false) {
  return renderToStaticMarkup(
    <Tooltip.Provider>
      <StartedThreadsRow actions={actions} Detail={() => null} open={open} onToggle={() => {}} />
    </Tooltip.Provider>,
  );
}

test("a start stays inspectable until it has a target and never claims a failed launch succeeded", () => {
  const action = (item: ToolItem) => threadActions([item], [], true).get(item.id)!;
  expect(action(start)).toMatchObject({ title: "Review", launch: "starting", check: start });
  const pending = render([action(start)]);
  expect(pending).toContain("Starting");
  expect(pending).not.toContain(machine);
  const failed = action({ ...start, status: "failed", output: "Connection lost" });
  expect(failed.check?.output).toBe("Connection lost");
  expect(render([failed])).toContain("Launch failed · Connection lost");
  const completed = { ...start, status: "completed" as const };
  expect(action(completed).status).toBe("No thread ID returned");
  expect(action({ ...completed, output: '{"thread_id":"child"}' })).toMatchObject({
    target: "child",
    launch: "started",
    check: undefined,
  });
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
    { id: "failed", link: { ...link, state: "failed" as const, error: "Offline" } },
    { id: "latest", link: { ...link, state: "working" as const } },
  ];
  expect(render(actions)).toContain("1 needs you");
  expect(render(actions)).toContain("1 failed");
  expect(render(actions, true)).toContain("Failed · Offline");
});
