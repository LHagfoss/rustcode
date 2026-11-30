import { beforeEach, expect, test } from "bun:test";
import { resetForTests, useApp } from "./store";
import { triageIssuePrompt, triageIssueWithAgent } from "./threadOpen";

beforeEach(() => resetForTests());

test("starts a new thread with a triage draft that captures the open thread id", () => {
  useApp.setState({ selectedId: "thread-99", settings: "general" });
  triageIssueWithAgent();
  const s = useApp.getState();
  expect(s.settings).toBeNull();
  expect(s.selectedId).toBeNull();
  expect(s.drafts.new).toContain("rc thread path thread-99");
  expect(s.drafts.new).toContain("tool_failure_rates");
  expect(s.drafts.new).toContain("rc feedback list");
  expect(s.drafts.new?.endsWith("What went wrong: ")).toBe(true);
});

test("omits the thread reference when started without an active thread", () => {
  const prompt = triageIssuePrompt(null);
  expect(prompt).not.toContain("rc thread path");
  expect(prompt).toContain("rc status --json");
  expect(prompt.endsWith("What went wrong: ")).toBe(true);
});
