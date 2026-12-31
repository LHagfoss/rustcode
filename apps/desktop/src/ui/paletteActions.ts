import { importRepositoryFolders } from "../state/threadFolders";
// What ⌘K can do that the sidebar no longer has a button for, and how it finds a thread: the
// project folder picker, the pull requests, usage and statistics pages, the sidebar's view
// options, pinning and snoozing the open thread, and the Settled shelf. Plain data over the
// store, so the tests can read the actions without drawing the palette.

import type { PullRequest } from "../acp/rustcode";
import { type ConfigOption, type Harness, projectName, type SessionSummary } from "../acp/types";
import { fuzzyScore } from "../lib/modelSearch";
import { pickFolder } from "../lib/native";
import { BUILTIN_THEMES, type Theme } from "../lib/themes";
import {
  concreteModels,
  firstModel,
  listedModel,
  normalizeDefault,
  rememberedEffort,
  selectOption,
  unavailableReason,
} from "../state/harness";
import { openNewProject } from "../state/newProject";
import { registerProject } from "../state/projectBook";
import { cachedPulls, pullForBranch } from "../state/pulls";
import { folderKeyOf } from "../state/sidebarHidden";
import {
  applySidebarSort,
  PREF,
  readPref,
  SETTLE_AFTER_DEFAULT_DAYS,
  SIDEBAR_SORTS,
  settleAfterDays,
  settleAfterMs,
  sidebarDensity,
  sidebarSort,
  writePref,
} from "../state/sidebarPrefs";
import { shelfKey } from "../state/sidebarRows";
import { snoozePresets } from "../state/snooze";
import {
  askCustomSnooze,
  effortMemory,
  harnessesOn,
  newThreadChoice,
  openSettings,
  pickNewThreadChoice,
  setActiveTheme,
  setPanel,
  setPinned,
  setTheme,
  shortcutHint,
  snoozeThread,
  startNewThread,
  statusOf,
  threadSeenAt,
  toggleSidebar,
  useApp,
} from "../state/store";
import { sidebarIdle } from "../state/thread";
import { splitThreadKey } from "../state/threadKeys";
import { isShownHere, readVisibility, showThreadsHere } from "../state/threadVisibility";
import { openComposerHelp } from "./ComposerHelp";
import {
  ArrowDownUp,
  CircleDot,
  CircleHelp,
  Clock,
  FolderOpen,
  FolderPlus,
  Gauge,
  GitPullRequest,
  Globe,
  Layers,
  type LucideIcon,
  Pin,
  PinOff,
  Rows3,
  Search,
  Smartphone,
} from "./icons";
import { Archive, BarChart3, Filter } from "./iconsExtra";
import {
  clampEffort,
  dedupeModels,
  modelDisplayName,
  modelThreadWrites,
  orderEfforts,
  writeModelPick,
} from "./ModelPicker";

export type PaletteSublist = "themes" | "models";

export interface PaletteAction {
  id: string;
  label: string;
  detail?: string;
  icon: LucideIcon;
  keys?: string;
  /** Extra words it is found by. */
  words?: string;
  disabled?: string;
  /** The heading it is listed under (ui/paletteSearch.ts); none is Actions. */
  group?: string;
  /** Listed only once something is typed, so the full list keeps to what is used often. */
  searchOnly?: boolean;
  /** The part of its label a query must name for it to lead the results (`Chat` of `Settings: Chat`). */
  name?: string;
  projectMatch?: "exact" | "prefix" | "path";
  project?: { host: string; model?: string };
  /** Opens a drill-down sub-list instead of closing the palette. */
  submenu?: PaletteSublist;
  run: () => void;
}

/** Async thread-content search state: retains previous hits while a new query is in flight. */
export interface ContentSearchState {
  query: string;
  hits: Record<string, string>;
  pending: boolean;
}

export const EMPTY_CONTENT_SEARCH: ContentSearchState = { query: "", hits: {}, pending: false };

/** Transitions content search when the query or mode changes, keeping previous hits while pending. */
export function beginContentSearch(
  prev: ContentSearchState,
  query: string,
  active: boolean,
): ContentSearchState {
  if (!active || query.length < 3) return EMPTY_CONTENT_SEARCH;
  if (prev.query === query && !prev.pending) return prev;
  return { query, hits: prev.hits, pending: true };
}

/** Commits resolved content hits only if they still match the active query. */
export function finishContentSearch(
  prev: ContentSearchState,
  query: string,
  hits: Record<string, string>,
): ContentSearchState {
  if (prev.query !== query) return prev;
  return { query, hits, pending: false };
}

