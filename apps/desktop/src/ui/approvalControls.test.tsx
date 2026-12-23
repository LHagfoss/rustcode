import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { PermissionRequest } from "../acp/types";
import { questionItem } from "../state/thread";
import { ApprovalNotice, ApprovalRow, ChildRequestCard } from "./AttentionCards";

import { compactTurn } from "./liveTurn";
import type { Row } from "./Transcript";
import { insertRequests, insertThreadStatus, TranscriptRequest } from "./transcriptRequests";

const install: PermissionRequest = {
  rpcId: 1,
  sessionId: "s1",
  toolCallId: "call-1",
  title: "bash",
  input: { command: "rm -rf node_modules && bun install" },
  options: [
    { id: "once", name: "Allow once", kind: "allow_once" },
    { id: "reject", name: "Reject", kind: "reject_once" },
  ],
  diffs: [],
};

const push: PermissionRequest = {
  rpcId: 3,
  sessionId: "s1",
  toolCallId: "call-3",
  title: "bash",
  input: { command: "git push origin fix/desktop-concise-status" },
  options: [
    { id: "once", name: "Allow once", kind: "allow_once" },
    { id: "allow_hour", name: "Allow for 1 hour", kind: "allow_always" },
    { id: "always", name: "Always allow", kind: "allow_always" },
    { id: "reject", name: "Reject", kind: "reject_once" },
  ],
  diffs: [],
};

const edit: PermissionRequest = {
  rpcId: 2,
  sessionId: "s1",
  toolCallId: "call-2",
  title: "edit",
  input: {},
  options: [
    { id: "once", name: "Allow once", kind: "allow_once" },
    { id: "reject", name: "Reject", kind: "reject_once" },
  ],
  diffs: [
    {
      path: "src/ui/LoginForm.tsx",
      oldText: '<button type="submit">Sign in</button>',
      newText: '<button type="submit" disabled={!email}>Sign in</button>',
      oldStart: 8,
      newStart: 8,
    },
  ],
};

function count(html: string, text: string): number {
  return html.split(text).length - 1;
}

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<Tooltip.Provider>{node}</Tooltip.Provider>);
}

describe("inline chat events", () => {
  test("an async question keeps its place as work arrives and a restored follow-up remains reachable", () => {
    const request: PermissionRequest = {
      ...install,
      asyncFollowUp: true,
      at: 12,
      question: { header: "Export", text: "Which format?", multiple: false, descriptions: [] },
    };
    const rows: Row[] = [
      { key: "early", item: { kind: "assistant", id: "a", text: "Checking", at: 11 } },
      {
        key: "late",
        item: { kind: "thought", id: "t", startedAt: 13, text: "Reading", done: false, summary: false },
      },
    ];
    insertRequests(rows, { permissions: [], followUpQuestion: request });
    expect(rows.map((row) => row.key)).toEqual(["early", "request-1", "late"]);
    expect(rows[1]?.approval).toBe(request);
    const active: Row[] = [];
    insertRequests(active, { permissions: [], followUpQuestion: request }, true);
    insertRequests(active, { permissions: [request] }, true);
    expect(active).toEqual([]);
  });
  test("an exact question and its options appear once while pending and after an answer", () => {
    const request = {
      ...install,
      asyncFollowUp: true,
      question: { header: "", text: "Continue?", multiple: false, descriptions: [] },
    };
    const echo: Row = {
      key: "echo",
      item: { kind: "assistant", id: "echo", text: "Continue?\n- Allow once" },
    };
    const command: Row = {
      key: "command",
      item: { kind: "tool", id: "c", title: "cat", status: "completed", diffs: [] },
    };
    const answered: Row = { key: "question", item: questionItem(request, "Yes") };
    const active = [echo, command];
    insertRequests(active, { permissions: [request] }, true);
    expect(active).toEqual([command]);
    const history = [echo, command, answered];
    insertRequests(history, { permissions: [] });
    expect(history).toEqual([command, answered]);
    const end: Row = { key: "end", item: { kind: "turnEnd", id: "end", outcome: "completed" } };
    const spaced: Row = {
      key: "spaced",
      item: { kind: "assistant", id: "spaced", text: "Continue?\n\n- Allow once" },
    };
    const pending = [spaced, end];
    const followUpQuestion = { ...request, title: "Continue?", question: { ...request.question, text: "" } };
    insertRequests(pending, { permissions: [], followUpQuestion }, true);
    expect(pending).toEqual([end]);
    const resolved = [echo, end, answered];
    insertRequests(resolved, { permissions: [] });
    expect(resolved).toEqual([end, answered]);
    const distinct: Row[] = [
      echo,
      { key: "u", item: { kind: "user", id: "u", text: "Next" } },
      answered,
      { key: "other", item: { kind: "assistant", id: "other", text: "Continue?\n- Something else" } },
      answered,
    ];
    insertRequests(distinct, { permissions: [] });
    expect(distinct.map((row) => row.key)).toEqual(["echo", "u", "question", "other", "question"]);
  });

  test("a later live step stays below a command waiting for approval", () => {
    const command: Row = {
      key: "command",
      item: { kind: "tool", id: install.toolCallId, title: "bash", status: "in_progress", diffs: [] },
    };
    const next: Row = {
      key: "next",
      item: { kind: "tool", id: "next", title: "cat", status: "completed", diffs: [] },
    };
    for (const expanded of [true, false]) {
      const rows = [command, next];
      insertRequests(rows, { permissions: [install] });
      expect(compactTurn(rows, 0, expanded)).toEqual({ count: 1, failed: 0 });
      expect(rows.slice(0, 2).map((row) => row.key)).toEqual(["command", "request-1"]);
      expect(rows[2]?.activity?.map((item) => item.id)).toEqual(expanded ? ["next"] : undefined);
    }
  });

  test("a batch has one actionable request and shortcuts only when it is on screen", () => {
    const rows: Row[] = [
      {
        key: "tool",
        item: { kind: "tool", title: "bash", id: install.toolCallId, status: "in_progress", diffs: [] },
      },
      { key: "progress" },
    ];
    insertRequests(rows, { permissions: [install, edit] });
    expect(rows.map((r) => r.key)).toEqual(["tool", "request-1", "progress", `request-${edit.rpcId}`]);
    const renderBatch = (visible: boolean) =>
      rows
        .map((row) =>
          row.approval
            ? render(
                <TranscriptRequest
                  request={row.approval}
                  project=""
                  pending={2}
                  number={row.approvalNumber}
                  first={row.approval === install}
                  detailed={false}
                  keys={visible}
                />,
              )
            : "",
        )
        .join("");
    expect(count(renderBatch(true), ">Allow once ")).toBe(1);
    expect(renderBatch(true)).toContain("⏎");
    expect(renderBatch(false)).not.toContain("⏎");
    expect(renderBatch(false)).toContain("LoginForm.tsx");
  });
  test("the live delegate panel follows the launch before later progress", () => {
    const rows: Row[] = [{ key: "launch", threads: [{ id: "start", target: "docs" }] }, { key: "progress" }];
    insertThreadStatus(rows);
    expect(rows[1]?.linked?.shownTargets.size).toBe(0);
    expect(rows.slice(0, 3).map((r) => r.key)).toEqual(["launch", "linked", "progress"]);
  });
});

