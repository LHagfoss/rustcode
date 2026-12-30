// What ⌘K finds besides threads and actions, once something is typed: every row of Settings
// (it opens on that row), the projects (a new thread in one), the pull requests the app has read
// (the thread on its branch, else GitHub) and the shortcuts that run a command. Each kind is a
// group of its own under its heading, after the actions. Plain data over the store, so the tests
// read the results without drawing the palette.

import { projectName, type SessionSummary } from "../acp/types";
import { APP_COMMANDS, type AppCommand } from "../lib/keys";
import { openExternal } from "../lib/native";
import { projectLabel, registeredProjects } from "../state/projectBook";
import { type Project, projectsOn } from "../state/projects";
import { cachedPulls, pullForBranch } from "../state/pulls";
import { runShortcut } from "../state/shortcuts";
import {
  openSettingAt,
  type SettingsSection,
  selectThread,
  shortcutHint,
  startNewThread,
  useApp,
} from "../state/store";
import { FolderOpen, Settings as Gear, GitMerge, GitPullRequest } from "./icons";
import { Keyboard } from "./iconsExtra";
import { matches, matchesLower, type PaletteAction, ranked } from "./paletteActions";
import { SETTINGS_INDEX, settingTarget } from "./settingsIndex";

/** How many of each group a query shows, so one kind cannot push the others out of view. */
export const GROUP_LIMIT = { settings: 6, projects: 4, pulls: 6, shortcuts: 5 } as const;

/** The name each Settings page has in its nav (ui/Settings.tsx). */
const PAGE_NAMES: Record<SettingsSection, string> = {
  general: "General",
  chat: "Chat",
  permissions: "Permissions",
  appearance: "Appearance",
  keyboard: "Keyboard",
  agents: "Harnesses",
  orchestration: "Delegation",
  mcp: "MCP Servers",
  skills: "Skills",
  connections: "Connections",
  voice: "Voice & computer use",
  machines: "Machines",
  remote: "Remote access",
  outside: "Outside agents",
  usage: "Usage",
  statistics: "Statistics",
  diagnostics: "Diagnostics",
  about: "About",
};

const RUNNABLE_COMMANDS = APP_COMMANDS.filter(
  (c) =>
    c.group !== "Composer" &&
    !c.id.startsWith("composer-") &&
    !["answer-approval", "find-in-thread", "command-palette"].includes(c.id),
);
const RUNNABLE_LABELS = new Set(RUNNABLE_COMMANDS.map((c) => c.label));
const INDEXED_SETTINGS = SETTINGS_INDEX.filter(
  (e) => !(e.section === "keyboard" && RUNNABLE_LABELS.has(e.title)),
).map((e) => ({
  entry: e,
  haystack: `${e.title} ${e.keywords ?? ""} ${PAGE_NAMES[e.section]}`.toLowerCase(),
}));
const INDEXED_COMMANDS = RUNNABLE_COMMANDS.map((c) => ({
  command: c,
  lowerLabel: c.label.toLowerCase(),
  haystack: `${c.label} shortcut keyboard key ${c.group}`.toLowerCase(),
}));

/**
 * The shortcuts ⌘K can run: the window's commands. The composer's keys, the approval digits, the
 * find bar belong to what has focus, and ⌘K itself is open already.
 */
export function runnableCommands(): AppCommand[] {
  return RUNNABLE_COMMANDS;
}

function settingItems(query: string): PaletteAction[] {
  const out: PaletteAction[] = [];
  for (const { entry: e, haystack } of INDEXED_SETTINGS) {
    if (!matchesLower(haystack, query)) continue;
    out.push({
      id: `setting-${e.section}-${e.title}`,
      label: e.title,
      detail: `Settings › ${PAGE_NAMES[e.section]}${e.subpage ? ` › ${e.subpage}` : ""}`,
      icon: Gear,
      words: e.keywords,
      group: "Settings",
      run: () => openSettingAt(e.section, e.title, settingTarget(e.section, e.title)),
    });
  }
  return out;
}

const projectsCache = new WeakMap<readonly SessionSummary[], Project[]>();