export interface PaletteThemeItem {
  id: string;
  name: string;
  label: string;
  description: string;
  mode: "dark" | "light" | "system";
  source: "builtin" | "user" | "project" | "system";
  active: boolean;
  swatches?: { bg: string; surface: string; accent: string; text: string };
  run: () => void;
}

/** All selectable themes for the palette's theme drill-down (System + built-in + custom). */
export function themeSublistItems(): PaletteThemeItem[] {
  const s = useApp.getState();
  const themes: Theme[] = s.themes?.themes.length ? s.themes.themes : BUILTIN_THEMES;
  return [
    {
      id: "theme:system",
      name: "system",
      label: "System",
      description: "Match OS appearance",
      mode: "system",
      source: "system",
      active: s.theme === "system",
      run: () => setTheme("system"),
    },
    ...themes.map(
      (t): PaletteThemeItem => ({
        id: `theme:${t.name}`,
        name: t.name,
        label: t.description || t.name,
        description: t.description,
        mode: t.mode,
        source: t.source,
        active: s.theme !== "system" && s.themeActive === t.name,
        swatches: {
          bg: t.tokens.bg,
          surface: t.tokens.surface_2,
          accent: t.tokens.accent,
          text: t.tokens.text,
        },
        run: () => void setActiveTheme(t.name),
      }),
    ),
  ];
}

export interface PaletteModelItem {
  id: string;
  label: string;
  detail?: string;
  active: boolean;
  run: () => void;
}

function firstThreadConfig(threads: Record<string, { configOptions: ConfigOption[] }>): ConfigOption[] {
  for (const t of Object.values(threads)) {
    if (t.configOptions.length) return t.configOptions;
  }
  return [];
}

function harnessListedChoices(harness: Harness): { value: string; name: string; description?: string }[] {
  return harness.models.map((m) => ({ value: m.id, name: m.name }));
}

/** Selectable models for the active thread (or new-thread draft) in the palette's model drill-down. */
export function modelSublistItems(): { harnessName: string; items: PaletteModelItem[]; disabled?: string } {
  const s = useApp.getState();
  const thread = s.selectedId ? s.threads[s.selectedId] : undefined;
  const host = thread ? splitThreadKey(thread.id).host : s.newThreadHost;
  const harnesses = harnessesOn(s, host);
  const projectCwd = host ? "" : s.projectCwd;
  const effective = newThreadChoice({ newThread: s.newThread, harnesses, projectCwd }) ?? {
    harness: "rustcode",
    model: null,
    effort: null,
  };
  const harnessId = thread ? (thread.harness?.id ?? "rustcode") : effective.harness;
  const harness = harnesses?.harnesses.find((h) => h.id === harnessId);
  const harnessName = harness?.name ?? harnessId;
  const disabled = harness && unavailableReason(harness);
  if (disabled) return { harnessName, items: [], disabled };

  let choices: { value: string; name: string; description?: string }[] = [];
  let currentModel: string | undefined;
  let currentEffort: string | null | undefined;

  if (thread) {
    const m = selectOption(thread.configOptions, "model");
    const e = selectOption(thread.configOptions, "effort");
    let raw = m?.choices ?? [];
    const external = !!harness && !harness.builtin;
    if (external && raw.length <= 1 && harness.models.length > raw.length) {
      const own = raw.filter((c) => !harness.models.some((x) => x.id === c.value));
      raw = [...own, ...harnessListedChoices(harness)];
    }
    const visible = concreteModels(
      harnessId,
      raw.map((choice) => ({
        id: choice.value,
        name: harness?.models.find((entry) => entry.id === choice.value)?.name || choice.name || choice.value,
        description: choice.description,
      })),
    );
    choices = visible.map(({ id, name, description }) => ({ value: id, name, description }));
    currentModel = listedModel(harnessId, visible, m?.current)?.id ?? m?.current;
    currentEffort = e?.current;
  } else if (harness?.models.length) {
    const visible = concreteModels(harness.id, harness.models);
    const known = harness.builtin ? selectOption(firstThreadConfig(s.threads), "model")?.current : undefined;
    const entry =
      listedModel(harness.id, visible, effective.model) ??
      listedModel(harness.id, visible, known) ??
      firstModel(harness.id, visible);
    choices = visible.map((m) => ({ value: m.id, name: m.name }));
    currentModel = entry?.id;
    currentEffort = effective.effort;
  } else if (!harness || harness.builtin) {
    const known = firstThreadConfig(s.threads);
    const m = selectOption(known, "model");
    const e = selectOption(known, "effort");
    choices = m?.choices ?? [];
    currentModel = effective.model ?? m?.current;
    currentEffort = effective.effort ?? e?.current;
  }

  const deduped = dedupeModels(choices, currentModel);
  const items: PaletteModelItem[] = deduped.map((choice) => {
    const label = modelDisplayName(choice);
    return {
      id: choice.value,
      label,
      detail: choice.value !== label ? choice.value : choice.description,
      active: choice.value === currentModel,
      run: () => {
        const entry = harness?.models.find((m) => m.id === choice.value);
        const remembered = rememberedEffort(effortMemory(), harnessId, choice.value);
        if (thread) {
          const writes = modelThreadWrites(entry, choice.value, currentEffort, remembered, true);
          void writeModelPick(thread.id, writes);
          return;
        }
        const levels = orderEfforts(entry?.efforts ?? []);
        const nextEffort = levels.length
          ? clampEffort(entry, levels, currentEffort, remembered)
          : effective.effort;
        const merged = { ...effective, harness: harnessId, model: choice.value, effort: nextEffort };
        pickNewThreadChoice(harnesses ? normalizeDefault(harnesses, merged) : merged, host);
      },
    };
  });

  return { harnessName, items };
}

