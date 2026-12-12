// ⌘K: one field for everything. Threads by title, project, branch or pull
// request (and what was said in them), plus the app's actions: new threads on any
// harness, panels, views, settings pages and the engine. A query also finds
// every Settings row, the projects, pull requests and shortcuts
// (paletteSearch.ts). ">" shows actions only; ⇥ switches threads between all
// projects and this one.

import { Command } from "cmdk";
import { Dialog } from "radix-ui";
import { type KeyboardEvent, useEffect, useMemo, useState } from "react";
import { modelName, projectName } from "../acp/types";
import { dismissAllTips } from "../lib/hover";
import { openNewWindow } from "../lib/native";
import { toggleFrameRateOverlay } from "../lib/perfOverlay";
import { copyPromptLink, copyThreadLink } from "../state/deepLinks";
import { PREF, usePref, useSidebarSort } from "../state/sidebarPrefs";
import {
  featureMissing,
  openSettings,
  restartEngine,
  type SettingsSection,
  searchThreads,
  selectThread,
  setActiveTheme,
  setNewThreadChoice,
  setNewWorktree,
  setSwitcher,
  setTheme,
  setThreadStatus,
  settleThread,
  setView,
  shortcutHint,
  showPanel,
  startNewThread,
  statusOf,
  toggleSidebar,
  useApp,
} from "../state/store";
import { isRunning, relativeAge } from "../state/thread";
import { canNavigateThreadHistory, navigateThreadHistory } from "../state/threadHistory";
import { createSkillWithAgent, startNewThreadFromContext, triageIssueWithAgent } from "../state/threadOpen";
import {
  CircleCheck,
  CircleDashed,
  ExternalLink,
  Eye,
  FileDiff,
  Gauge,
  Settings as Gear,
  GitBranch,
  Hand,
  LayoutGrid,
  MessageSquare,
  PanelLeft,
  PanelRight,
  RefreshCw,
  RefreshDot,
  Search,
  Server,
  Sparkles,
  SquarePen,
  SunMoon,
  Zap,
} from "./icons";
import { ArrowLeft, ArrowRight, Bug, Columns3, CornerDownLeft, Moon, Sun } from "./iconsExtra";
import { LayoutGroup, MotionRoot, SPRING_POINTER, SpringHighlight } from "./motion";
import {
  matches,
  type PaletteAction,
  pullOfThread,
  ranked,
  rankOf,
  sidebarActions,
  threadHaystack,
  titleMatches,
} from "./paletteActions";
import { searchGroups } from "./paletteSearch";
import { cx, Kbd, noTextHelpers } from "./primitives";
import { FilterMenu, SortMenu } from "./SidebarToolbar";

export type { PaletteAction };

/** Every Settings page, by its id, with what it holds: a `Record` so a page added to `SettingsSection` must be named here. */
const SETTINGS: Record<SettingsSection, [name: string, holds?: string]> = {
  general: ["General"],
  chat: ["Chat"],
  permissions: ["Permissions", "default access and remembered approvals"],
  agents: ["Harnesses", "install, sign in, models and text generation"],
  orchestration: ["Delegation", "delegates, workflows and presets"],
  voice: ["Voice & computer use", "dictation and browser tools"],
  connections: ["Connections"],
  mcp: ["MCP Servers", "manage model context protocol servers"],
  skills: ["Skills", "manage agent skills"],
  remote: ["Remote access", "phones and paired devices"],
  machines: ["Machines", "other computers to run threads on"],
  outside: ["Outside agents", "other apps that use RustCode's tools"],
  appearance: ["Appearance"],
  keyboard: ["Keyboard"],
  usage: ["Usage"],
  statistics: ["Statistics", "recorded tokens and reported cost"],
  diagnostics: ["Diagnostics", "server status, logs, debug report, request bodies and setup"],
  about: ["About"],
};

/** Pages an action of their own already opens (Open Usage, Statistics), so the palette lists them once. */
const PAGES_WITH_ACTIONS: ReadonlySet<SettingsSection> = new Set(["usage", "statistics"]);

