import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PermissionRequest } from "../acp/types";
import { ApprovalNotice, ApprovalRow } from "./AttentionCards";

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

describe("the approval rows of a batch", () => {
  test("answer nothing themselves, so the bar over the composer is the only Approve", () => {
    for (const [request, number] of [
      [install, 1],
      [edit, 2],
    ] as const) {
      const html = renderToStaticMarkup(<ApprovalRow request={request} pending={2} number={number} />);
      expect(html).not.toContain("Approve");
      expect(html).not.toContain("Decline");
      expect(html).toContain(`${number} of 2`);
    }
  });

  test("the bar answers the first request, named once, with one Approve and one Decline", () => {
    const html = renderToStaticMarkup(<ApprovalNotice request={install} pending={2} number={1} />);
    expect(count(html, "Approve")).toBe(1);
    expect(count(html, "Decline")).toBe(1);
    expect(html).toContain("rm -rf node_modules &amp;&amp; bun install");
    expect(html).not.toContain("LoginForm.tsx");
  });
});