let lastQuery = "";
let lastQueryWords: string[] = [];

function queryWords(query: string): string[] {
  if (query === lastQuery) return lastQueryWords;
  lastQuery = query;
  lastQueryWords = query.toLowerCase().split(/\s+/).filter(Boolean);
  return lastQueryWords;
}

/** Every word of the query appears in the text. */
export function matches(text: string, query: string): boolean {
  const words = queryWords(query);
  if (words.length === 0) return true;
  const hay = text.toLowerCase();
  return words.every((w) => hay.includes(w));
}

function nearWord(word: string, q: string) {
  if (word.length <= q.length * 2 && fuzzyScore(q, word) !== null) return true;
  if (q.length < 4 || Math.abs(word.length - q.length) > 1) return false;
  let i = 0;
  while (i < q.length && q[i] === word[i]) i++;
  if (word.length > q.length) return word.slice(i + 1) === q.slice(i);
  if (word.length < q.length) return word.slice(i) === q.slice(i + 1);
  return (
    word.slice(i + 1) === q.slice(i + 1) ||
    (word[i] === q[i + 1] && word[i + 1] === q[i] && word.slice(i + 2) === q.slice(i + 2))
  );
}

const titleParts = new Map<string, { words: string[]; initials: string }>();

function splitTitle(lower: string) {
  const cached = titleParts.get(lower);
  if (cached) return cached;
  const words = lower.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const parts = { words, initials: words.map((w) => w[0]).join("") };
  if (titleParts.size >= 2048) titleParts.clear();
  titleParts.set(lower, parts);
  return parts;
}

export function fuzzyTitle(title: string, query: string) {
  const lower = title.toLowerCase();
  for (const q of queryWords(query)) {
    if (lower.includes(q)) continue;
    if (q.length < 3 || !/^\p{L}+$/u.test(q)) return false;
    const { words, initials } = splitTitle(lower);
    if (!initials.includes(q) && !words.some((w) => nearWord(w, q))) return false;
  }
  return true;
}

/** Every word of the query starts a word of the title: what the action is called, not a hidden word. */
export function titleMatches(title: string, query: string): boolean {
  const qWords = queryWords(query);
  if (qWords.length === 0) return true;
  const { words } = splitTitle(title.toLowerCase());
  return qWords.every((q) => words.some((w) => w.startsWith(q)));
}

/**
 * How well an action answers the query: one named by it first, then one whose title only holds the
 * query inside it, then one found by its extra words alone.
 */
export function rankOf(a: PaletteAction, query: string): number {
  if (!query.trim()) return 0;
  if (titleMatches(a.label, query)) return 0;
  return matches(a.label, query) ? 1 : fuzzyTitle(a.label, query) ? 2 : 3;
}

/**
 * The actions in the order a query deserves: the one it names first (and the shortest of them: Open
 * Usage before Settings: Usage), then the ones whose title holds it, then the ones only its extra
 * words find. Ties keep the order they were listed in.
 */
export function ranked(actions: PaletteAction[], query: string): PaletteAction[] {
  if (!query.trim()) return actions;
  const ranks = new Map(actions.map((a) => [a, rankOf(a, query)]));
  return [...actions].sort((a, b) => {
    const rank = ranks.get(a) as number;
    const r = rank - (ranks.get(b) as number);
    return r || (rank === 0 ? a.label.length - b.label.length : 0);
  });
}

