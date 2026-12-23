// The inbox's answers per row: a destructive approval is answered once or
// declined, never granted, even when the harness offered a grant, and every row
// can be put away without an answer.

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PermissionRequest } from "../acp/types";
import { inboxActions } from "../mobile/inboxActions";
import { MobileInboxCard } from "../mobile/MobileSheets";
import type { InboxItem } from "../state/inbox";

const project = "/Users/me/code/app";

function approval(title: string, input: PermissionRequest["input"]): InboxItem {
  const request: PermissionRequest = {
    rpcId: 1,
    sessionId: "t1",
    toolCallId: "c1",
    title,
    toolKind: "execute",
    input,
    diffs: [],
    options: [
      { id: "allow", name: "Allow once", kind: "allow_once" },
      { id: "allow_hour", name: "Allow for 1 hour", kind: "allow_always" },
      { id: "always", name: "Always allow", kind: "allow_always" },
      { id: "reject", name: "Reject", kind: "reject_once" },
    ],
  };
  return {
    key: "t1:request:1",
    kind: "approval",
    threadId: "t1",
    title: "A thread",
    project,
    detail: `Wants to ${title}`,
    at: 1,
    request,
    pending: 1,
    number: 1,
  };
}

describe("inbox answers", () => {
  test("a destructive command offers only Allow and Decline", () => {
    const actions = inboxActions(approval("bash", { command: "rm -rf node_modules && bun install" }));
    expect(actions.map((a) => a.label)).toEqual(["Allow", "Decline", "Open", "Dismiss"]);
    expect(actions[0]?.primary).toBe(true);
  });

  test("a command that is not destructive keeps the grant", () => {
    const actions = inboxActions(approval("bash", { command: "cargo test --lib" }));
    expect(actions.map((a) => a.label)).toEqual(["Allow", "1 hour", "Always", "Decline", "Open", "Dismiss"]);
  });

  test("a question keeps its own answers", () => {
    const item = approval("Which tone?", { header: "Tone", options: [] });
    item.kind = "question";
    item.request!.question = { header: "Tone", text: "Which tone?", descriptions: [], multiple: false };
    item.request!.options = [
      { id: "plain", name: "Plain", kind: "allow_once" },
      { id: "warm", name: "Warm", kind: "allow_once" },
    ];
    expect(inboxActions(item).map((a) => a.label)).toEqual(["Plain", "Warm", "Open", "Dismiss"]);
  });

  test("a failed turn can be retried or put away, never answered", () => {
    const item = approval("bash", { command: "cargo test" });
    item.kind = "failed";
    item.key = "t1:failed";
    item.detail = "Its turn failed";
    item.request = undefined;
    const actions = inboxActions(item);
    expect(actions.map((a) => a.label)).toEqual(["Retry", "Open", "Dismiss"]);
    expect(actions[0]?.primary).toBe(true);
    expect(actions[2]?.decided).toBe("Dismissed");
  });

  test("a question lists every answer, numbered as its card numbers them", () => {
    const item = approval("Which bucket?", { header: "Bucket", options: [] });
    item.kind = "question";
    item.request!.question = { header: "Bucket", text: "Which bucket?", descriptions: [], multiple: false };
    item.request!.options = ["A", "B", "C", "D", "E"].map((name) => ({
      id: name,
      name,
      kind: "allow_once" as const,
    }));
    expect(inboxActions(item).map((a) => a.label)).toEqual(["A", "B", "C", "D", "E", "Open", "Dismiss"]);
  });
});

describe("mobile inbox approvals", () => {
  function card(item: InboxItem) {
    return renderToStaticMarkup(createElement(MobileInboxCard, { item, onOpen: () => {} }));
  }

  test("destructive commands require opening the thread to approve", () => {
    const html = card(approval("bash", { command: "rm -rf node_modules && bun install" }));
    expect(html).toContain(">Destructive<");
    expect(html).toMatch(/data-prominent[^>]*>Open</);
    expect(html).not.toContain(">Allow<");
    expect(html).toContain(">Decline<");
  });

  test("edits show a warning and keep quick approval", () => {
    const item = approval("write_to_file", { path: "src/a.ts" });
    item.request!.toolKind = "edit";
    const html = card(item);
    expect(html).toContain(">Changes files<");
    expect(html).toMatch(/data-prominent[^>]*>Allow</);
  });

  test("secrets can only be opened or dismissed alongside a real approval", () => {
    const item = approval("Deploy", {});
    item.request!.secret = { name: "TOKEN", reason: "Deploy", env: true };
    expect(inboxActions(item).map((a) => a.label)).toEqual(["Open", "Dismiss"]);
    const html = card(item);
    expect(html).toContain(">Open<");
    expect(html).toContain(">Dismiss<");
    expect(html).not.toMatch(/>(Allow|Always|1 hour|Decline)</);
    expect(card(approval("bash", { command: "git status" }))).toContain(">Allow<");
  });

  test("safe reads keep quick approval without a badge", () => {
    const html = card(approval("bash", { command: "git status --short" }));
    expect(html).not.toContain(">Read-only<");
    expect(html).toMatch(/data-prominent[^>]*>Allow</);
  });
});