/** Title matches shown above the threads; the rest follow the threads, so threads stay in view. */
const LEADING_ACTIONS = 3;

export function baseActions(): PaletteAction[] {
  const s = useApp.getState();
  const harnesses = (s.harnesses?.harnesses ?? []).filter((h) => h.enabled);
  return [
    { id: "copy-prompt-link", label: "Copy prompt link", icon: MessageSquare, run: copyPromptLink },
    {
      id: "copy-thread-link",
      label: "Copy thread link",
      icon: MessageSquare,
      disabled: s.selectedId ? undefined : "Select a thread",
      run: () => {
        if (s.selectedId) copyThreadLink(s.selectedId);
      },
    },
    {
      id: "new",
      label: "New thread",
      icon: SquarePen,
      keys: shortcutHint("new-thread"),
      run: () => startNewThreadFromContext(),
    },
    {
      id: "new-window",
      label: "New window",
      detail: "Open another RustCode window",
      icon: ExternalLink,
      keys: shortcutHint("new-window") || undefined,
      words: "open window multi monitor side by side",
      run: () => void openNewWindow(),
    },
    ...harnesses
      .filter((h) => h.id !== (s.harnesses?.default.harness ?? "rustcode"))
      .map(
        (h): PaletteAction => ({
          id: `new-${h.id}`,
          label: `New thread on ${h.name}`,
          detail: "Harness",
          icon: Zap,
          words: "harness switch",
          disabled: h.installed ? undefined : `${h.name} is not installed`,
          run: () => {
            startNewThread();
            setNewThreadChoice({ harness: h.id, model: null, effort: null });
          },
        }),
      ),
    {
      id: "inbox",
      label: "Needs you",
      detail: "Approvals, questions, failed turns and delegates",
      icon: Hand,
      keys: shortcutHint("inbox"),
      words: "attention waiting inbox approve decline failed delegate",
      run: () => setView({ kind: "inbox" }),
    },
    {
      id: "dashboard",
      label: s.view.kind === "dashboard" ? "Show the chat" : "Show the dashboard",
      detail: "Activity, spend, pull requests and what is running",
      icon: LayoutGrid,
      words: "dashboard overview home activity spend usage widgets",
      run: () => setView(s.view.kind === "dashboard" ? { kind: "chat" } : { kind: "dashboard" }),
    },
    {
      id: "loops",
      label: s.view.kind === "loops" ? "Show the chat" : "Show Loops",
      detail: "Scheduled, one-off and webhook runs",
      icon: RefreshDot,
      keys: shortcutHint("jobs") || undefined,
      words: "jobs loops scheduled cron webhook repeat",
      run: () => setView(s.view.kind === "loops" ? { kind: "chat" } : { kind: "loops" }),
    },
    {
      id: "machines",
      label: s.view.kind === "machines" ? "Show the chat" : "Show Machines",
      detail: "Every machine with its live CPU, memory, network and disk",
      icon: Server,
      words: "machines computers servers stats cpu memory ram disk network load",
      run: () => setView(s.view.kind === "machines" ? { kind: "chat" } : { kind: "machines" }),
    },
    {
      id: "board",
      label: s.view.kind === "board" ? "Show the chat" : "Show the board",
      detail: "Running, Needs you, Review, Settled",
      icon: Columns3,
      words: "kanban status view list",
      run: () => setView(s.view.kind === "board" ? { kind: "chat" } : { kind: "board" }),
    },
    ...(s.selectedId
      ? [
          {
            id: "review",
            label: "Review changes of this thread",
            icon: FileDiff,
            words: "diff comments pull request",
            run: () => setView({ kind: "review", threadId: s.selectedId! }),
          },
          {
            id: "mark-review",
            label: "Mark this thread for review",
            icon: Eye,
            words: "status",
            run: () => void setThreadStatus(s.selectedId!, "review"),
          },
          ...(statusOf(s, s.selectedId!) === "done"
            ? [
                {
                  id: "unsettle",
                  label: "Unsettle this thread",
                  icon: CircleDashed,
                  words: "status done clear idle reopen",
                  run: () => void setThreadStatus(s.selectedId!, "idle"),
                },
              ]
            : [
                {
                  id: "mark-done",
                  label: "Settle this thread",
                  icon: CircleCheck,
                  words: "status done settle",
                  run: () => settleThread(s.selectedId!),
                },
              ]),
        ]
      : []),
    {
      id: "create-skill",
      label: "Create a skill with an agent",
      detail: "Starts a thread that writes a SKILL.md with you",
      icon: Sparkles,
      words: "new skill capability make write",
      run: () => createSkillWithAgent(),
    },
    {
      id: "triage-issue",
      label: "Triage a RustCode issue",
      detail: "Investigate logs, failures and status with an agent and draft a report",
      icon: Bug,
      words: "bug broken crash debug diagnose error feedback help issue log report support triage",
      run: () => triageIssueWithAgent(s.selectedId),
    },
    {
      id: "new-worktree",
      label: "New thread in a worktree",
      icon: GitBranch,
      words: "branch",
      disabled: featureMissing("worktrees") ?? undefined,
      run: () => {
        startNewThread();
        setNewWorktree({ on: true, branch: "", edited: false });
      },
    },
    ...s.links.fanOuts.slice(-3).map(
      (f): PaletteAction => ({
        id: `compare-${f.id}`,
        label: `Compare: ${f.title}`,
        icon: Columns3,
        words: "fan out harnesses",
        run: () => setView({ kind: "compare", fanOut: f.id }),
      }),
    ),
    ...(canNavigateThreadHistory(-1)
      ? [
          {
            id: "navigate-back",
            label: "Previous visited thread",
            icon: ArrowLeft,
            keys: shortcutHint("navigate-back"),
            words: "back history previous thread",
            run: () => {
              navigateThreadHistory(-1);
            },
          } satisfies PaletteAction,
        ]
      : []),
    ...(canNavigateThreadHistory(1)
      ? [
          {
            id: "navigate-forward",
            label: "Next visited thread",
            icon: ArrowRight,
            keys: shortcutHint("navigate-forward"),
            words: "forward history next thread",
            run: () => {
              navigateThreadHistory(1);
            },
          } satisfies PaletteAction,
        ]
      : []),
    {
      id: "details",
      label: "Thread details",
      icon: PanelRight,
      words: "model worktree subagents usage",
      run: () => showPanel("details"),
    },
    {
      id: "sidebar",
      label: "Toggle sidebar",
      icon: PanelLeft,
      keys: shortcutHint("toggle-sidebar"),
      run: toggleSidebar,
    },
    {
      id: "frame-rate",
      label: "Toggle frame rate overlay",
      icon: Gauge,
      words: "fps 120hz promotion refresh performance smooth",
      run: toggleFrameRateOverlay,
    },
    ...(Object.entries(SETTINGS) as [SettingsSection, [string, string?]][])
      .filter(([id]) => !PAGES_WITH_ACTIONS.has(id))
      .map(
        ([id, [name, holds]]): PaletteAction =>
          id === "general"
            ? {
                id: `settings-${id}`,
                label: "Open Settings",
                icon: Gear,
                keys: shortcutHint("settings"),
                words: "open preferences general",
                run: () => openSettings(id),
              }
            : {
                id: `settings-${id}`,
                label: `Settings: ${name}`,
                name,
                icon: Gear,
                words: `preferences ${holds ?? ""}`,
                searchOnly: true,
                run: () => openSettings(id),
              },
      ),
    {
      id: "theme-system",
      label: "Appearance: System",
      icon: SunMoon,
      words: "theme",
      run: () => setTheme("system"),
    },
    {
      id: "theme-light",
      label: "Appearance: Light",
      icon: Sun,
      words: "theme",
      run: () => setTheme("light"),
    },
    {
      id: "theme-oled",
      label: "Appearance: OLED",
      icon: Moon,
      words: "theme black",
      run: () => void setActiveTheme("oled"),
    },
    { id: "theme-dark", label: "Appearance: Dark", icon: Moon, words: "theme", run: () => setTheme("dark") },
    ...sidebarActions(),
    {
      id: "restart",
      label: "Restart server",
      icon: RefreshCw,
      words: "engine",
      disabled: Object.values(s.threads).some((t) => isRunning(t)) ? "A turn is running" : undefined,
      run: () => void restartEngine(),
    },
  ];
}