function cachedProjectsOn(sessions: SessionSummary[]): Project[] {
  const hit = projectsCache.get(sessions);
  if (hit) return hit;
  const computed = projectsOn(sessions);
  projectsCache.set(sessions, computed);
  return computed;
}

/** This computer's projects: the folders its threads ran in and the ones added before any did. */
function projectItems(query: string): PaletteAction[] {
  const s = useApp.getState();
  const seen = new Set<string>();
  const out: PaletteAction[] = [];
  const consider = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    const fallbackName = projectName(path);
    const name = projectLabel(path) || fallbackName;
    const label = `New thread in ${name}`;
    const words = `project folder ${fallbackName}`;
    if (!matchesLower(`${label} ${words} ${path}`.toLowerCase(), query)) return;
    out.push({
      id: `project-${path}`,
      label,
      detail: path,
      icon: FolderOpen,
      words,
      group: "Projects",
      run: () => startNewThread(path),
    });
  };
  for (const p of cachedProjectsOn(s.sessions)) consider(p.path);
  for (const p of registeredProjects()) consider(p.path);
  return out;
}

/** The pull requests read for this computer's projects, by number, title and branch. */
function pullItems(query: string): PaletteAction[] {
  const s = useApp.getState();
  const items: PaletteAction[] = [];
  for (const project of cachedProjectsOn(s.sessions)) {
    for (const pull of cachedPulls(project.path) ?? []) {
      const thread = s.sessions.find(
        (t) => (t.worktree?.repo || t.cwd) === project.path && pullForBranch([pull], t.worktree?.branch),
      );
      items.push({
        id: `pull-${project.path}-${pull.number}`,
        label: `#${pull.number} ${pull.title}`,
        detail: [project.name, pull.state === "open" && pull.draft ? "draft" : pull.state, pull.headRef].join(
          " · ",
        ),
        icon: pull.state === "merged" ? GitMerge : GitPullRequest,
        words: `pr pull request ${pull.number} ${pull.headRef} ${pull.author}`,
        group: "Pull requests",
        disabled: thread || pull.url ? undefined : "No thread or link",
        run: () => {
          if (thread) selectThread(thread.id);
          else if (pull.url) openExternal(pull.url);
        },
      });
    }
  }
  return items.filter((a) => matches(`${a.label} ${a.words} ${a.detail}`, query));
}

function shortcutItems(query: string, taken: Set<string>): PaletteAction[] {
  const out: PaletteAction[] = [];
  for (const { command: c, lowerLabel, haystack } of INDEXED_COMMANDS) {
    if (taken.has(lowerLabel) || !matchesLower(haystack, query)) continue;
    out.push({
      id: `shortcut-${c.id}`,
      label: c.label,
      icon: Keyboard,
      keys: shortcutHint(c.id) || undefined,
      words: `shortcut keyboard key ${c.group}`,
      group: "Shortcuts",
      run: () => {
        if (!runShortcut(c.id)) openSettingAt("keyboard", c.label, settingTarget("keyboard", c.label));
      },
    });
  }
  return out;
}

/**
 * The search groups for a query, capped per group and ordered by how well each row answers it: a
 * row whose title names the query comes before one only its extra words find, whichever group it
 * is in. Nothing without a query: the empty palette lists recent threads and actions. `taken`
 * holds the action labels already listed, so a shortcut that is an action too shows once.
 */
export function searchGroups(query: string, taken: Iterable<string> = []): PaletteAction[] {
  const q = query.trim();
  if (!q) return [];
  const takenLabels = new Set([...taken].map((l) => l.toLowerCase()));
  return ranked(
    [
      ...ranked(settingItems(q), q).slice(0, GROUP_LIMIT.settings),
      ...ranked(projectItems(q), q).slice(0, GROUP_LIMIT.projects),
      ...ranked(pullItems(q), q).slice(0, GROUP_LIMIT.pulls),
      ...ranked(shortcutItems(q, takenLabels), q).slice(0, GROUP_LIMIT.shortcuts),
    ],
    q,
  );
}