describe("the approval rows of a batch", () => {
  test("leave actions to the first pending request", () => {
    for (const [request, number] of [
      [install, 1],
      [edit, 2],
    ] as const) {
      const html = render(<ApprovalRow request={request} pending={2} number={number} />);
      expect(html).not.toContain("Allow");
      expect(html).not.toContain("Deny");
      expect(html).toContain(`${number} of 2`);
    }
  });

  test("say what waits in one line and leave the rest to the bar", () => {
    const command = render(<ApprovalRow request={install} pending={2} number={1} />);
    expect(command).toContain("Run rm -rf node_modules &amp;&amp; bun install");
    expect(count(command, "rm -rf")).toBe(1);
    expect(command).not.toContain("deletes a tree");
    expect(command).toContain('aria-expanded="false"');

    const change = render(<ApprovalRow request={edit} pending={2} number={2} />);
    expect(change).toContain("edit src/ui/LoginForm.tsx");
    expect(change).not.toContain("disabled");
  });

  test("a command over several lines reads on past its first", () => {
    const script = { ...install, input: { command: "python3 -c '\nimport json\nprint(1)'" } };
    const html = render(<ApprovalRow request={script} />);
    expect(html).toContain("Run python3 -c &#x27; import json print(1)&#x27;");
  });

  test("open on the whole request where no bar shows it", () => {
    const command = render(<ApprovalRow request={install} detailed />);
    expect(command).toContain("deletes a tree");
    expect(count(command, "rm -rf")).toBe(2);
    expect(render(<ApprovalRow request={edit} detailed />)).toContain("disabled");
  });

  test("inline review exposes the command and distinguishes one-time from standing access", () => {
    const html = render(<ApprovalNotice embedded request={install} pending={2} />);
    expect(html).toContain("Permission required");
    expect(html).toContain("Run rm -rf node_modules &amp;&amp; bun install");
    expect(html).toContain("deletes a tree");
    expect(html).toContain(">Allow once ");
    expect(html).toContain(">Deny ");
    expect(html).not.toContain("Always allow");
    const standing = render(
      <ApprovalNotice
        embedded
        request={{ ...push, options: push.options.filter((o) => o.kind !== "allow_once") }}
      />,
    );
    expect(standing).toContain(">Always allow ");
    expect(standing).not.toContain(">Allow once ");
  });

  test("the bar answers the first request with concise wording, Allow, Deny, and full destructive detail", () => {
    const html = render(<ApprovalNotice request={install} pending={2} number={1} />);
    expect(count(html, ">Allow ")).toBe(1);
    expect(count(html, ">Deny ")).toBe(1);
    expect(html).toContain("Run rm -rf node_modules &amp;&amp; bun install");
    expect(html).toContain("deletes a tree");
    expect(html).not.toContain("Allow rm -rf");
    expect(html).not.toContain("LoginForm.tsx");
  });

  test("offers the Always menu when standing grants are available and keeps non-destructive collapsed", () => {
    const html = render(<ApprovalNotice request={push} pending={1} number={1} />);
    expect(html).toContain("Run git push origin fix/desktop-concise-status");
    expect(html).toContain('aria-label="Allow for longer"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(">Allow ");
    expect(html).toContain(">Deny ");
  });

  test("reserves heading width so approval actions wrap onto a second row on narrow viewports", () => {
    const html = render(<ApprovalNotice request={install} pending={2} number={1} />);
    expect(html).toContain("flex-wrap");
    expect(html).toContain("min-w-[min(100%,18rem)]");
  });

  test("delegate approval renders in a single row with delegate name and buttons", () => {
    const html = render(<ChildRequestCard request={push} from="Audit sidebar" keys={false} />);
    expect(html).toContain('aria-label="Approval from Audit sidebar"');
    expect(html).toContain('aria-label="Open Audit sidebar"');
    expect(html).toContain("Audit sidebar");
    expect(html).toContain("Run git push origin fix/desktop-concise-status");
    expect(html).not.toContain("From Audit sidebar");
  });
});
