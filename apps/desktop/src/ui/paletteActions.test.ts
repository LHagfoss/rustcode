import { beforeEach, describe, expect, test } from "bun:test";
import type { SessionSummary } from "../acp/types";
import { BUILTIN_THEMES } from "../lib/themes";
import { closeNewProject, useNewProjectDialog } from "../state/newProject";
import { PREF, readPref, writePref } from "../state/sidebarPrefs";
import { shelfKey } from "../state/sidebarRows";
import { shortcutHint, useApp } from "../state/store";
import { emptyThread } from "../state/thread";
import { readFolders, saveFolders } from "../state/threadFolders";
import { threadKey } from "../state/threadKeys";
import { baseActions } from "./CommandPalette";
import {
  beginContentSearch,
  EMPTY_CONTENT_SEARCH,
  finishContentSearch,
  fuzzyTitle,
  matches,
  modelSublistItems,
  ranked,
  sidebarActions,
  themeSublistItems,
  threadHaystack,
} from "./paletteActions";

const thread = (over: Partial<SessionSummary> = {}): SessionSummary =>
  ({
    id: "t1",
    cwd: "/code/rustcode",
    title: "Fix the composer",
    updatedAt: 1,
    ...over,
  }) as SessionSummary;

const ids = () => sidebarActions().map((a) => a.id);

/** Every action ⌘K lists, as it builds them. */
const actions = () => baseActions();
const found = (a: { label: string; words?: string; detail?: string }) =>
  `${a.label} ${a.words ?? ""} ${a.detail ?? ""}`;

test("Changes opens the selected remote thread panel without local folder commands", () => {
  const previous = useApp.getState();
  const id = threadKey("peer", "t1");
  try {
    useApp.setState({
      selectedId: id,
      threads: { [id]: emptyThread(id, "/project") },
      view: { kind: "review", threadId: id },
    });
    const commands = actions();
    expect(
      commands.filter((a) => ["open-folder", "open-editor", "open-terminal"].includes(a.id)),
    ).toHaveLength(0);
    commands.find((a) => a.id === "open-changes")!.run();
    expect(useApp.getState().view.kind).toBe("chat");
    expect(useApp.getState().panel).toBe("changes");
  } finally {
    useApp.setState(previous);
  }
});

describe("finding a thread", () => {
  test("by its title and its project", () => {
    expect(matches(threadHaystack(thread(), undefined), "composer rustcode")).toBe(true);
  });

  test("by its branch", () => {
    const s = thread({ worktree: { path: "/wt/a", branch: "feat/slim-sidebar", repo: "/code/rustcode" } });
    expect(matches(threadHaystack(s, undefined), "slim-sidebar")).toBe(true);
    expect(matches(threadHaystack(thread(), undefined), "slim-sidebar")).toBe(false);
  });

  test("by its pull request's number and title", () => {
    const pull = { number: 3259, title: "Slim the sidebar" } as never;
    const hay = threadHaystack(thread(), pull);
    expect(matches(hay, "#3259")).toBe(true);
    expect(matches(hay, "slim sidebar")).toBe(true);
    expect(matches(hay, "#9999")).toBe(false);
  });

  test("every word has to match", () => {
    expect(matches(threadHaystack(thread(), undefined), "composer zzz")).toBe(false);
  });
});