function highlight(text: string, query: string) {
  const q = query.trim().toLowerCase();
  const at = q ? text.toLowerCase().indexOf(q) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <b className="font-semibold">{text.slice(at, at + q.length)}</b>
      {text.slice(at + q.length)}
    </>
  );
}

type Hit = { kind: "action"; action: PaletteAction; lead?: boolean };

type Result = { kind: "thread"; id: string; title: string; detail: string; open: boolean } | Hit;

function resultKey(result: Result): string {
  return result.kind === "thread" ? `thread:${result.id}` : `action:${result.action.id}`;
}

function groupOf(result: Result | undefined, q: string, sort: string): string {
  if (!result) return "";
  if (result.kind === "thread") return q || sort !== "recent" ? "Threads" : "Recent threads";
  return result.lead ? "Best matches" : (result.action.group ?? "Actions");
}

export function CommandPalette() {
  const open = useApp((s) => s.switcherOpen);
  const sessions = useApp((s) => s.sessions);
  const liveThreads = useApp((s) => s.threads);
  const selectedId = useApp((s) => s.selectedId);
  const projectCwd = useApp((s) => s.projectCwd);
  const [query, setQuery] = useState("");
  const [onlyProject, setOnlyProject] = usePref(PREF.onlyProject, false);
  const [sort] = useSidebarSort();
  const scope = onlyProject && projectCwd ? "project" : "all";
  const [activeValue, setActiveValue] = useState("");
  useEffect(() => {
    if (open) dismissAllTips();
  }, [open]);

  const actionsOnly = query.startsWith(">");
  const q = (actionsOnly ? query.slice(1) : query).trim();

  // What was said in a thread matches too: the engine's index answers once the query has three
  // characters, a moment after typing stops.
  const [contentHits, setContentHits] = useState<Record<string, string>>({});
  useEffect(() => {
    if (actionsOnly || q.length < 3) {
      setContentHits({});
      return;
    }
    let live = true;
    const t = setTimeout(() => void searchThreads(q).then((hits) => live && setContentHits(hits)), 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, actionsOnly]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: actions read live state when the palette opens
  const results = useMemo<Result[]>(() => {
    const all = baseActions();
    const actions = ranked(
      all.filter((a) => (q ? matches(`${a.label} ${a.words ?? ""} ${a.detail ?? ""}`, q) : !a.searchOnly)),
      q,
    ).map((action): Hit => ({ kind: "action", action }));
    // Settings rows, projects, pull requests and shortcuts, each under its heading after the actions.
    const found = searchGroups(
      q,
      all.map((a) => a.label),
    ).map((action): Hit => ({ kind: "action", action }));
    if (actionsOnly) return [...actions, ...found];
    const threads = sessions
      .filter((s) => scope === "all" || s.cwd === projectCwd || s.worktree?.repo === projectCwd)
      // By title, project, branch and pull request, or by what was said in it.
      .filter((s) => !q || matches(threadHaystack(s), q) || s.id in contentHits)
      .sort((a, b) =>
        sort === "title"
          ? (a.title || "New thread").localeCompare(b.title || "New thread")
          : sort === "activity"
            ? Number(isRunning(liveThreads[b.id])) - Number(isRunning(liveThreads[a.id])) ||
              (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
            : (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
      )
      .slice(0, q ? 40 : 8)
      .map(
        (s): Result => ({
          kind: "thread",
          id: s.id,
          title: s.title || "New thread",
          detail:
            q && contentHits[s.id] && !matches(threadHaystack(s), q)
              ? `“${contentHits[s.id]}”`
              : [
                  projectName(s.worktree?.repo || s.cwd),
                  s.worktree?.branch,
                  pullOfThread(s) && `#${pullOfThread(s)?.number}`,
                  modelName(s.model),
                  relativeAge(s.updatedAt),
                ]
                  .filter(Boolean)
                  .join(" · "),
          open: s.id === selectedId,
        }),
      );
    if (!q) return [...threads, ...actions];

    // Direct destinations are useful immediately. Keep keyword-only matches below threads.
    const destinations = [...actions.slice(0, 12), ...found];
    const leads = (result: Hit): boolean =>
      !result.action.disabled &&
      (result.action.group === undefined || result.action.group === "Settings") &&
      titleMatches(result.action.name ?? result.action.label, q);
    const leading = destinations.filter(leads).slice(0, LEADING_ACTIONS);
    const rest = destinations
      .filter((result) => !leading.includes(result))
      .map((result) => ({ result, rank: rankOf(result.action, q) }))
      .sort((a, b) => a.rank - b.rank)
      .map(({ result }) => result);
    return [...leading.map((result): Result => ({ ...result, lead: true })), ...threads, ...rest];
  }, [sessions, q, scope, projectCwd, selectedId, actionsOnly, open, contentHits, sort, liveThreads]);

  const firstValue = results[0] ? resultKey(results[0]) : "";
  useEffect(() => {
    setActiveValue((current) => (results.some((r) => resultKey(r) === current) ? current : firstValue));
  }, [results, firstValue]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset active highlight when query, sort or scope changes
  useEffect(() => {
    setActiveValue(firstValue);
  }, [q, sort, scope, firstValue]);

  const grouped = useMemo(() => {
    const sections: { heading: string; items: Result[] }[] = [];
    const byHeading = new Map<string, { heading: string; items: Result[] }>();
    for (const r of results) {
      const heading = groupOf(r, q, sort);
      const known = byHeading.get(heading);
      if (known) {
        known.items.push(r);
        continue;
      }
      const section = { heading, items: [r] };
      byHeading.set(heading, section);
      sections.push(section);
    }
    return sections;
  }, [results, q, sort]);

  const choose = (r: Result) => {
    if (r.kind === "thread") selectThread(r.id);
    else if (!r.action.disabled) {
      setSwitcher(false);
      r.action.run();
    }
  };

  return (
    <Dialog.Root
      open={open}
      modal={false}
      onOpenChange={(o) => {
        setSwitcher(o);
        if (!o) {
          setQuery("");
          setActiveValue("");
        }
      }}
    >
      <Dialog.Portal>
        <div data-state={open ? "open" : "closed"} className="rc-overlay fixed inset-0 z-40 bg-bg/60" />
        <Dialog.Content
          aria-describedby={undefined}
          aria-modal
          onKeyDownCapture={keepTabInside}
          className="elevated fixed top-[max(72px,14vh)] left-1/2 z-50 flex w-[min(620px,calc(100vw-56px))] -translate-x-1/2 flex-col overflow-hidden"
          onKeyDown={(e) => {
            if (
              !(e.target instanceof HTMLElement) ||
              e.target.closest("[role=menu]") ||
              (e.target.tagName !== "INPUT" && e.target.getAttribute("role") !== "option")
            )
              return;
            if (e.key === "Tab" && !e.shiftKey) {
              e.preventDefault();
              setOnlyProject(!onlyProject);
            }
          }}
        >
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <Command
            label="Search threads and actions"
            shouldFilter={false}
            loop
            value={activeValue}
            onValueChange={setActiveValue}
            className="flex min-h-0 flex-col"
          >
            <div className="flex h-[52px] items-center gap-3 border-b border-border px-4">
              <Search size={16} className="text-fg-muted" />
              <Command.Input
                autoFocus
                value={query}
                onValueChange={setQuery}
                placeholder="Search threads, settings, projects, or > for actions…"
                aria-label="Search threads and actions"
                {...noTextHelpers}
                className="min-w-0 flex-1 bg-transparent text-title3 outline-none placeholder:text-fg-faint"
              />
              <div className="-mr-1 flex shrink-0 items-center gap-1">
                <SortMenu />
                <FilterMenu filtering={scope === "project"} />
              </div>
            </div>
            <Command.List
              aria-label="Results"
              className="fade-bottom [--rc-fade:28px] max-h-[440px] overflow-y-auto p-2 pb-5"
            >
              <Command.Empty className="px-3 py-4 text-center text-callout text-fg-muted">
                Nothing matches “{q}”.
              </Command.Empty>
              <MotionRoot layout>
                <LayoutGroup id="command-palette-list">
                  {grouped.map((section) => (
                    <Command.Group
                      key={section.heading}
                      heading={section.heading}
                      className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:text-fg-muted"
                    >
                      {section.items.map((r) => {
                        const itemValue = resultKey(r);
                        const selected = activeValue === itemValue;
                        const disabled = r.kind === "action" && !!r.action.disabled;
                        return (
                          <Command.Item
                            key={itemValue}
                            value={itemValue}
                            data-disabled={disabled ? "true" : undefined}
                            onSelect={() => choose(r)}
                            className={cx(
                              "relative flex w-full cursor-pointer items-center gap-3 rounded-md px-3 text-left outline-none",
                              r.kind === "thread" ? "min-h-[48px] py-2" : "min-h-[36px] py-1.5",
                              disabled && "cursor-default opacity-45",
                            )}
                          >
                            {selected && (
                              <SpringHighlight
                                layoutId="palette-active-row"
                                transition={SPRING_POINTER}
                                className="rounded-md bg-fill"
                              />
                            )}
                            {r.kind === "thread" ? (
                              <>
                                <MessageSquare
                                  size={13}
                                  className={cx("relative z-10", selected ? "text-fg" : "text-fg-muted")}
                                />
                                <span className="relative z-10 min-w-0 flex-1">
                                  <span className="block truncate text-body">{highlight(r.title, q)}</span>
                                  <span className="block truncate text-caption text-fg-muted">
                                    {r.detail}
                                  </span>
                                </span>
                                {r.open && (
                                  <span className="relative z-10 rounded-full bg-fg/7 px-[7px] py-0.5 font-medium text-caption text-fg-muted">
                                    Open
                                  </span>
                                )}
                              </>
                            ) : (
                              <>
                                <r.action.icon
                                  size={13}
                                  className={cx("relative z-10", selected ? "text-fg" : "text-fg-muted")}
                                />
                                <span className="relative z-10 min-w-0 flex-1 truncate text-body">
                                  {highlight(r.action.label, q)}
                                  {r.action.group && r.action.detail && (
                                    <span className="ml-2 text-caption text-fg-muted">{r.action.detail}</span>
                                  )}
                                </span>
                                {r.action.disabled ? (
                                  <span className="relative z-10 truncate text-caption text-fg-faint">
                                    {r.action.disabled}
                                  </span>
                                ) : (
                                  r.action.keys && (
                                    <span className="relative z-10">
                                      <Kbd>{r.action.keys}</Kbd>
                                    </span>
                                  )
                                )}
                              </>
                            )}
                            {selected && (
                              <CornerDownLeft size={12} className="relative z-10 shrink-0 text-fg-faint" />
                            )}
                          </Command.Item>
                        );
                      })}
                    </Command.Group>
                  ))}
                </LayoutGroup>
              </MotionRoot>
            </Command.List>
            <div className="flex h-9 items-center gap-4 border-t border-border bg-fill-subtle px-4 text-caption text-fg-muted">
              <span className="flex items-center gap-1.5">
                <Kbd>↑↓</Kbd> move
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>⏎</Kbd> open
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>&gt;</Kbd> actions
              </span>
              <span className="flex items-center gap-1.5">
                <Kbd>⇥</Kbd> all / project
              </span>
              <span className="flex-1" />
              <span>{scope === "all" ? "All projects" : projectName(projectCwd)}</span>
            </div>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * Tab and Shift+Tab wrap at the palette's edges. The dialog is non-modal so that Radix does not set
 * `pointer-events: none` on `body`, which restyles the whole app (about 220 ms with 500 threads) on
 * open and again on close; the overlay already covers the app, and this keeps the focus trap.
 */
function keepTabInside(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "Tab") return;
  const focusable = [
    ...e.currentTarget.querySelectorAll<HTMLElement>(
      "input:not([disabled]), button:not([disabled]), [tabindex]:not([tabindex='-1']), a[href]",
    ),
  ];
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) return;
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}
