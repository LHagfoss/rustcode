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

  test("delegate approval renders in a single row with delegate name and buttons", () => {
    const html = render(<ChildRequestCard request={push} from="Audit sidebar" keys={false} />);
    expect(html).toContain('aria-label="Approval from Audit sidebar"');
    expect(html).toContain('aria-label="Open Audit sidebar"');
    expect(html).toContain("Audit sidebar");
    expect(html).toContain("Run git push origin fix/desktop-concise-status");
    expect(html).not.toContain("From Audit sidebar");
  });
});