describe("the buttons the sidebar's header and foot lost to ⌘K", () => {
  beforeEach(() => {
    useApp.setState({
      selectedId: null,
      sessions: [],
      pinned: [],
      snoozed: {},
      projectCwd: "/code/rustcode",
    });
  });

  test("all five are listed under the name the issue gives them", () => {
    const labels = actions().map((a) => a.label);
    expect(labels).toEqual(
      expect.arrayContaining(["New thread", "Add project folder", "Open Settings", "Open Git", "Open Usage"]),
    );
  });

  test("each is found by the words the issue uses for it", () => {
    for (const [id, query] of [
      ["new", "new thread"],
      ["add-project", "add project folder"],
      ["settings-general", "open settings"],
      ["pulls", "open git"],
      ["usage", "open usage"],
      ["composer-shortcuts", "composer shortcuts"],
    ] as const) {
      const action = actions().find((a) => a.id === id);
      expect(action).toBeDefined();
      expect(matches(found(action!), query)).toBe(true);
    }
  });

  test("the two with a shortcut show it, and the other three show none", () => {
    const byId = (id: string) => actions().find((a) => a.id === id)!;
    expect(byId("new").keys).toBe(shortcutHint("new-thread"));
    expect(byId("new").keys).not.toBe("");
    expect(byId("settings-general").keys).toBe(shortcutHint("settings"));
    expect(byId("settings-general").keys).not.toBe("");
    // The other three never had one, so they show none rather than a made-up key.
    for (const id of ["add-project", "pulls", "usage"]) expect(byId(id).keys).toBeUndefined();
  });

  test("open settings, git and usage open those places", () => {
    const byId = (id: string) => actions().find((a) => a.id === id)!;
    byId("settings-general").run();
    expect(useApp.getState().settings).toBe("general");
    byId("usage").run();
    expect(useApp.getState().settings).toBe("usage");
    byId("pulls").run();
    expect(useApp.getState().panel).toBe("pulls");
    expect(useApp.getState().switcherOpen).toBe(false);
  });

  test("new thread clears what the sidebar had open and shows the composer", () => {
    useApp.setState({ settings: "usage" });
    actions()
      .find((a) => a.id === "new")!
      .run();
    expect(useApp.getState().settings).toBeNull();
  });

  test("what the query names ranks above what only hides it in extra words", () => {
    const order = (query: string) =>
      ranked(
        actions().filter((a) => matches(found(a), query)),
        query,
      ).map((a) => a.label);
    // "Thread details" carries "usage" only in its extra words; Open Usage names it, and is the
    // shorter of the two that do.
    expect(order("usage")[0]).toBe("Open Usage");
    expect(order("usage").indexOf("Thread details")).toBeGreaterThan(order("usage").indexOf("Open Usage"));
    // The settings pages hold "settings" in their titles too, but Open Settings is what it opens.
    expect(order("settings")[0]).toBe("Open Settings");
    expect(order("git")[0]).toBe("Open Git");
    // Nothing typed keeps the order the palette lists: the actions as the app draws them.
    expect(ranked(actions(), "").map((a) => a.id)).toEqual(actions().map((a) => a.id));
  });

  test("each settings page is listed once, by its short name, and only for a search", () => {
    const pages = actions().filter((a) => a.id.startsWith("settings-") && a.id !== "settings-general");
    expect(pages.every((a) => a.searchOnly)).toBe(true);
    expect(pages.map((a) => a.id)).not.toContain("settings-usage");
    expect(pages.map((a) => a.id)).not.toContain("settings-statistics");
    const permissions = pages.find((a) => a.id === "settings-permissions")!;
    expect(permissions.label).toBe("Settings: Permissions");
    expect(matches(found(permissions), "remembered approvals")).toBe(true);
    expect(actions().find((a) => a.id === "settings-general")?.searchOnly).toBeUndefined();
  });
});

