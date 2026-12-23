import { describe, expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import type { InboxItem } from "../state/inbox";
import { LOCAL_HOST } from "../state/threadKeys";
import {
  ALL_MACHINES,
  buildMobileMachineOptions,
  crossThreadAttention,
  inboxThreadCount,
  mobilePlanUsageLabel,
  mobileStatusLabel,
  partitionMobileSessions,
  projectOptionsForHost,
} from "./mobileState";

function session(overrides: Partial<SessionSummary> & { id: string }): SessionSummary {
  return {
    cwd: "/home/dev/rustcode",
    updatedAt: 1000,
    ...overrides,
  };
}

describe("mobileState", () => {
  test("partitions sessions into pinned, alphabetical projects, and settled while filtering archived", () => {
    const sessions = [
      session({ id: "t1", title: "Pinned work", cwd: "/dev/zeta", updatedAt: 200 }),
      session({ id: "t2", title: "Alpha newer", cwd: "/dev/alpha", updatedAt: 500 }),
      session({ id: "t3", title: "Alpha older", cwd: "/dev/alpha", updatedAt: 100 }),
      session({ id: "t4", title: "Done task", cwd: "/dev/alpha", updatedAt: 900 }),
      session({ id: "t5", title: "Archived task", cwd: "/dev/alpha", updatedAt: 999 }),
    ];

    const result = partitionMobileSessions({
      sessions,
      pinnedIds: ["t1"],
      archived: { t5: 1234 },
      machineFilter: ALL_MACHINES,
      query: "",
      machineNames: {},
      statusFor: (id) => (id === "t4" ? "done" : "idle"),
    });

    expect(result.pinned.map((s) => s.id)).toEqual(["t1"]);
    expect(result.settled.map((s) => s.id)).toEqual(["t4"]);
    expect(result.projects.map((p) => p.label)).toEqual(["alpha"]);
    expect(result.projects[0]?.items.map((s) => s.id)).toEqual(["t2", "t3"]);
    expect(result.totalVisible).toBe(4);
    const archive = partitionMobileSessions({
      sessions,
      pinnedIds: [],
      archived: { t5: 1234 },
      archivedOnly: true,
      machineFilter: ALL_MACHINES,
      query: "",
      machineNames: {},
      statusFor: () => "idle",
    });
    expect(archive.projects.flatMap((p) => p.items.map((s) => s.id))).toEqual(["t5"]);
  });

  test("filters sessions by machine and search query", () => {
    const sessions = [
      session({ id: "local-1", title: "Fix login", cwd: "/dev/app" }),
      session({ id: "m1:remote-1", host: "m1", title: "Build PWA", cwd: "/dev/web" }),
    ];

    const byMachine = partitionMobileSessions({
      sessions,
      pinnedIds: [],
      archived: {},
      machineFilter: "m1",
      query: "",
      machineNames: { m1: "Studio" },
      statusFor: () => "idle",
    });
    expect(byMachine.totalVisible).toBe(1);
    expect(byMachine.projects[0]?.items[0]?.id).toBe("m1:remote-1");

    const byQuery = partitionMobileSessions({
      sessions,
      pinnedIds: [],
      archived: {},
      machineFilter: ALL_MACHINES,
      query: "studio",
      machineNames: { m1: "Studio" },
      statusFor: () => "idle",
    });
    expect(byQuery.totalVisible).toBe(1);
    expect(byQuery.projects[0]?.items[0]?.id).toBe("m1:remote-1");
  });

  test("the phone banner counts each thread once across pending requests", () => {
    const requests = ["a", "a", "b", "c", "b"].map((threadId) => ({ threadId }));
    expect(inboxThreadCount(requests)).toBe(3);
    expect(inboxThreadCount(requests.slice(0, 2))).toBe(1);
  });

  test("crossThreadAttention skips the currently viewed thread", () => {
    const items: InboxItem[] = [
      {
        key: "a",
        kind: "approval",
        threadId: "open-thread",
        title: "Open",
        project: "/dev/a",
        detail: "Run tests",
        at: 20,
        pending: 1,
        number: 1,
      },
      {
        key: "b",
        kind: "question",
        threadId: "other-thread",
        title: "Other",
        project: "/dev/b",
        detail: "Pick branch?",
        at: 10,
        pending: 1,
        number: 1,
      },
    ];

    expect(crossThreadAttention(items, "open-thread")?.threadId).toBe("other-thread");
    expect(crossThreadAttention(items, null)?.threadId).toBe("open-thread");
    expect(crossThreadAttention([items[0]!], "open-thread")).toBeNull();
  });

  test("buildMobileMachineOptions omits All machines when no peers exist and sorts online peers first", () => {
    const single = buildMobileMachineOptions({
      sessions: [session({ id: "t1" })],
      archived: {},
      machineNames: {},
      connectedHosts: [],
    });
    expect(single.map((m) => m.id)).toEqual([LOCAL_HOST]);

    const fleet = buildMobileMachineOptions({
      sessions: [
        session({ id: "t1" }),
        session({ id: "m2:t2", host: "m2" }),
        session({ id: "m1:t3", host: "m1" }),
      ],
      archived: {},
      machineNames: { m1: "Alpha", m2: "Zeta" },
      connectedHosts: ["m2"],
    });
    expect(fleet.map((m) => [m.id, m.online, m.threadCount])).toEqual([
      [ALL_MACHINES, true, 3],
      [LOCAL_HOST, true, 1],
      ["m2", true, 1],
      ["m1", false, 1],
    ]);
  });

  test("projectOptionsForHost deduplicates projects and includes defaultCwd for local host", () => {
    const options = projectOptionsForHost({
      sessions: [
        session({ id: "t1", cwd: "/dev/a" }),
        session({ id: "t2", cwd: "/dev/a" }),
        session({ id: "t3", host: "m1", cwd: "/srv/b" }),
      ],
      host: LOCAL_HOST,
      defaultCwd: "/dev/default",
    });
    expect(options.map((p) => [p.path, p.threadCount])).toEqual([
      ["/dev/a", 2],
      ["/dev/default", 0],
    ]);
  });

  test("mobileStatusLabel formats thread states", () => {
    expect(mobileStatusLabel("running")).toBe("Working");
    expect(mobileStatusLabel("needs_input")).toBe("Needs you");
    expect(mobileStatusLabel("done")).toBe("Settled");
    expect(mobileStatusLabel("idle")).toBe("Idle");
  });

  test("mobilePlanUsageLabel formats raw harness and provider IDs into display names", () => {
    expect(mobilePlanUsageLabel("codex", { source: "codex", harness: "codex" })).toBe("Codex");
    expect(mobilePlanUsageLabel("gemini", { source: "gemini", harness: "gemini" })).toBe("Gemini CLI");
    expect(
      mobilePlanUsageLabel("claude-code#work", {
        source: "claude-code",
        harness: "claude-code",
        account: "work",
      }),
    ).toBe("Claude Code (work)");
    expect(mobilePlanUsageLabel("opencode", { source: "opencode", name: "opencode" })).toBe("OpenCode");
    expect(
      mobilePlanUsageLabel("codex", { source: "codex", harness: "codex", name: "ChatGPT", account: "pro" }),
    ).toBe("ChatGPT (pro)");
    expect(
      mobilePlanUsageLabel("custom-cli", { source: "custom-cli", harness: "custom-cli" }, [
        { id: "custom-cli", name: "Custom CLI" },
      ]),
    ).toBe("Custom CLI");
  });
});
