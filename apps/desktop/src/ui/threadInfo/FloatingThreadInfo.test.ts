import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { verification } from "../../state/verification";
import { infoCollapsed, isDockedPanel, isFloatingDetails } from "../../state/viewActions";
import {
  branchTip,
  CompactGitRows,
  CompactRow,
  CompactUsage,
  CompactWorkspaceRows,
  compactLimitLabel,
  compactThreadStats,
  compactTodos,
  isCompactNewThread,
} from "./FloatingThreadInfo";
import { activeScreen } from "./ThreadInfoNavigation";

describe("floating vs docked Thread info mode", () => {
  test("Thread info floats on wide windows until explicitly docked", () => {
    expect(isFloatingDetails("details", false, false)).toBe(true);
    expect(isDockedPanel("details", false, false)).toBe(false);

    expect(isFloatingDetails("details", true, false)).toBe(false);
    expect(isDockedPanel("details", true, false)).toBe(true);
  });

  test("narrow windows open Thread info as the modal sheet instead of floating over the chat", () => {
    expect(isFloatingDetails("details", false, true)).toBe(false);
    expect(isDockedPanel("details", false, true)).toBe(true);
  });

  test("other side panel views always open docked and never float", () => {
    for (const kind of ["changes", "pulls", "issues", "preview", "simulator", "peek"] as const) {
      expect(isFloatingDetails(kind, false, false)).toBe(false);
      expect(isDockedPanel(kind, false, false)).toBe(true);
    }
  });

  test("closed panel keeps the peeking floating card on wide windows", () => {
    expect(isFloatingDetails(null, false, false)).toBe(true);
    expect(isDockedPanel(null, false, false)).toBe(false);
    expect(isFloatingDetails(null, true, false)).toBe(true);
    expect(isDockedPanel(null, true, false)).toBe(false);
    expect(isFloatingDetails(null, false, true)).toBe(false);
  });
});

describe("Thread info without room beside the chat", () => {
  const card = { panel: "details", detailsDocked: false, infoFits: false, infoOverlay: false } as const;

  test("the compact Delegates link targets only the current thread's open details panel", () => {
    const target = { id: "a", screen: "delegates" } as const;
    const docked = { ...card, selectedId: "a", detailsDocked: true };
    expect(activeScreen(target, docked, false)?.screen).toBe("delegates");
    expect(activeScreen(null, docked, false)).toBeNull();
    expect(activeScreen(target, { ...docked, selectedId: "b" }, false)).toBeNull();
    expect(activeScreen(target, { ...docked, panel: "changes" }, false)).toBeNull();
    expect(activeScreen(target, { ...docked, panel: null }, false)).toBeNull();
    expect(activeScreen(target, { ...docked, detailsDocked: false }, false)).toBeNull();
    expect(activeScreen(target, { ...docked, detailsDocked: false }, true)).toBeNull();
  });

  test("folds into its button until it is opened there or has room", () => {
    expect(infoCollapsed(card, false)).toBe(true);
    expect(infoCollapsed({ ...card, infoOverlay: true }, false)).toBe(false);
    expect(infoCollapsed({ ...card, infoFits: true }, false)).toBe(false);
  });

  test("crossing into sheet width folds the card even before the column is measured", () => {
    const wide = { ...card, infoFits: true };
    expect(infoCollapsed(wide, false)).toBe(false);
    expect(infoCollapsed(wide, true)).toBe(true);
    expect(infoCollapsed(card, true)).toBe(true);
    expect(infoCollapsed({ ...card, infoOverlay: true }, true)).toBe(false);
  });

  test("never folds a docked panel or another view", () => {
    expect(infoCollapsed({ ...card, detailsDocked: true }, false)).toBe(false);
    expect(infoCollapsed({ ...card, detailsDocked: true }, true)).toBe(false);
    expect(infoCollapsed({ ...card, panel: "changes" }, false)).toBe(false);
    expect(infoCollapsed({ ...card, panel: null }, false)).toBe(false);
  });
});

describe("compact new-thread card detection", () => {
  test("a fresh thread with no turns, files, plan, delegates or usage shows only the small workspace card", () => {
    expect(
      isCompactNewThread({
        turns: [],
        files: [],
        plan: [],
        delegates: 0,
        usage: undefined,
      }),
    ).toBe(true);
  });

  test("any recorded activity graduates the card to show links and meters", () => {
    const base = { turns: [], files: [], plan: [], delegates: 0, usage: undefined };
    expect(isCompactNewThread({ ...base, delegates: 1 })).toBe(false);
    expect(
      isCompactNewThread({
        ...base,
        usage: { used: 12_000, size: 200_000, estimated: false },
      }),
    ).toBe(false);
    expect(
      isCompactNewThread({
        ...base,
        plan: [{ content: "Ship it", status: "in_progress" }],
      }),
    ).toBe(false);
  });
});

