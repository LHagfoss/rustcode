import { beforeEach, expect, test } from "bun:test";
import { resetForTests, useApp } from "./store";
import { emptyThread } from "./thread";
import {
  isTriageDraft,
  TRIAGE_REPO,
  triageEvidence,
  triageIssuePrompt,
  triageIssueWithAgent,
} from "./triage";

beforeEach(() => resetForTests());

test("starts a new thread with a triage draft that captures active thread context", async () => {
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
  await triageIssueWithAgent();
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
  expect(s.drafts.new).toContain("gh auth status");
  expect(s.drafts.new).toContain(TRIAGE_REPO);
  expect(s.drafts.new?.endsWith("What went wrong: ")).toBe(true);
});

test("strips remote machine prefix from thread id and targets that machine", async () => {
  useApp.setState({
    selectedId: "gw-1/thread-42",
    machineNames: { "gw-1": "studio-mac" },
  });
  await triageIssueWithAgent();
  const s = useApp.getState();
  expect(s.newThreadHost).toBe("gw-1");
  expect(s.drafts.new).toContain("rc threads path thread-42");
  expect(s.drafts.new).not.toContain("rc threads path gw-1/");
  expect(s.drafts.new).toContain("Machine: studio-mac");
});

test("keeps a draft already typed in the new composer below the question", async () => {
  useApp.setState({ drafts: { new: "The sidebar hides on start" } });
  await triageIssueWithAgent("thread-7");
  expect(useApp.getState().drafts.new?.endsWith("What went wrong: The sidebar hides on start")).toBe(true);
});

test("does not keep a previous triage draft twice", async () => {
  useApp.setState({ drafts: { new: triageIssuePrompt("thread-7") } });
  await triageIssueWithAgent("thread-7");
  const draft = useApp.getState().drafts.new ?? "";
  expect(draft.match(/What went wrong: /g)?.length).toBe(1);
});

test("omits the thread reference when started without an active thread", () => {
  const prompt = triageIssuePrompt(null);
  expect(isTriageDraft(prompt)).toBe(true);
  expect(prompt).not.toContain("rc threads path");
  expect(prompt).toContain("rc status --json");
  expect(prompt).not.toContain("Evidence captured in the app");
  expect(prompt.endsWith("What went wrong: ")).toBe(true);
});

test("redacts the evidence it carries and keeps it out of the agent's reach", () => {
  const evidence = triageEvidence({
    system: { os: "macOS", osVersion: "15.1", arch: "arm64", appVersion: "0.90.0", home: "/home/user" },
    enginePhase: "ready",
    error: "auth failed for sk-ant-api03-abcdefghijklmnopqrstuv",
    logTail: [
      "user@example.com opened /home/user/code/app",
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwx",
      "pairing code 1234-5678",
    ].join("\n"),
    home: "/home/user",
  });
  expect(evidence).toContain("System: macOS 15.1 arm64");
  expect(evidence).toContain("App version: 0.90.0");
  expect(evidence).toContain("Engine: ready");
  expect(evidence).not.toContain("sk-ant-api03");
  expect(evidence).not.toContain("sk-proj-");
  expect(evidence).not.toContain("user@example.com");
  expect(evidence).not.toContain("/home/user");
  expect(evidence).toContain("~");
});

test("caps the evidence so a huge log cannot fill the composer", () => {
  const evidence = triageEvidence({ logTail: "x".repeat(50_000) }) ?? "";
  expect(evidence.length).toBeLessThan(7_000);
  expect(evidence).toContain("x…");
});

test("says nothing when there is nothing to say", () => {
  expect(triageEvidence({ enginePhase: null, error: "  ", logTail: "" })).toBeNull();
});

test("recognizes triage drafts and ignores normal drafts", () => {
  expect(isTriageDraft(triageIssuePrompt("t1"))).toBe(true);
  expect(isTriageDraft("Fix the sidebar spacing")).toBe(false);
  expect(isTriageDraft("")).toBe(false);
  expect(isTriageDraft(undefined)).toBe(false);
});
