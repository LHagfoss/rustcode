import { describe, expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { PermissionRequest } from "../acp/types";
import { ApprovalNotice, ApprovalRow, ChildRequestCard } from "./AttentionCards";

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

describe("the approval rows of a batch", () => {
  test("answer nothing themselves, so the bar over the composer is the only Allow", () => {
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

  test("composer review exposes the command and distinguishes one-time from standing access", () => {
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
