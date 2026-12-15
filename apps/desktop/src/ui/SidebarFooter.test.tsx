import { expect, test } from "bun:test";
import { Tooltip } from "radix-ui";
import { renderToStaticMarkup } from "react-dom/server";
import type { UpdateInfo } from "../lib/updater";
import { SidebarFooter } from "./SidebarFooter";
import { resolveUpdateButtonView } from "./SidebarUpdateButton";
import { resolveSidebarUsage } from "./SidebarUsageButton";

const OFFER: UpdateInfo = {
  current: "1.64.1",
  latest: "1.65.0",
  available: true,
  canInstall: true,
  installNote: null,
  development: false,
  page: null,
  channels: ["stable", "beta"],
  channel: "stable",
};

test("footer renders Settings, Usage, and Statistics controls", () => {
  const html = renderToStaticMarkup(
    <Tooltip.Provider>
      <SidebarFooter />
    </Tooltip.Provider>,
  );
  expect(html).toContain('aria-label="Settings"');
  expect(html).toContain('aria-label="Usage"');
  expect(html).toContain('aria-label="Statistics"');
});

test("update button hides when updates are unavailable and no release is offered", () => {
  expect(
    resolveUpdateButtonView({
      info: null,
      channel: "stable",
      checking: false,
      checkError: null,
      install: { phase: "idle" },
      busy: null,
      resume: false,
      canCheck: false,
    }),
  ).toBeNull();
});

test("update button shows idle check action on desktop when up to date", () => {
  const view = resolveUpdateButtonView({
    info: { ...OFFER, available: false, latest: null },
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "idle" },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(view?.phase).toBe("idle");
  expect(view?.label).toBe("Check for updates");
  expect(view?.disabled).toBe(false);
});

test("update button shows available, installing, waiting, and failed states", () => {
  const available = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "idle" },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(available?.phase).toBe("available");
  expect(available?.label).toBe("Update to 1.65.0");

  const installing = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: {
      phase: "installing",
      progress: { phase: "downloading", received: 5_000_000, total: 10_000_000 },
    },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(installing?.phase).toBe("installing");
  expect(installing?.disabled).toBe(true);
  expect(installing?.fraction).toBe(0.5);

  const waiting = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "waiting", reason: "whenIdle" },
    busy: "1 thread working",
    resume: false,
    canCheck: true,
  });
  expect(waiting?.phase).toBe("waiting");
  expect(waiting?.tooltip).toContain("1 thread working");

  const failed = resolveUpdateButtonView({
    info: OFFER,
    channel: "stable",
    checking: false,
    checkError: null,
    install: { phase: "failed", error: "network error" },
    busy: null,
    resume: false,
    canCheck: true,
  });
  expect(failed?.phase).toBe("failed");
  expect(failed?.label).toBe("Retry update to 1.65.0");
});

test("sidebar usage resolves active plan name and puts active plan first", () => {
  const now = 1_700_000_000_000;
  const summary = resolveSidebarUsage(
    {
      selectedId: "t-codex",
      sessions: [
        {
          id: "t-claude",
          cwd: "/repo",
          title: "Old",
          updatedAt: 100,
          harness: "claude-code",
          model: "claude-sonnet-4-5",
        },
        {
          id: "t-codex",
          cwd: "/repo",
          title: "Active",
          updatedAt: 200,
          harness: "codex",
          model: "gpt-5.4",
        },
      ],
      threads: {},
      planUsage: {},
      planCache: {
        "claude-code": {
          source: "claude-code",
          harness: "claude-code",
          name: "Claude",
          fetchedAt: now,
          windows: [
            { label: "Weekly", minutes: 10_080, usedPercent: 30, resetsAt: now + 3_600_000 },
            { label: "5-hour", minutes: 300, usedPercent: 10, resetsAt: now + 1_800_000 },
          ],
        },
        codex: {
          source: "codex",
          harness: "codex",
          name: "Codex",
          fetchedAt: now,
          windows: [
            { label: "Weekly", minutes: 10_080, usedPercent: 50, resetsAt: now + 7_200_000 },
            { label: "5-hour", minutes: 300, usedPercent: 76, resetsAt: now + 900_000 },
          ],
        },
      },
      harnesses: null,
      newThread: null,
      newThreadAccount: null,
      signedOutLogins: {},
    },
    now,
  );
  expect(summary.harness).toBe("codex");
  expect(summary.label).toBe("Codex");
  expect(summary.left).toBe(24);
  expect(summary.entries.map((entry) => entry.key)).toEqual(["codex", "claude-code"]);
  expect(summary.entries[0]?.windows[0]?.label).toBe("5-hour");
  expect(summary.entries[1]?.windows[0]?.label).toBe("5-hour");
});

test("sidebar usage falls back to the most recently updated thread when none is selected", () => {
  const now = 1_700_000_000_000;
  const summary = resolveSidebarUsage(
    {
      selectedId: null,
      sessions: [
        {
          id: "t-old",
          cwd: "/repo",
          title: "Old",
          updatedAt: 100,
          harness: "codex",
          model: "gpt-5.4",
        },
        {
          id: "t-recent",
          cwd: "/repo",
          title: "Recent",
          updatedAt: 500,
          harness: "claude-code",
          model: "claude-opus-4-6",
        },
      ],
      threads: {},
      planUsage: {},
      planCache: {
        "claude-code": {
          source: "claude-code",
          harness: "claude-code",
          name: "Claude",
          fetchedAt: now,
          windows: [{ label: "5-hour", minutes: 300, usedPercent: 40, resetsAt: now + 1_800_000 }],
        },
      },
      harnesses: null,
      newThread: null,
      newThreadAccount: null,
      signedOutLogins: {},
    },
    now,
  );
  expect(summary.harness).toBe("claude-code");
  expect(summary.left).toBe(60);
  expect(summary.entries[0]?.active).toBe(true);
});

test("hidden accounts stay out of the badge and hover even with fresh thread usage", () => {
  const plan = { source: "codex", usageKey: "codex:abc", windows: [{ minutes: 300, usedPercent: 16 }] };
  const state = {
    selectedId: "a",
    sessions: [{ id: "a", harness: "codex" }],
    threads: {},
    planUsage: { a: plan },
    planCache: { codex: plan },
    harnesses: null,
    newThread: null,
    newThreadAccount: null,
    signedOutLogins: {},
  } as unknown as Parameters<typeof resolveSidebarUsage>[0];
  const summary = resolveSidebarUsage(state, Date.now(), ["codex:abc"]);
  expect(summary.entries).toEqual([]);
  expect(summary.left).toBeUndefined();
  expect(resolveSidebarUsage(state, Date.now(), [], [{ harness: "codex", hidden: true }]).entries).toEqual(
    [],
  );
});