describe("compact Git rows", () => {
  test("only a clipped branch value needs a tooltip", () => {
    const branch = "feat/align-compact-thread-information";
    expect(branchTip(branch, { clientWidth: 140, scrollWidth: 141 })).toBe(branch);
    expect(branchTip(branch, { clientWidth: 141, scrollWidth: 141 })).toBeUndefined();
  });

  test("only clipped static values enter the tab order and only actions get chevrons", () => {
    const row = (tip?: string) =>
      renderToStaticMarkup(createElement(CompactRow, { label: "Branch", tip }, "main"));
    expect(row()).not.toContain("tabindex");
    const clipped = row("main");
    expect(clipped).toContain('tabindex="0"');
    expect(clipped).not.toContain("Chevron");
    expect(clipped).not.toContain("<button");
    const picker = renderToStaticMarkup(
      createElement(CompactRow, { label: "Project", wrap: (trigger) => trigger }, "repo"),
    );
    expect(picker).toContain('data-icon="ChevronDown"');
  });

  test("workspace facts stay quiet when absent and remote paths never open locally", () => {
    const info = {
      id: "thread",
      cwd: "/repo",
      host: "",
      worktreePath: undefined,
      verification: verification(),
    };
    expect(renderToStaticMarkup(createElement(CompactWorkspaceRows, { info }))).toBe("");
    const rows = (host: string) =>
      renderToStaticMarkup(
        createElement(CompactWorkspaceRows, {
          info: {
            ...info,
            host,
            worktreePath: "C:\\code\\relay",
            verification: { label: "Edited since test", warning: true, tip: "bun test" },
          },
        }),
      );
    expect(rows("peer")).toMatch(/Worktree.*relay.*Verification.*text-warning.*Edited since test/);
    expect(rows("peer")).not.toContain("<button");
    expect(rows("")).toContain("<button");
  });

  test("Branch stays static and Changes has one action, even without line counts or a branch", () => {
    const rows = (files: number, branch?: string) =>
      renderToStaticMarkup(createElement(CompactGitRows, { branch, files, added: 0, removed: 0 }));
    expect(rows(0, "main")).not.toContain("<button");
    expect(rows(0)).toBe("");
    const both = rows(1, "main");
    expect(both).toMatch(/Branch.*main.*<button.*Changes.*1 file</);
    expect(both).toContain('data-icon="ChevronRight"');
    expect(both.match(/<button/g)).toHaveLength(1);
    const detached = rows(2);
    expect(detached).not.toContain("Branch");
    expect(detached).toContain("2 files");
    expect(detached.match(/<button/g)).toHaveLength(1);
  });
});

describe("compact thread stats and active to-do label", () => {
  test("each usage tip has one native button, sharing a stop for paired stats and context", () => {
    const stats = [
      { label: "Cost", value: "$2" },
      { label: "Tokens", value: "10k" },
    ];
    const buttons = (count: number) => {
      const html = renderToStaticMarkup(
        createElement(CompactUsage, {
          stats: stats.slice(0, count),
          ctx: { used: 100, size: 200, fraction: 0.5, estimated: false, compactAt: undefined },
          windows: [
            { label: "5-hour", usedPercent: 20 },
            { label: "Weekly", usedPercent: 30 },
          ],
        }),
      );
      expect(html.match(/data-floating-thread-stats/g)).toHaveLength(1);
      expect(html).not.toContain("tabindex");
      const actions = html.match(/<button\b.*?<\/button>/g) ?? [];
      for (const action of actions) {
        expect(action.match(/<button/g)).toHaveLength(1);
        expect(action).toContain('type="button"');
      }
      return actions.map((action) => action.match(/aria-label="([^"]+)"/)?.[1]);
    };
    const limits = [
      "5-hour, 80% left. Open full usage and limits",
      "Weekly, 70% left. Open full usage and limits",
    ];
    const context = "Context, 100 / 200. Open full usage and limits";
    expect(buttons(0)).toEqual([context, ...limits]);
    expect(buttons(1)).toEqual(["Cost, $2. Context, 100 / 200. Open full usage and limits", ...limits]);
    expect(buttons(2)).toEqual(["Cost, $2. Tokens, 10k. Open full usage and limits", context, ...limits]);
  });

  test("builds stat entries for cost, worked duration and tokens, omitting missing pieces", () => {
    expect(
      compactThreadStats({
        totals: { usd: 2.2, estimated: false, workedMs: 522_000, tokens: 288_000 },
        billing: "api",
      }).map(({ label, value }) => [label, value]),
    ).toEqual([
      ["Cost", "$2.20"],
      ["Total time", "8m 42s"],
      ["Tokens", "288k"],
    ]);
    expect(
      compactThreadStats({
        totals: { usd: 1.5, estimated: true, workedMs: 0, tokens: 42_000 },
        billing: "subscription",
      }).map(({ label, value }) => [label, value]),
    ).toEqual([
      ["API value", "~$1.50"],
      ["Tokens", "42k"],
    ]);
    expect(
      compactThreadStats({
        totals: { usd: undefined, estimated: false, workedMs: 0, tokens: undefined },
        billing: "subscription",
      }),
    ).toEqual([]);
  });

  test("keeps three neighboring steps around the active or next unfinished task", () => {
    const done = { content: "Done", status: "completed" } as const;
    const next = { content: "Next", status: "pending" } as const;
    const active = { content: "Working", status: "in_progress" } as const;
    const blocked = { content: "Waiting", status: "blocked" } as const;
    expect(compactTodos([next, done, done, active, next, done])).toEqual([done, active, next]);
    expect(compactTodos([done, done, done, next])).toEqual([done, done, next]);
    expect(compactTodos([blocked, done, next, done])).toEqual([blocked, done, next]);
    expect(compactTodos([done, next])).toEqual([done, next]);
    expect(compactTodos([{ ...done, content: "First" }, done, done, done])).toEqual([done, done, done]);
  });

  test("shortens model-scoped weekly limit labels for the compact card", () => {
    expect(compactLimitLabel("Weekly · Sonnet", "Weekly")).toBe("Sonnet");
    expect(compactLimitLabel("5-hour", "5-hour")).toBe("5-hour");
    expect(compactLimitLabel(undefined, "Weekly")).toBe("Weekly");
  });
});
