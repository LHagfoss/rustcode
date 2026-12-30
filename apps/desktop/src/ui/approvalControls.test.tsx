import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { PermissionRequest } from "../acp/types";
import { useApp } from "../state/store";
import { questionItem } from "../state/thread";
import { ApprovalNotice, ApprovalRow, ChildRequestCard } from "./AttentionCards";
import { DeclineNotice, redirectFor } from "./DeclineNotice";
import { overQuestionDrop, QUESTION_DROP_ATTR } from "./folderDropTarget";
import { compactTurn } from "./liveTurn";
import RequestDock from "./RequestDock";
import type { Row } from "./Transcript";
import { insertThreadStatus, prepareRequestHistory } from "./transcriptRequests";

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

const dock = (permissions: PermissionRequest[], followUpQuestion?: PermissionRequest) =>
  render(<RequestDock thread={{ id: "s1", cwd: "", permissions, followUpQuestion }} />);

describe("pending decisions and chat history", () => {
  test("a native drop belongs only to the parent or restored child question under the pointer", () => {
    const globals = globalThis as Record<string, unknown>;
    const doc = globals.document;
    const parent = { id: "parent" } as HTMLElement;
    const child = { id: "child" } as HTMLElement;
    globals.document = {
      elementFromPoint: (x: number, y: number) => ({
        closest: (selector: string) =>
          selector !== `[${QUESTION_DROP_ATTR}]` || x !== 40 ? null : y < 100 ? parent : child,
      }),
    };
    try {
      const targets = (x: number, y: number) =>
        [parent, child].filter((card) => overQuestionDrop({ x, y }, card));
      expect(targets(40, 50)).toEqual([parent]);
      expect(targets(40, 150)).toEqual([child]);
      expect(targets(0, 50)).toEqual([]);
      expect(overQuestionDrop({ x: 40, y: 150 })).toBe(true);
      expect(overQuestionDrop({ x: 40, y: 50 }, null)).toBe(false);
      expect(overQuestionDrop(undefined, child)).toBe(false);
    } finally {
      globals.document = doc;
    }
  });

  test("a live or restored async question stays out of history and leaves steering alone", () => {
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
    for (const permissions of [[], [request]]) {
      prepareRequestHistory(rows, { permissions, followUpQuestion: request });
      expect(rows.map((row) => row.key)).toEqual(["early", "late"]);
      const html = dock(permissions, request);
      expect(count(html, "Which format?")).toBe(1);
      expect(html).not.toContain("aria-keyshortcuts");
    }
    const mixed = [request, edit];
    expect(redirectFor(mixed[0])).toBeUndefined();
    expect(dock(mixed)).not.toContain(">Deny<");
    expect(redirectFor(edit)?.decline.id).toBe("reject");
  });

  test("plan buttons and a masked secret form use the same request area", () => {
    const plan = {
      ...install,
      toolKind: "switch_mode",
      input: { plan: "# Login form\nReview keyboard navigation." },
    };
    const redirect = redirectFor(plan)!;
    expect(redirect.decline.id).toBe("reject");
    expect(redirect.placeholder).toContain("Keep planning");
    expect(redirect.tip).toBe("Keep planning and send feedback");
    expect(redirectFor(plan, true)?.tip).toBe("Keep planning and queue feedback");
    expect(redirectFor(edit)?.tip).toBe("Deny and send");
    const notice = render(<DeclineNotice redirect={redirect} waiting={2} />);
    expect(notice).toContain("without building");
    expect(notice).toContain("1 of 2");
    const proposal = dock([plan]);
    expect(proposal).toContain("Review keyboard navigation.");
    expect(proposal).toContain(">Login form</h2>");
    expect(proposal).not.toContain(">Plan ready<");
    expect(proposal).not.toContain("<h1");
    const simplePlan = render(
      <ApprovalNotice request={{ ...plan, options: edit.options }} onFeedback={() => {}} />,
    );
    expect(simplePlan).toContain('aria-label="Give feedback"');
    expect(simplePlan).not.toContain('aria-haspopup="menu"');
    expect(count(proposal, "Login form")).toBe(1);
    expect(count(proposal, "data-approval-actions")).toBe(1);
    expect(proposal).toContain('aria-label="Copy plan"');
    const delegate = render(<ChildRequestCard request={plan} from="Design review" />);
    expect(count(delegate, "Login form")).toBe(1);
    expect(delegate).toContain('aria-label="Open Design review"');
    expect(delegate).toContain("Keep planning");
    expect(delegate).not.toContain('aria-keyshortcuts="Enter"');
    expect(proposal).toContain("Keep planning");
    expect(proposal).toContain(">Build<");
    const secret = { ...install, secret: { name: "TOKEN", reason: "Deploy", env: true } };
    expect(dock([secret])).toContain('type="password"');
    const childSecret = render(<ChildRequestCard request={secret} from="Deploy preview" />);
    expect(childSecret).toContain('aria-label="Open Deploy preview"');
    expect(childSecret).toContain('type="password"');
    expect(childSecret).toContain("in memory only");
    expect(redirectFor(secret)).toBeUndefined();
    const github = dock([{ ...secret, secret: { ...secret.secret, name: "GITHUB_TOKEN" } }]);
    expect(github).toContain(">GitHub token</h2>");
    expect(github).toContain('aria-label="Request details"');
    expect(github).toContain(">Use for thread<");
    expect(github).not.toContain("$GITHUB_TOKEN");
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
    prepareRequestHistory(active, { permissions: [request] });
    expect(active).toEqual([command]);
    const history = [echo, command, answered];
    prepareRequestHistory(history, { permissions: [] });
    expect(history).toEqual([command, answered]);
    const end: Row = { key: "end", item: { kind: "turnEnd", id: "end", outcome: "completed" } };
    const spaced: Row = {
      key: "spaced",
      item: { kind: "assistant", id: "spaced", text: "Continue?\n\n- Allow once" },
    };
    const pending = [spaced, end];
    const followUpQuestion = { ...request, title: "Continue?", question: { ...request.question, text: "" } };
    prepareRequestHistory(pending, { permissions: [], followUpQuestion });
    expect(pending).toEqual([end]);
    const resolved = [echo, end, answered];
    prepareRequestHistory(resolved, { permissions: [] });
    expect(resolved).toEqual([end, answered]);
    const distinct: Row[] = [
      echo,
      { key: "u", item: { kind: "user", id: "u", text: "Next" } },
      answered,
      { key: "other", item: { kind: "assistant", id: "other", text: "Continue?\n- Something else" } },
      answered,
    ];
    prepareRequestHistory(distinct, { permissions: [] });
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
      prepareRequestHistory(rows, { permissions: [install] });
      expect(compactTurn(rows, 0, expanded)).toEqual({ count: 1, failed: 0, header: expanded ? 2 : 1 });
      expect(rows[0]?.key).toBe("command");
      expect(rows.some((r) => r.key.startsWith("request-"))).toBe(false);
      expect(rows[1]?.activity?.map((item) => item.id)).toEqual(expanded ? ["next"] : undefined);
    }
  });

  test("only the head has actions, pending visibility keeps shortcuts off, and history keeps the tool", () => {
    const rows: Row[] = [
      {
        key: "tool",
        item: { kind: "tool", title: "bash", id: install.toolCallId, status: "in_progress", diffs: [] },
      },
      { key: "progress" },
    ];
    prepareRequestHistory(rows, { permissions: [install, edit] });
    expect(rows.map((r) => r.key)).toEqual(["tool", "progress"]);
    const html = dock([install, edit]);
    expect(count(html, ">Allow once<")).toBe(1);
    expect(html).not.toContain('aria-keyshortcuts="Enter"');
    const state = useApp.getInitialState();
    const { drafts } = state;
    try {
      state.drafts = { ...drafts, [edit.sessionId]: "Use another approach" };
      expect(render(<ApprovalNotice request={edit} keys />)).not.toContain('aria-keyshortcuts="Enter"');
    } finally {
      state.drafts = drafts;
    }
    expect(count(render(<ApprovalNotice request={edit} keys />), 'aria-keyshortcuts="Enter"')).toBe(1);
    expect(html).toContain("2 of 2");
    expect(html).toContain("LoginForm.tsx");
    expect(render(<ApprovalNotice request={install} keys={false} />)).not.toContain(
      'aria-keyshortcuts="Enter"',
    );
    expect(dock([])).toBe("");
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

  test("say what waits in one line and leave the rest to the details", () => {
    const command = render(<ApprovalRow request={install} pending={2} number={1} />);
    expect(command).toContain("Run rm -rf node_modules &amp;&amp; bun install");
    expect(count(command, "rm -rf")).toBe(1);
    expect(command).not.toContain("deletes a directory and its contents");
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

  test("open on the whole request when initially expanded", () => {
    const command = render(<ApprovalRow request={install} detailed />);
    expect(command).toContain("deletes a directory and its contents");
    expect(count(command, "rm -rf")).toBe(2);
    expect(render(<ApprovalRow request={edit} detailed />)).toContain("disabled");
  });

  test("review exposes the command and distinguishes one-time from standing access", () => {
    const html = render(<ApprovalNotice request={install} pending={2} />);
    expect(html).toContain("Destructive command");
    expect(html).toContain("Run rm -rf node_modules &amp;&amp; bun install");
    expect(html).toContain("deletes a directory and its contents");
    expect(html).toContain(">Allow once<");
    expect(html).toContain(">Deny<");
    expect(html).not.toContain("Always allow");
    const standing = render(
      <ApprovalNotice request={{ ...push, options: push.options.filter((o) => o.kind !== "allow_once") }} />,
    );
    expect(standing).toContain(">Always allow<");
    expect(standing).not.toContain(">Allow once<");
  });

  test("the active request shows its one-time scope, queue position and destructive consequence", () => {
    const html = render(<ApprovalNotice request={install} pending={2} number={1} />);
    expect(count(html, ">Allow once<")).toBe(1);
    expect(count(html, ">Deny<")).toBe(1);
    expect(html).toContain("Run rm -rf node_modules &amp;&amp; bun install");
    expect(html).toContain("deletes a directory and its contents");
    expect(html).toContain("1 of 2");
    expect(html).toContain("Destructive");
    expect(html).not.toContain('aria-keyshortcuts="Enter"');
    expect(html).toContain('aria-keyshortcuts="Escape"');
    expect(html).not.toContain("Allow rm -rf");
    expect(html).not.toContain("LoginForm.tsx");
  });

  test("offers the grant menu when standing grants are available and keeps non-destructive collapsed", () => {
    const html = render(<ApprovalNotice request={push} pending={1} number={1} />);
    expect(html).toContain("Run git push origin fix/desktop-concise-status");
    expect(html).toContain('aria-label="Allow for longer"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(">Allow once<");
    expect(html).toContain(">Deny<");
  });

  test("keeps a multiline command intact above a separate wrapping action row", () => {
    const script = { ...install, input: { command: "echo first\necho second" } };
    const html = render(<ApprovalNotice request={script} pending={2} />);
    expect(html).toContain(">echo first\necho second</span>");
    expect(html).toMatch(/echo second[\s\S]*<\/button>[\s\S]*data-approval-actions[^>]*flex-wrap/);
  });

  test("only the first approval per delegate has actions while later requests can expand", () => {
    const html = render(
      <>
        <ChildRequestCard from="Design" request={install} number={1} pending={2} />
        <ChildRequestCard from="Design" continuation request={edit} number={2} pending={2} />
        <ChildRequestCard from="Audit" request={push} number={1} />
      </>,
    );
    expect(count(html, "data-approval-actions")).toBe(2);
    expect(count(html, "Waiting for approval")).toBe(1);
    expect(count(html, "Open Design")).toBe(1);
    expect(html).toContain("LoginForm.tsx");
    expect(html).toContain("2 of 2");
    expect(html).not.toContain('aria-keyshortcuts="Enter"');
  });

  test("delegate approval names its origin and offers the same choices as the parent", () => {
    const html = render(<ChildRequestCard request={push} from="Audit sidebar" keys={false} />);
    expect(html).toContain('aria-label="Approval from Audit sidebar"');
    expect(html).toContain('aria-label="Open Audit sidebar"');
    expect(html).toContain("Audit sidebar");
    expect(html).toContain("Run git push origin fix/desktop-concise-status");
    expect(html).not.toContain("From Audit sidebar");
    expect(html).toContain("Risky command");
    expect(html).toContain(">Allow once<");
    expect(html).toContain('aria-label="Allow for longer"');
    expect(html).not.toContain('aria-keyshortcuts="Enter"');
  });
});