/** A thread's pull request, from the projects' saved reads (state/pulls.ts), if it has one. */
export function pullOfThread(s: SessionSummary): PullRequest | undefined {
  const branch = s.worktree?.branch;
  if (!branch) return undefined;
  return pullForBranch(cachedPulls(s.worktree?.repo || s.cwd), branch);
}

/** What a thread is found by: its title, project, branch and pull request (number and title). */
export function threadHaystack(s: SessionSummary, pull = pullOfThread(s)): string {
  return [
    s.title ?? "",
    projectName(s.worktree?.repo || s.cwd),
    projectName(s.cwd),
    s.worktree?.branch ?? "",
    pull ? `#${pull.number} PR ${pull.title}` : "",
  ].join(" ");
}

/** Whether any thread is settled: marked so, or untouched long enough to count as settled. */
function hasSettled(s: ReturnType<typeof useApp.getState>, now: number): boolean {
  const settleMs = settleAfterMs(settleAfterDays(readPref(PREF.settleAfterDays, SETTLE_AFTER_DEFAULT_DAYS)));
  const isIdle = sidebarIdle(threadSeenAt(), s.selectedId, readPref(PREF.restored, {}));
  return s.sessions.some((x) => {
    const status = statusOf(s, x.id);
    return status === "done" || (status !== "review" && isIdle(x, now, settleMs));
  });
}

