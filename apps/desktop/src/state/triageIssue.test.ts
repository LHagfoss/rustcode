import { beforeEach, expect, test } from "bun:test";
import { resetForTests, useApp } from "./store";
import { emptyThread } from "./thread";
import { isTriageDraft, triageIssuePrompt, triageIssueWithAgent } from "./triage";

beforeEach(() => resetForTests());

test("starts a new thread with a triage draft that captures active thread context", () => {
  const active = {
    ...emptyThread("thread-99", "/code/rustcode", "Fix sidebar"),
    worktree: { path: "/wt/sidebar", branch: "fix/sidebar", repo: "/code/rustcode" },
    error: "ACP connection timed out",
  };
  useApp.setState({
    selectedId: "thread-99",
    settings: "general",
    sessions: [
      {
        id: "thread-99",
        cwd: "/code/rustcode",
        title: "Fix sidebar",
        harness: "codex",
        model: "gpt-5.4",
      },
    ],
    threads: { "thread-99": active },
  });
  triageIssueWithAgent();
  const s = useApp.getState();
  expect(s.settings).toBeNull();
  expect(s.selectedId).toBeNull();
  expect(isTriageDraft(s.drafts.new)).toBe(true);
  expect(s.drafts.new).toContain("rc threads path thread-99");
  expect(s.drafts.new).toContain("Harness: codex (gpt-5.4)");
  expect(s.drafts.new).toContain("branch `fix/sidebar`");
  expect(s.drafts.new).toContain("ACP connection timed out");
  expect(s.drafts.new).toContain("tool_failure_rates");
  expect(s.drafts.new).toContain("rc feedback list");
  expect(s.drafts.new).toContain("credentials.json");
  expect(s.drafts.new).toContain("gh issue list --repo lhagfoss/rustcode");
  expect(s.drafts.new?.endsWith("What went wrong: ")).toBe(true);
});

test("strips remote machine prefix from thread id and targets that machine", () => {
  useApp.setState({
    selectedId: "gw-1/thread-42",
    machineNames: { "gw-1": "studio-mac" },
  });
  triageIssueWithAgent();
  const s = useApp.getState();
  expect(s.newThreadHost).toBe("gw-1");
  expect(s.drafts.new).toContain("rc threads path thread-42");
  expect(s.drafts.new).not.toContain("rc threads path gw-1/");
  expect(s.drafts.new).toContain("Machine: studio-mac");
});

test("omits the thread reference when started without an active thread", () => {
  const prompt = triageIssuePrompt(null);
  expect(isTriageDraft(prompt)).toBe(true);
  expect(prompt).not.toContain("rc threads path");
  expect(prompt).toContain("rc status --json");
  expect(prompt.endsWith("What went wrong: ")).toBe(true);
});

test("recognizes triage drafts and ignores normal drafts", () => {
  expect(isTriageDraft(triageIssuePrompt("t1"))).toBe(true);
  expect(isTriageDraft("Fix the sidebar spacing")).toBe(false);
  expect(isTriageDraft("")).toBe(false);
  expect(isTriageDraft(undefined)).toBe(false);
});