describe("the actions the sidebar's buttons and filter left for ⌘K", () => {
  beforeEach(() => {
    useApp.setState({ selectedId: null, sessions: [], pinned: [], snoozed: {}, projectCwd: "" });
    writePref(PREF.groupByProject, false);
    writePref(PREF.workingSection, true);
    writePref(PREF.onlyProject, false);
    writePref(PREF.density, "detailed");
  });

  test("add project, pull requests, usage, statistics and the view options are all there", () => {
    expect(ids()).toEqual(
      expect.arrayContaining([
        "new-project",
        "add-project",
        "pulls",
        "usage",
        "statistics",
        "sidebar-group",
        "sidebar-working",
        "sidebar-only",
        "sidebar-density",
        "settled-open",
      ]),
    );
  });

  test("new project is searchable and opens the New project dialog", () => {
    closeNewProject();
    useApp.setState({ switcherOpen: true });
    const action = actions().find((a) => a.id === "new-project");
    expect(action).toBeDefined();
    expect(action?.label).toBe("New project");
    expect(matches(found(action!), "new project")).toBe(true);
    expect(matches(found(action!), "create project")).toBe(true);
    action!.run();
    expect(useNewProjectDialog.getState().request).not.toBeNull();
    expect(useApp.getState().switcherOpen).toBe(false);
    closeNewProject();
  });

  test("pin and snooze are offered for the open thread only", () => {
    expect(ids().some((id) => id === "pin" || id.startsWith("snooze"))).toBe(false);
    useApp.setState({ selectedId: "t1", sessions: [thread()] });
    const actions = sidebarActions();
    expect(actions.find((a) => a.id === "pin")?.label).toBe("Pin this thread");
    expect(actions.some((a) => a.id === "snooze-custom")).toBe(true);
    expect(actions.some((a) => a.id === "unsnooze")).toBe(false);
  });

  test("a pinned thread offers Unpin, a snoozed one offers to wake it", () => {
    useApp.setState({ selectedId: "t1", sessions: [thread()], pinned: ["t1"], snoozed: { t1: 9e12 } });
    const actions = sidebarActions();
    expect(actions.find((a) => a.id === "pin")?.label).toBe("Unpin this thread");
    expect(actions.some((a) => a.id === "unsnooze")).toBe(true);
  });

  test("importing repository folders leaves Working independent", () => {
    const original = readFolders();
    try {
      useApp.setState({ sessions: [thread({ id: "imported", cwd: "/demo" })] });
      sidebarActions()
        .find((a) => a.id === "sidebar-group")
        ?.run();
      expect(readFolders().some((f) => f.label === "demo" && f.ids.includes("imported"))).toBe(true);
      expect(readPref(PREF.groupByProject, false)).toBe(false);
    } finally {
      saveFolders(original);
    }
    expect(sidebarActions().find((a) => a.id === "sidebar-working")?.disabled).toBeUndefined();
    sidebarActions()
      .find((a) => a.id === "sidebar-working")
      ?.run();
    expect(readPref(PREF.workingSection, true)).toBe(false);
  });

  test("compact rows toggle the sidebar's density both ways", () => {
    const density = () => sidebarActions().find((a) => a.id === "sidebar-density");
    expect(density()?.detail).toBe("Off");
    density()?.run();
    expect(readPref(PREF.density, "detailed")).toBe("compact");
    expect(density()?.detail).toBe("On");
    density()?.run();
    expect(readPref(PREF.density, "detailed")).toBe("detailed");
  });

  test("filtering to one project needs a project", () => {
    expect(sidebarActions().find((a) => a.id === "sidebar-only")?.disabled).toBeDefined();
    useApp.setState({ projectCwd: "/code/rustcode" });
    const only = sidebarActions().find((a) => a.id === "sidebar-only");
    expect(only?.disabled).toBeUndefined();
    expect(only?.label).toBe("Sidebar: Only rustcode");
    only?.run();
    expect(readPref(PREF.onlyProject, false)).toBe(true);
  });

  test("open settled threads is disabled with nothing settled, and opens the shelf otherwise", () => {
    expect(sidebarActions().find((a) => a.id === "settled-open")?.disabled).toBe("No settled threads");
    useApp.setState({ sessions: [thread({ status: "done" })] });
    const open = sidebarActions().find((a) => a.id === "settled-open");
    expect(open?.disabled).toBeUndefined();
    open?.run();
    expect(readPref(shelfKey("settled"), false)).toBe(true);
  });
});