/** The actions for the places and options the sidebar's buttons and filter menu used to hold. */
export function sidebarActions(now = Date.now()): PaletteAction[] {
  const s = useApp.getState();
  const working = readPref(PREF.workingSection, true);
  const projectFolders = readPref(PREF.projectFolders, false);
  const only = readPref(PREF.onlyProject, false);
  const compact = sidebarDensity(readPref(PREF.density, "detailed")) === "compact";
  const toolbar = readPref(PREF.toolbar, true);
  const showHidden = readPref(PREF.showHidden, false);
  const sort = sidebarSort();
  const open = s.selectedId ? s.sessions.find((x) => x.id === s.selectedId) : undefined;
  const shown = !!open && isShownHere(open, readVisibility(), folderKeyOf);
  const pinned = open ? s.pinned.includes(open.id) : false;
  const asleep = open ? s.snoozed[open.id] : undefined;
  const state = (on: boolean) => (on ? "On" : "Off");
  return [
    {
      id: "new-project",
      label: "New project",
      detail: "Create a new project folder and start a thread in it",
      icon: FolderPlus,
      keys: shortcutHint("new-project") || undefined,
      words: "create new project folder directory repository git init mkdir workspace",
      run: () => openNewProject(),
    },
    {
      id: "add-project",
      label: "Add project folder",
      detail: "Open an existing folder and start a thread in it",
      icon: FolderOpen,
      words: "open add folder directory workspace project",
      run: () =>
        void pickFolder(s.projectCwd || undefined).then((p) => {
          if (!p) return;
          // The same store the project tools write: a folder picked here is a
          // project before its first thread exists.
          registerProject(p);
          startNewThread(p);
        }),
    },
    {
      id: "pulls",
      label: "Open Git",
      detail: "Pull requests of this project",
      icon: GitPullRequest,
      words: "open git pull requests pr github review merge changes",
      disabled: s.agent?.pullRequests ? undefined : "Not available with this harness",
      run: () => setPanel("pulls"),
    },
    {
      id: "issues",
      label: "Open Issues",
      detail: "GitHub issues and worktree fan-out",
      icon: CircleDot,
      words: "open issues github bugs tasks worktree fan out",
      disabled: !s.agent?.pullRequests ? "Not available with this harness" : undefined,
      run: () => setPanel("issues"),
    },
    {
      id: "preview",
      label: "Open Browser Preview",
      detail: "Stream the thread's browser and pick UI elements",
      icon: Globe,
      words: "open browser preview chrome screencast inspect element picker",
      disabled: s.selectedId ? undefined : "Select a thread",
      run: () => setPanel("preview"),
    },
    {
      id: "simulator",
      label: "Open Simulator",
      detail: "iOS Simulators and Android emulators on this or a paired machine",
      icon: Smartphone,
      words: "open simulator emulator ios iphone ipad android phone device xcode",
      run: () => setPanel("simulator"),
    },
    {
      id: "composer-shortcuts",
      label: "Composer shortcuts",
      detail: "Find files, agents, machines, threads and commands",
      icon: CircleHelp,
      words: "help mentions references slash commands",
      run: openComposerHelp,
    },
    {
      id: "usage",
      label: "Open Usage",
      detail: "Plan limits and what each harness reported",
      icon: Gauge,
      words: "open settings limits quota plan tokens",
      run: () => openSettings("usage"),
    },
    {
      id: "statistics",
      label: "Statistics",
      detail: "Recorded tokens and reported cost",
      icon: BarChart3,
      words: "stats cost tokens charts",
      run: () => openSettings("statistics"),
    },
    {
      id: "sidebar-project-folders",
      label: "Sidebar: Project folders",
      detail: state(projectFolders),
      icon: Layers,
      words: "view automatic filing inline thread groups",
      run: () => writePref(PREF.projectFolders, !projectFolders),
    },
    {
      id: "sidebar-group",
      label: "Sidebar: Create folders from repositories",
      icon: Layers,
      words: "view folders projects list",
      run: () => {
        writePref(PREF.projectFolders, true);
        importRepositoryFolders(useApp.getState().sessions);
      },
    },
    {
      id: "sidebar-working",
      label: "Sidebar: Working at the top",
      detail: state(working),
      icon: Layers,
      words: "view shelf running section",
      run: () => writePref(PREF.workingSection, !working),
    },
    {
      id: "sidebar-only",
      label: s.projectCwd ? `Sidebar: Only ${projectName(s.projectCwd)}` : "Sidebar: Only this project",
      detail: state(only),
      icon: Filter,
      words: "view filter one project",
      disabled: s.projectCwd ? undefined : "No project open",
      run: () => writePref(PREF.onlyProject, !only),
    },
    {
      id: "sidebar-toolbar",
      label: "Sidebar: Toolbar",
      detail: state(toolbar),
      icon: Search,
      words: "view search filter sort new thread buttons header",
      run: () => writePref(PREF.toolbar, !toolbar),
    },
    ...SIDEBAR_SORTS.map(
      (option): PaletteAction => ({
        id: `sidebar-sort-${option.id}`,
        label: `Sidebar: Sort by ${option.label.toLowerCase()}`,
        detail: sort === option.id ? "On" : undefined,
        icon: ArrowDownUp,
        words: "view order sort list threads",
        run: () => applySidebarSort(option.id),
      }),
    ),
    {
      id: "sidebar-density",
      label: "Sidebar: Compact rows",
      detail: state(compact),
      icon: Rows3,
      words: "view density dense detailed one line thread rows list",
      run: () => writePref(PREF.density, compact ? "detailed" : "compact"),
    },
    {
      id: "sidebar-show-hidden",
      label: "Sidebar: Show hidden on this computer",
      detail: state(showHidden),
      icon: Filter,
      words: "view hidden unhide threads folders projects machine",
      run: () => writePref(PREF.showHidden, !showHidden),
    },
    {
      id: "settled-open",
      label: "Open settled threads",
      detail: "Search settled threads in the sidebar",
      icon: Archive,
      words: "done archive shelf",
      disabled: hasSettled(s, now) ? undefined : "No settled threads",
      run: () => {
        if (useApp.getState().sidebarHidden) toggleSidebar();
        writePref(shelfKey("settled"), true);
      },
    },
    ...(open
      ? [
          {
            id: "pin",
            label: pinned ? "Unpin this thread" : "Pin this thread",
            icon: pinned ? PinOff : Pin,
            words: "pinned top favourite",
            run: () => setPinned([open.id], !pinned),
          } satisfies PaletteAction,
          {
            id: "show-here",
            label: shown ? "Hide this thread on this computer" : "Show this thread on this computer",
            icon: Filter,
            words: "hidden unhide sidebar list machine",
            run: () => showThreadsHere([open.id], !shown),
          } satisfies PaletteAction,
          ...snoozeActions(open.id, asleep, now),
        ]
      : []),
  ];
}

function snoozeActions(id: string, asleep: number | undefined, now: number): PaletteAction[] {
  return [
    ...snoozePresets(now).map(
      (p): PaletteAction => ({
        id: `snooze-${p.label}`,
        label: `Snooze this thread: ${p.label}`,
        icon: Clock,
        words: "later remind hide wake",
        run: () => snoozeThread(id, p.at),
      }),
    ),
    {
      id: "snooze-custom",
      label: "Snooze this thread: Custom…",
      icon: Clock,
      words: "later remind hide wake date time",
      run: () => askCustomSnooze(id),
    },
    ...(asleep
      ? [
          {
            id: "unsnooze",
            label: "Wake this thread",
            icon: Clock,
            words: "snoozed unsnooze back",
            run: () => snoozeThread(id, null),
          } satisfies PaletteAction,
        ]
      : []),
  ];
}
