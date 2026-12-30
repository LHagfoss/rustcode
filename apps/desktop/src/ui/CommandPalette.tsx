import "./CommandPalette.css";
import { useLoopThreads } from "../state/loops";
import { useMachines } from "../state/machines";
import {
  hasUnseenAttention,
  nextSeenAttention,
  SEEN_ATTENTION_PREF,
  sameIds,
} from "../state/machinesAttention";
import { Tooltip } from "./primitives";
// ⌘K: one field for everything. Threads by title, project, branch or pull
// request (and what was said in them), plus the app's actions: new threads on any
// harness, panels, views, settings pages and the engine. A query also finds
// every Settings row, the projects, pull requests and shortcuts
// (paletteSearch.ts). ">" shows actions only; ⇥ switches threads between all
// projects and this one.

import { Command } from "cmdk";
import { Dialog } from "radix-ui";
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { modelName, projectName, type SessionSummary } from "../acp/types";
import { dismissAllTips } from "../lib/hover";
import { canOpenTerminal, openFolderInEditor, openNewWindow, openPath, openTerminalAt } from "../lib/native";
import { toggleFrameRateOverlay } from "../lib/perfOverlay";
import { fileManagerName } from "../lib/platform";
import { hasShell } from "../lib/shell";
import { createSkillWithAgent } from "../state/createSkill";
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
  toast,
  toggleSidebar,
  useApp,
} from "../state/store";
import { isRunning, relativeAge } from "../state/thread";
import { canNavigateThreadHistory, navigateThreadHistory } from "../state/threadHistory";
import { splitThreadKey } from "../state/threadKeys";
import { startNewThreadFromContext, triageIssueWithAgent } from "../state/threadOpen";
import { GlideHighlight } from "./GlideHighlight";
import {
  Check,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  Code,
  ExternalLink,
  Eye,
  FileDiff,
  FolderOpen,
  Gauge,
  Settings as Gear,
  GitBranch,
  LayoutGrid,
  Loader2,
  MessageSquare,
  PanelLeft,
  PanelRight,
  RefreshCw,
  RefreshDot,
  Search,
  Server,
  Sparkles,
  SquarePen,
  SquareTerminal,
  SunMoon,
  Zap,
} from "./icons";
import { ArrowLeft, ArrowRight, Bug, Columns3, CornerDownLeft, Cpu, Moon, Palette, Sun } from "./iconsExtra";
import { ProjectMark } from "./ProjectMark";
import {
  beginContentSearch,
  type ContentSearchState,
  EMPTY_CONTENT_SEARCH,
  finishContentSearch,
  fuzzyTitle,
  matches,
  matchesLower,
  modelSublistItems,
  type PaletteAction,
  type PaletteModelItem,
  type PaletteSublist,
  type PaletteThemeItem,
  pullOfThread,
  ranked,
  rankOf,
  sidebarActions,
  themeSublistItems,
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
  const cwd = s.selectedId && !splitThreadKey(s.selectedId).host ? s.threads[s.selectedId]?.cwd : undefined;
  const report = (error: unknown) => toast(String(error), "error");
  const models = modelSublistItems();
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
      id: "dashboard",
      label: s.view.kind === "dashboard" ? "Show the chat" : "Show the dashboard",
      detail: "Activity, spend, pull requests and what is running",
      icon: LayoutGrid,
      words: "dashboard overview home activity spend usage widgets",
      run: () => setView(s.view.kind === "dashboard" ? { kind: "chat" } : { kind: "dashboard" }),
    },
    {
      id: "loops",
      label: s.view.kind === "loops" ? "Show the chat" : "Show Autopilots",
      detail: "Scheduled, one-off and webhook runs",
      icon: RefreshDot,
      keys: shortcutHint("jobs") || undefined,
      words: "autopilots jobs loops scheduled cron webhook repeat",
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
    ...(s.selectedId
      ? [
          {
            id: "open-changes",
            label: "Open Changes",
            icon: FileDiff,
            words: "diff git working tree",
            run: () => {
              if (s.view.kind !== "chat") setView({ kind: "chat" });
              showPanel("changes");
            },
          },
          ...(cwd && hasShell()
            ? [
                {
                  id: "open-folder",
                  label: `Reveal in ${fileManagerName()}`,
                  words: "finder files explorer",
                  icon: FolderOpen,
                  run: () => openPath(cwd),
                },
                {
                  id: "open-editor",
                  label: "Open in Editor",
                  icon: Code,
                  run: () => void openFolderInEditor(cwd).catch(report),
                },
              ]
            : []),
          ...(cwd && canOpenTerminal()
            ? [
                {
                  id: "open-terminal",
                  label: "Open in Terminal",
                  icon: SquareTerminal,
                  run: () => void openTerminalAt(cwd).catch(report),
                },
              ]
            : []),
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
      run: () => void triageIssueWithAgent(s.selectedId),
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
      id: "switch-theme",
      label: "Switch theme",
      detail: s.theme === "system" ? "System" : s.themeActive,
      icon: Palette,
      words: "appearance theme color dark light oled custom",
      submenu: "themes",
      run: () => {},
    },
    {
      id: "edit-theme",
      label: "Edit theme colors",
      icon: Palette,
      words: "appearance custom inspect palette contrast",
      run: () => void import("./ThemeEditor").then(({ openThemeEditor }) => openThemeEditor()),
    },
    {
      id: "switch-model",
      label: "Switch model",
      detail: models.harnessName,
      icon: Cpu,
      words: "model llm ai harness claude codex gpt gemini",
      submenu: "models",
      disabled: models.items.length ? undefined : (models.disabled ?? "No models available"),
      run: () => {},
    },
    {
      id: "theme-system",
      label: "Appearance: System",
      icon: SunMoon,
      words: "theme",
      searchOnly: true,
      run: () => setTheme("system"),
    },
    {
      id: "theme-light",
      label: "Appearance: Light",
      icon: Sun,
      words: "theme",
      searchOnly: true,
      run: () => setTheme("light"),
    },
    {
      id: "theme-oled",
      label: "Appearance: OLED",
      icon: Moon,
      words: "theme black",
      searchOnly: true,
      run: () => void setActiveTheme("oled"),
    },
    {
      id: "theme-dark",
      label: "Appearance: Dark",
      icon: Moon,
      words: "theme",
      searchOnly: true,
      run: () => setTheme("dark"),
    },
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

function ThreadMarker({ open, settled }: { open: boolean; settled: boolean }) {
  const label = open ? "Current thread" : settled ? "Settled" : null;
  return (
    label && <span className="relative z-10 shrink-0 text-caption font-medium text-fg-muted">{label}</span>
  );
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

type Result =
  | {
      kind: "thread";
      id: string;
      title: string;
      detail: string;
      open: boolean;
      settled: boolean;
      session: SessionSummary;
    }
  | { kind: "theme"; theme: PaletteThemeItem }
  | { kind: "model"; model: PaletteModelItem }
  | Hit;

function resultKey(result: Result): string {
  if (result.kind === "thread") return `thread:${result.id}`;
  if (result.kind === "theme") return result.theme.id;
  if (result.kind === "model") return `model:${result.model.id}`;
  return `action:${result.action.id}`;
}

function groupOf(result: Result | undefined, q: string, sort: string, harnessName: string): string {
  if (!result) return "";
  if (result.kind === "theme") return "Themes";
  if (result.kind === "model") return `Models · ${harnessName}`;
  if (result.kind === "thread")
    return q || sort === "title" || sort === "activity" ? "Threads" : "Recent threads";
  return result.lead ? "Best matches" : (result.action.group ?? "Actions");
}

const NO_IDS: string[] = [];

function LoopsNavStatus() {
  const paused = useLoopThreads((s) => s.pausedLoops);
  if (paused.length === 0) return null;
  const label = paused.map((loop) => `${loop.name}: ${loop.reason}`).join("\n");
  return (
    <Tooltip label={label}>
      <span className="flex shrink-0 items-center gap-1.5 font-medium text-caption text-danger tabular">
        <span aria-hidden className="size-1.5 rounded-full bg-danger" />
        <span>{paused.length} paused</span>
      </span>
    </Tooltip>
  );
}

function useMachinesNavStatus() {
  const machines = useMachines((s) => s.machines);
  const engineReady = useApp((s) => s.engine.phase === "ready");
  const viewing = useApp((s) => s.view.kind === "machines");
  const [seen, setSeen] = usePref<string[]>(SEEN_ATTENTION_PREF, NO_IDS);
  useEffect(() => {
    const next = nextSeenAttention(machines, seen, viewing);
    if (!sameIds(next, seen)) setSeen(next);
  }, [machines, seen, viewing, setSeen]);
  if (machines.length === 0) return null;
  const online = machines.filter((machine) => machine.state === "connected").length + (engineReady ? 1 : 0);
  const total = machines.length + 1;
  const attention = hasUnseenAttention(machines, seen);
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-caption text-fg-muted tabular">
      {attention && <span aria-hidden className="size-1.5 rounded-full bg-warning" />}
      <span>
        {online}/{total}
      </span>
    </span>
  );
}

export function CommandPalette({
  initialQuery,
  toggleScope,
}: {
  initialQuery: string;
  toggleScope: boolean;
}) {
  const machinesStatus = useMachinesNavStatus();
  const open = useApp((s) => s.switcherOpen);
  const sessions = useApp((s) => s.sessions);
  const selectedId = useApp((s) => s.selectedId);
  const projectCwd = useApp((s) => s.projectCwd);
  const themesSnapshot = useApp((s) => s.themes);
  const themeMode = useApp((s) => s.theme);
  const themeActive = useApp((s) => s.themeActive);
  const harnesses = useApp((s) => s.harnesses);
  const statusMarks = useApp((s) => s.statusMarks);
  const [query, setQuery] = useState(initialQuery);
  const [page, setPage] = useState<PaletteSublist | null>(null);
  const [savedScope] = usePref(PREF.onlyProject, false);
  const [temporaryScope, setTemporaryScope] = useState<boolean | undefined>(
    toggleScope ? !savedScope : undefined,
  );
  const onlyProject = temporaryScope ?? savedScope;
  const [sort] = useSidebarSort();
  const runningIds = useApp((s) =>
    sort === "activity"
      ? Object.values(s.threads)
          .filter((t) => isRunning(t))
          .map((t) => t.id)
          .join("\u0000")
      : "",
  );
  const selectedConfig = useApp((s) =>
    page === "models" && s.selectedId ? s.threads[s.selectedId]?.configOptions : undefined,
  );
  const scope = onlyProject && projectCwd ? "project" : "all";
  const [activeValue, setActiveValue] = useState("");
  useEffect(() => {
    if (open) dismissAllTips();
  }, [open]);

  const actionsOnly = page === null && query.startsWith(">");
  const q = (actionsOnly ? query.slice(1) : query).trim();

  // What was said in a thread matches too: the engine's index answers once the query has three
  // characters, a moment after typing stops.
  const [contentSearch, setContentSearch] = useState<ContentSearchState>(EMPTY_CONTENT_SEARCH);
  const contentSearchActive = open && page === null && !actionsOnly;
  useEffect(() => {
    setContentSearch((prev) => beginContentSearch(prev, q, contentSearchActive));
    if (!contentSearchActive || q.length < 3) return;
    let live = true;
    const t = setTimeout(() => {
      void searchThreads(q)
        .catch(() => ({}))
        .then((hits) => {
          if (live) setContentSearch((prev) => finishContentSearch(prev, q, hits));
        });
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q, contentSearchActive]);

  const contentHits = contentSearch.hits;
  const searching = contentSearchActive && contentSearch.pending;

  // biome-ignore lint/correctness/useExhaustiveDependencies: sublists read live store state when open or themes/harnesses change
  const modelSublist = useMemo(
    () => (page === "models" ? modelSublistItems() : { harnessName: "", items: [] }),
    [page, open, selectedId, selectedConfig, harnesses],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: actions read live state when the palette opens
  const allActions = useMemo(
    () => (page === null ? baseActions() : []),
    [page, open, selectedId, harnesses, themesSnapshot, themeMode, themeActive, sort],
  );
  const indexedActions = useMemo(
    () =>
      allActions.map((action) => ({
        action,
        haystack: `${action.label} ${action.words ?? ""} ${action.detail ?? ""}`.toLowerCase(),
      })),
    [allActions],
  );
  const allActionLabels = useMemo(() => allActions.map((a) => a.label), [allActions]);
  const runningSet = useMemo(() => new Set(runningIds ? runningIds.split("\u0000") : []), [runningIds]);
  const scopedThreads = useMemo(
    () =>
      sessions
        .filter((s) => scope === "all" || s.cwd === projectCwd || s.worktree?.repo === projectCwd)
        .map((session) => {
          const pull = pullOfThread(session);
          return { session, pull, haystack: threadHaystack(session, pull).toLowerCase() };
        }),
    [sessions, scope, projectCwd],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: actions read live state when the palette opens
  const results = useMemo<Result[]>(() => {
    if (page === "themes") {
      return themeSublistItems()
        .filter((t) => !q || matches(`${t.label} ${t.name} ${t.description} ${t.mode} ${t.source}`, q))
        .map((theme): Result => ({ kind: "theme", theme }));
    }
    if (page === "models") {
      return modelSublist.items
        .filter((m) => !q || matches(`${m.label} ${m.id} ${m.detail ?? ""}`, q))
        .map((model): Result => ({ kind: "model", model }));
    }
    const actions = ranked(
      indexedActions
        .filter(({ action: a, haystack }) =>
          q ? matchesLower(haystack, q) || fuzzyTitle(a.label, q) : !a.searchOnly,
        )
        .map(({ action }) => action),
      q,
    ).map((action): Hit => ({ kind: "action", action }));
    // Settings rows, projects, pull requests and shortcuts, each under its heading after the actions.
    const found = searchGroups(q, allActionLabels).map((action): Hit => ({ kind: "action", action }));
    if (actionsOnly) return [...actions, ...found];
    const limit = q ? 40 : 8;
    const exactThreads: typeof scopedThreads = [];
    const restThreads: typeof scopedThreads = [];
    for (const entry of scopedThreads) {
      if (!q || matchesLower(entry.haystack, q) || entry.session.id in contentHits) exactThreads.push(entry);
      else restThreads.push(entry);
    }
    const fuzzyThreads = new Set<string>();
    const matchedThreads = [...exactThreads];
    if (q && exactThreads.length < limit) {
      for (const entry of restThreads) {
        if (!fuzzyTitle(entry.session.title ?? "", q)) continue;
        fuzzyThreads.add(entry.session.id);
        matchedThreads.push(entry);
      }
    }
    const threads = matchedThreads
      .sort(
        ({ session: a }, { session: b }) =>
          Number(fuzzyThreads.has(a.id)) - Number(fuzzyThreads.has(b.id)) ||
          (sort === "title"
            ? (a.title || "New thread").localeCompare(b.title || "New thread")
            : sort === "activity"
              ? Number(runningSet.has(b.id)) - Number(runningSet.has(a.id)) ||
                (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
              : (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
      )
      .slice(0, limit)
      .map(({ session: s, pull, haystack }): Result => {
        const state = useApp.getState();
        return {
          kind: "thread",
          session: s,
          id: s.id,
          title: s.title || "New thread",
          detail:
            q && contentHits[s.id] && !matchesLower(haystack, q)
              ? `“${contentHits[s.id]}”`
              : [
                  projectName(s.worktree?.repo || s.cwd),
                  s.worktree?.branch,
                  pull && `#${pull.number}`,
                  modelName(s.model),
                ]
                  .filter(Boolean)
                  .join(" · "),
          open: s.id === selectedId,
          settled: s.id !== selectedId && statusOf(state, s.id) === "done",
        };
      });
    if (!q) {
      const primary = ["new", "new-worktree", "switch-model", "switch-theme", "settings-general"];
      const quick = primary.flatMap((id) => actions.filter((r) => r.action.id === id && !r.action.disabled));
      const more = actions
        .filter((r) => !quick.includes(r))
        .map((r) => ({
          ...r,
          action: { ...r.action, group: r.action.group ?? "More actions" },
        }));
      return [...quick, ...threads, ...more];
    }

    // Direct destinations are useful immediately. Keep keyword-only matches below threads.
    let keywordSettings = 0;
    const destinations = [...actions.slice(0, 12), ...found].filter(
      ({ action }) =>
        !threads.length || action.group !== "Settings" || rankOf(action, q) < 3 || ++keywordSettings <= 2,
    );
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
  }, [
    page,
    modelSublist,
    indexedActions,
    allActionLabels,
    scopedThreads,
    q,
    selectedId,
    actionsOnly,
    open,
    contentHits,
    sort,
    runningSet,
    themesSnapshot,
    themeMode,
    themeActive,
    statusMarks,
  ]);

  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const navigated = useRef(false);
  const filterKey = `${q}\u0000${sort}\u0000${scope}\u0000${page ?? ""}`;
  const prevFilterKey = useRef(filterKey);
  if (prevFilterKey.current !== filterKey) {
    prevFilterKey.current = filterKey;
    navigated.current = false;
  }
  const first = results[0];
  const firstValue = first ? resultKey(first) : "";
  const effectiveActive =
    navigated.current && results.some((r) => resultKey(r) === activeValue) ? activeValue : firstValue;

  useLayoutEffect(() => {
    void effectiveActive;
    void results;
    const option = input.current?.closest("[cmdk-root]")?.querySelector("[data-glide-current]");
    if (option) input.current?.setAttribute("aria-activedescendant", option.id);
    else input.current?.removeAttribute("aria-activedescendant");
  }, [effectiveActive, results]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset active highlight when query, sort, scope or page changes
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      if (!navigated.current && list.current) list.current.scrollTop = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [q, sort, scope, page, firstValue]);

  const grouped = useMemo(() => {
    const sections: { heading: string; items: Result[] }[] = [];
    const byHeading = new Map<string, { heading: string; items: Result[] }>();
    for (const r of results) {
      const heading = groupOf(r, q, sort, modelSublist.harnessName);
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
  }, [results, q, sort, modelSublist.harnessName]);

  const quickActions = !page && !actionsOnly && !q && grouped[0]?.heading === "Actions" ? grouped[0] : null;
  const active = results.find((r) => resultKey(r) === effectiveActive);
  const searchLabel =
    page === "themes" ? "Filter themes" : page === "models" ? "Filter models" : "Search threads and actions";

  const choose = (r: Result) => {
    if (r.kind === "thread") {
      selectThread(r.id);
      return;
    }
    if (r.kind === "theme") {
      setSwitcher(false);
      setPage(null);
      setQuery("");
      r.theme.run();
      return;
    }
    if (r.kind === "model") {
      setSwitcher(false);
      setPage(null);
      setQuery("");
      r.model.run();
      return;
    }
    if (r.action.disabled) return;
    if (r.action.submenu) {
      setPage(r.action.submenu);
      setQuery("");
      return;
    }
    setSwitcher(false);
    r.action.run();
  };

  return (
    <Dialog.Root
      open={open}
      modal={false}
      onOpenChange={(o) => {
        setSwitcher(o);
        if (!o) {
          setQuery("");
          setPage(null);
          setActiveValue("");
        }
      }}
    >
      <Dialog.Portal>
        <div
          data-state={open ? "open" : "closed"}
          className="rc-overlay bg-[var(--rc-lightbox-scrim-bg)] fixed inset-0 z-40"
        />
        <Dialog.Content
          aria-describedby={undefined}
          aria-modal
          onKeyDownCapture={keepTabInside}
          onEscapeKeyDown={(e) => {
            if (!page) return;
            e.preventDefault();
            setPage(null);
            setQuery("");
          }}
          style={{
            background: "var(--rc-surface)",
            width: "min(640px, 100vw - 32px)",
            maxHeight: "min(34rem, 80vh, 100vh - 48px)",
          }}
          className="rc-command-palette rounded-xl shadow-2 fixed top-1/2 left-1/2 z-50 flex -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden"
          onKeyDown={(e) => {
            if (
              !(e.target instanceof HTMLElement) ||
              e.target.closest("[role=menu]") ||
              (e.target.tagName !== "INPUT" && e.target.getAttribute("role") !== "option")
            )
              return;
            if (e.key === "Backspace" && page && query === "") {
              e.preventDefault();
              setPage(null);
              return;
            }
            if (e.key === "Tab" && !e.shiftKey && page === null) {
              e.preventDefault();
              setTemporaryScope(!onlyProject);
            }
          }}
        >
          <Dialog.Title className="sr-only">Command palette</Dialog.Title>
          <Command
            label={searchLabel}
            shouldFilter={false}
            loop
            value={effectiveActive}
            onValueChange={setActiveValue}
            onPointerMoveCapture={(e) => {
              if ((e.target as Element).closest("[cmdk-item]")) navigated.current = true;
            }}
            onKeyDownCapture={(e) => {
              if (
                quickActions &&
                !query &&
                e.target === input.current &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                !e.shiftKey &&
                (e.key === "ArrowRight" || e.key === "ArrowLeft")
              ) {
                const index = quickActions.items.findIndex((r) => resultKey(r) === effectiveActive);
                if (index >= 0) {
                  e.preventDefault();
                  const next = quickActions.items[index + (e.key === "ArrowRight" ? 1 : -1)];
                  if (next) {
                    navigated.current = true;
                    setActiveValue(resultKey(next));
                  }
                  return;
                }
              }
              if (
                ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key) ||
                (e.ctrlKey && ["n", "p", "j", "k"].includes(e.key))
              )
                navigated.current = true;
            }}
            className="flex min-h-0 flex-col"
          >
            <div className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-5">
              {page ? (
                <>
                  <button
                    type="button"
                    aria-label="Back to command palette"
                    onClick={() => {
                      setPage(null);
                      setQuery("");
                    }}
                    className="-ml-1 flex size-6 shrink-0 rc-icon-button"
                  >
                    <ArrowLeft size={14} />
                  </button>
                  <span className="inline-flex h-6 shrink-0 items-center rounded-full bg-fg/7 px-2 font-medium text-caption leading-none text-fg-muted">
                    {page === "themes" ? "Switch theme" : "Switch model"}
                  </span>
                </>
              ) : (
                <span className="flex size-5 shrink-0 items-center justify-center text-fg-muted">
                  <Search size={18} />
                </span>
              )}
              <Command.Input
                ref={input}
                aria-label={searchLabel}
                autoFocus
                value={query}
                onValueChange={setQuery}
                placeholder={
                  page === "themes"
                    ? "Filter themes…"
                    : page === "models"
                      ? `Filter ${modelSublist.harnessName} models…`
                      : "Search threads, projects, and commands…"
                }
                {...noTextHelpers}
                className="min-w-0 flex-1 bg-transparent text-title3 leading-6 outline-none placeholder:text-fg-faint"
              />
              {searching && results.length > 0 && (
                <span
                  className="inline-flex shrink-0 items-center gap-1.5 text-caption leading-none text-fg-faint"
                  aria-live="polite"
                >
                  <Loader2 size={12} className="animate-spin" />
                  Searching…
                </span>
              )}
              {page === null && (
                <div className="-mr-1 flex shrink-0 items-center gap-1">
                  <SortMenu />
                  <FilterMenu
                    filtering={scope === "project"}
                    onScopeChange={() => setTemporaryScope(undefined)}
                  />
                </div>
              )}
              <Kbd>Esc</Kbd>
            </div>
            <Command.List
              ref={list}
              aria-label="Results"
              className={cx(
                "overflow-y-auto scroll-py-2 px-3 py-2",
                results.length > 8 && "fade-bottom [--rc-fade:24px] pb-4",
              )}
            >
              <Command.Empty className="px-3 py-8 text-center text-callout text-fg-muted">
                {searching ? (
                  <span className="inline-flex items-center gap-2 text-fg-faint">
                    <Loader2 size={13} className="animate-spin" />
                    Searching threads…
                  </span>
                ) : page === null && scope === "project" && projectCwd ? (
                  <>
                    Nothing matches “{q}” in {projectName(projectCwd)}.{" "}
                    <button
                      type="button"
                      className="text-accent underline"
                      onClick={(e) => {
                        e.currentTarget.closest('[role="dialog"]')?.querySelector("input")?.focus();
                        setTemporaryScope(false);
                      }}
                    >
                      Search all projects
                    </button>
                  </>
                ) : (
                  <>Nothing matches “{q}”.</>
                )}
              </Command.Empty>
              <div className="relative">
                <GlideHighlight
                  clip
                  radius="rounded-menu-item"
                  hoverFill="bg-transparent"
                  currentFill="bg-accent/12"
                />
                {grouped.map((section) => (
                  <Command.Group
                    key={section.heading}
                    heading={section.heading}
                    className={cx(
                      section === quickActions && "rc-quick-actions [&_[cmdk-group-heading]]:sr-only",
                      "first-of-type:[&_[cmdk-group-heading]]:pt-1 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-caption [&_[cmdk-group-heading]]:text-fg-muted",
                    )}
                  >
                    {section.items.map((r) => {
                      const itemValue = resultKey(r);
                      const selected = effectiveActive === itemValue;
                      if (section === quickActions && r.kind === "action") {
                        return (
                          <Command.Item
                            key={itemValue}
                            value={itemValue}
                            aria-label={r.action.label}
                            title={r.action.label}
                            data-glide-current={selected ? "" : undefined}
                            onSelect={() => choose(r)}
                            className={cx(
                              "relative flex min-h-9 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-menu-item px-2 text-callout outline-none",
                              selected && "text-accent",
                            )}
                          >
                            <r.action.icon className="relative z-10 shrink-0" size={18} />
                            <span className="relative z-10 max-w-full truncate">
                              {r.action.id === "new-worktree" ? "New worktree" : r.action.label}
                            </span>
                          </Command.Item>
                        );
                      }
                      const disabled = r.kind === "action" && !!r.action.disabled;
                      return (
                        <Command.Item
                          key={itemValue}
                          value={itemValue}
                          disabled={disabled}
                          data-glide-current={selected ? "" : undefined}
                          onSelect={() => choose(r)}
                          className={cx(
                            "relative flex w-full cursor-pointer items-center gap-2 rounded-menu-item px-2 text-left outline-none",
                            r.kind === "thread" ? "min-h-12 py-1.5" : "min-h-9 py-1",
                            disabled && "cursor-default text-fg-muted opacity-60",
                          )}
                        >
                          {r.kind === "thread" ? (
                            <>
                              <ProjectMark
                                name={projectName(r.session.worktree?.repo || r.session.cwd)}
                                project={
                                  r.session.workspaceUnknown
                                    ? undefined
                                    : {
                                        path: r.session.worktree?.repo || r.session.cwd,
                                        host: r.session.host,
                                      }
                                }
                                className="relative z-10 mr-1"
                                size={24}
                              />
                              <span className="relative z-10 min-w-0 flex-1">
                                <span className="block truncate text-callout leading-5 text-fg">
                                  {highlight(r.title, q)}
                                </span>
                                <span className="block truncate text-sub leading-4 text-fg-muted">
                                  {r.detail}
                                </span>
                              </span>
                              <ThreadMarker open={r.open} settled={r.settled} />
                              <span className="relative z-10 shrink-0 text-caption text-fg-muted tabular">
                                {relativeAge(r.session.updatedAt)}
                              </span>
                            </>
                          ) : r.kind === "theme" ? (
                            <>
                              {r.theme.swatches ? (
                                <span className="relative z-10 flex size-5 shrink-0 items-center justify-center">
                                  <span
                                    aria-hidden
                                    className="flex size-4 items-end justify-end overflow-hidden rounded-xs border border-border-strong p-0.5"
                                    style={{ backgroundColor: r.theme.swatches.bg }}
                                  >
                                    <span
                                      className="size-1.5 rounded-full"
                                      style={{ backgroundColor: r.theme.swatches.accent }}
                                    />
                                  </span>
                                </span>
                              ) : (
                                <span className="relative z-10 flex size-5 shrink-0 items-center justify-center">
                                  <SunMoon size={16} className={selected ? "text-accent" : "text-fg-muted"} />
                                </span>
                              )}
                              <span className="relative z-10 min-w-0 flex-1 truncate text-callout leading-5 text-fg">
                                {highlight(r.theme.label, q)}
                              </span>
                              <span className="relative z-10 shrink-0 text-sub leading-5 text-fg-muted">
                                {r.theme.source === "system"
                                  ? "Match system"
                                  : r.theme.source === "user" || r.theme.source === "project"
                                    ? `${r.theme.mode === "light" ? "Light" : "Dark"} · Custom`
                                    : r.theme.mode === "light"
                                      ? "Light"
                                      : "Dark"}
                              </span>
                              {r.theme.active && (
                                <Check size={14} className="relative z-10 shrink-0 text-accent" />
                              )}
                            </>
                          ) : r.kind === "model" ? (
                            <>
                              <span className="relative z-10 flex size-5 shrink-0 items-center justify-center">
                                <Cpu size={16} className={selected ? "text-accent" : "text-fg-muted"} />
                              </span>
                              <span className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
                                <span className="truncate text-callout leading-5 text-fg">
                                  {highlight(r.model.label, q)}
                                </span>
                                {r.model.detail && (
                                  <span className="shrink-0 truncate text-caption leading-5 text-fg-muted">
                                    {r.model.detail}
                                  </span>
                                )}
                              </span>
                              {r.model.active && (
                                <Check size={14} className="relative z-10 shrink-0 text-accent" />
                              )}
                            </>
                          ) : (
                            <>
                              <span className="relative z-10 flex size-5 shrink-0 items-center justify-center">
                                <r.action.icon
                                  size={16}
                                  className={selected ? "text-accent" : "text-fg-muted"}
                                />
                              </span>
                              <span className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
                                <span className="truncate text-callout leading-5 text-fg">
                                  {highlight(r.action.label, q)}
                                </span>
                                {r.action.id === "machines" && machinesStatus}
                                {r.action.id === "loops" && <LoopsNavStatus />}
                                {r.action.group && !r.action.submenu && r.action.detail && (
                                  <span className="shrink-0 truncate text-sub leading-5 text-fg-muted">
                                    {r.action.detail}
                                  </span>
                                )}
                              </span>
                              {r.action.disabled ? (
                                <span className="relative z-10 shrink-0 truncate text-sub leading-5 text-fg">
                                  {r.action.disabled}
                                </span>
                              ) : r.action.submenu ? (
                                <span className="relative z-10 inline-flex shrink-0 items-center gap-1.5 text-caption text-fg-faint">
                                  {r.action.detail && <span className="truncate">{r.action.detail}</span>}
                                  <ChevronRight size={14} className="shrink-0" />
                                </span>
                              ) : (
                                r.action.keys && (
                                  <span className="relative z-10 inline-flex shrink-0 items-center">
                                    <Kbd>{r.action.keys}</Kbd>
                                  </span>
                                )
                              )}
                            </>
                          )}
                          {selected &&
                            !disabled &&
                            r.kind === "action" &&
                            !r.action.submenu &&
                            !r.action.keys && (
                              <CornerDownLeft size={12} className="relative z-10 shrink-0 text-fg-faint" />
                            )}
                        </Command.Item>
                      );
                    })}
                  </Command.Group>
                ))}
              </div>
            </Command.List>
            <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-4 py-2 text-caption leading-none text-fg-muted">
              <span className="inline-flex items-center gap-1.5 leading-none">
                {quickActions && active && quickActions.items.includes(active) && (
                  <span className="hidden sm:inline-flex">
                    <Kbd>← →</Kbd>
                  </span>
                )}
                <Kbd>↑</Kbd>
                <Kbd>↓</Kbd> Navigate
              </span>
              <span className="inline-flex items-center gap-1.5 leading-none">
                <Kbd>Enter</Kbd>{" "}
                {page ? "Select" : active?.kind === "action" && !active.action.submenu ? "Run" : "Open"}
              </span>
              {page ? (
                <span className="inline-flex items-center gap-1.5 leading-none">
                  <Kbd>Esc</Kbd> Back
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 leading-none">
                  <Kbd>Tab</Kbd> Scope
                </span>
              )}
              <span className="flex-1" />
              <span className="truncate leading-none text-fg-muted">
                {page === "themes"
                  ? "Themes"
                  : page === "models"
                    ? modelSublist.harnessName
                    : scope === "all"
                      ? "All projects"
                      : projectName(projectCwd)}
              </span>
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