describe("palette async search stability and sub-lists", () => {
  test("retains previous content hits while a new query is pending and ignores stale responses", () => {
    const s0 = beginContentSearch(EMPTY_CONTENT_SEARCH, "ab", true);
    expect(s0).toEqual(EMPTY_CONTENT_SEARCH);

    const s1 = beginContentSearch(s0, "foo", true);
    expect(s1.pending).toBe(true);
    expect(s1.query).toBe("foo");
    expect(s1.hits).toEqual({});

    const s2 = finishContentSearch(s1, "foo", { t1: "hello foo" });
    expect(s2.pending).toBe(false);
    expect(s2.hits).toEqual({ t1: "hello foo" });

    const s3 = beginContentSearch(s2, "foob", true);
    expect(s3.pending).toBe(true);
    expect(s3.hits).toEqual({ t1: "hello foo" });

    const stale = finishContentSearch(s3, "foo", { t9: "stale" });
    expect(stale).toBe(s3);

    const s4 = finishContentSearch(s3, "foob", { t2: "hello foobar" });
    expect(s4.pending).toBe(false);
    expect(s4.hits).toEqual({ t2: "hello foobar" });

    expect(beginContentSearch(s4, "foob", false)).toEqual(EMPTY_CONTENT_SEARCH);
  });

  test("lists System plus built-in and custom themes with colour swatches", () => {
    const custom = {
      ...BUILTIN_THEMES[0]!,
      name: "solar",
      description: "Solar dark",
      source: "user" as const,
    };
    useApp.setState({
      theme: "dark",
      themeActive: "solar",
      themes: { active: "solar", themes: [...BUILTIN_THEMES, custom] },
    });
    const items = themeSublistItems();
    expect(items[0]?.id).toBe("theme:system");
    expect(items[0]?.label).toBe("System");
    expect(
      items.some((t) => t.name === "solar" && t.label === "Solar dark" && t.active && t.source === "user"),
    ).toBe(true);
    expect(items.find((t) => t.name === "solar")?.swatches?.accent).toBe(custom.tokens.accent);
    expect(actions().find((a) => a.id === "switch-theme")?.submenu).toBe("themes");
  });

  function setupModels() {
    useApp.setState({
      selectedId: "t1",
      harnesses: {
        onboarded: true,
        default: { harness: "claude-code", model: "sonnet", effort: null },
        harnesses: [
          {
            id: "claude-code",
            name: "Claude Code",
            builtin: false,
            installed: true,
            enabled: true,
            capabilities: { effort: true, fast: false, images: true, streaming: true },
            models: [
              { id: "sonnet", name: "Claude Sonnet", efforts: ["low", "high"] },
              { id: "opus", name: "Claude Opus", efforts: ["high"] },
            ],
          } as never,
        ],
      },
      threads: {
        t1: {
          ...emptyThread("t1", "/code/rustcode"),
          harness: {
            id: "claude-code",
            name: "Claude Code",
            builtin: false,
            capabilities: { effort: true, fast: false, images: true, streaming: true },
          } as never,
          configOptions: [
            {
              id: "model",
              name: "Model",
              type: "select",
              current: "sonnet",
              choices: [
                { value: "sonnet", name: "Claude Sonnet" },
                { value: "opus", name: "Claude Opus" },
              ],
            },
          ],
        },
      },
    });
  }

  test("blocks model selection when the thread harness needs sign-in", () => {
    setupModels();
    const snapshot = useApp.getState().harnesses!;
    useApp.setState({
      harnesses: { ...snapshot, harnesses: snapshot.harnesses.map((h) => ({ ...h, auth: "needs_login" })) },
    });
    expect(modelSublistItems().items).toEqual([]);
    expect(actions().find((a) => a.id === "switch-model")?.disabled).toBe("Sign in first");
  });

  test("keeps draft effort when the selected model lists no levels", () => {
    setupModels();
    const snapshot = useApp.getState().harnesses!;
    useApp.setState({
      selectedId: null,
      newThread: { ...snapshot.default, effort: "high" },
      harnesses: {
        ...snapshot,
        harnesses: snapshot.harnesses.map((h) => ({
          ...h,
          models: [...h.models, { id: "plain", name: "Plain", efforts: [] }],
        })),
      },
    });
    modelSublistItems()
      .items.find((m) => m.id === "plain")!
      .run();
    expect(useApp.getState().newThread).toMatchObject({ model: "plain", effort: "high" });
  });

  test("lists selectable models for the active thread's harness", () => {
    setupModels();
    const sub = modelSublistItems();
    expect(sub.harnessName).toBe("Claude Code");
    expect(sub.items.map((m) => m.id)).toEqual(["sonnet", "opus"]);
    expect(sub.items.find((m) => m.id === "sonnet")?.active).toBe(true);
    expect(actions().find((a) => a.id === "switch-model")?.submenu).toBe("models");
  });
});

test("palette tolerates abbreviations and typos without guessing PR numbers", () => {
  for (const q of ["stngs", "setitngs", "settngs", "setttings", "settimgs"]) {
    expect(fuzzyTitle("Open settings", q)).toBe(true);
  }
  expect(fuzzyTitle("New project window", "npw")).toBe(true);
  expect(fuzzyTitle("PR #1234", "#1324")).toBe(false);
  expect(fuzzyTitle("Thread 42: fix", "thread 4")).toBe(true);
  expect(fuzzyTitle("Thread 99: fix", "thread 4")).toBe(false);
});
