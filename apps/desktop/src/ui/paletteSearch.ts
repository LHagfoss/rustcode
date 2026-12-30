// What ⌘K finds besides threads and actions, once something is typed: every row of Settings
// (it opens on that row), the projects (a new thread in one), the pull requests the app has read
// (the thread on its branch, else GitHub) and the shortcuts that run a command. Each kind is a
// group of its own under its heading, after the actions. Plain data over the store, so the tests
// read the results without drawing the palette.

import { modelName, projectName, type SessionSummary } from "../acp/types";
import { APP_COMMANDS, type AppCommand } from "../lib/keys";
import { openExternal } from "../lib/native";
import { projectLabel, registeredProjects } from "../state/projectBook";
import { type Project, projectsOn } from "../state/projects";
import { cachedPulls, pullForBranch } from "../state/pulls";
import { runShortcut } from "../state/shortcuts";
import { openSettingAt, type SettingsSection, selectThread, shortcutHint, useApp } from "../state/store";
import { projectFoldersForThreads, readFolders } from "../state/threadFolders";
import { LOCAL_HOST, splitThreadKey } from "../state/threadKeys";
import { latestForNewThread, startFromLatest, startNewThreadFromContext } from "../state/threadOpen";
import { FolderOpen, Settings as Gear, GitMerge, GitPullRequest } from "./icons";
import { Keyboard } from "./iconsExtra";
import { matches, type PaletteAction, ranked, titleMatches } from "./paletteActions";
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
  plugins: "Plugins",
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

/**
 * The shortcuts ⌘K can run: the window's commands. The composer's keys, the approval digits, the
 * find bar belong to what has focus, and ⌘K itself is open already.
 */
export function runnableCommands(): AppCommand[] {
  return APP_COMMANDS.filter(
    (c) =>
      c.group !== "Composer" &&
      !c.id.startsWith("composer-") &&
      !["answer-approval", "find-in-thread", "command-palette"].includes(c.id),
  );
}

function settingItems(query: string, runnable: Set<string>): PaletteAction[] {
  return SETTINGS_INDEX.filter(
    // A runnable shortcut is in the Shortcuts group already; its Keyboard row would repeat it.
    (e) => !(e.section === "keyboard" && runnable.has(e.title)),
  )
    .filter((e) => matches(`${e.title} ${e.keywords ?? ""} ${PAGE_NAMES[e.section]}`, query))
    .map(
      (e): PaletteAction => ({
        id: `setting-${e.section}-${e.title}`,
        label: e.title,
        detail: `Settings › ${PAGE_NAMES[e.section]}${e.subpage ? ` › ${e.subpage}` : ""}`,
        icon: Gear,
        words: e.keywords,
        group: "Settings",
        run: () => openSettingAt(e.section, e.title, settingTarget(e.section, e.title)),
      }),
    );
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
  const folders = projectFoldersForThreads(readFolders(), s.sessions).filter((f) => f.key !== "unassigned");
  const paths = new Set([
    ...cachedProjectsOn(s.sessions).map((p) => p.path),
    ...registeredProjects().map((p) => p.path),
  ]);
  const items: PaletteAction[] = [];
  function add(id: string, name: string, path: string | undefined, run: () => void) {
    const label = `New thread in ${name}`;
    if (!matches(`${label} project folder ${path ?? ""}`, query)) return;
    const projectMatch =
      name.toLowerCase() === query.toLowerCase()
        ? "exact"
        : titleMatches(name, query)
          ? "prefix"
          : path && /[\\/]/.test(query) && matches(path, query)
            ? "path"
            : undefined;
    items.push({
      id,
      name,
      label,
      detail: path,
      icon: FolderOpen,
      group: "Projects",
      run,
      projectMatch,
    });
  }
  for (const folder of folders) {
    if (folder.defaultCwd) paths.delete(folder.defaultCwd);
    add(`folder-${folder.key}`, folder.label, folder.defaultCwd, () => startNewThreadFromContext(folder.key));
  }
  for (const path of paths) {
    add(`project-${path}`, projectLabel(path) || projectName(path), path, () =>
      startFromLatest(useApp.getState().sessions, path),
    );
  }
  const rank = (item: PaletteAction) => (item.projectMatch === "exact" ? 0 : item.projectMatch ? 1 : 2);
  return items
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, GROUP_LIMIT.projects)
    .map((item) => {
      const folder = folders.find((f) => item.id === `folder-${f.key}`);
      const ids = new Set(folder?.ids);
      const latest = latestForNewThread(
        item.detail ? s.sessions : s.sessions.filter((t) => ids.has(t.id) && !t.workspaceUnknown && t.cwd),
        item.detail,
      );
      return {
        ...item,
        detail: item.detail || latest?.worktree?.repo || latest?.cwd,
        project: {
          host: latest ? splitThreadKey(latest.id).host : item.detail ? LOCAL_HOST : s.newThreadHost,
          model: modelName(latest?.model),
        },
      };
    });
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

function shortcutItems(query: string, commands: AppCommand[], taken: Set<string>): PaletteAction[] {
  return commands
    .filter((c) => !taken.has(c.label.toLowerCase()))
    .map(
      (c): PaletteAction => ({
        id: `shortcut-${c.id}`,
        label: c.label,
        icon: Keyboard,
        keys: shortcutHint(c.id) || undefined,
        words: `shortcut keyboard key ${c.group}`,
        group: "Shortcuts",
        run: () => {
          if (!runShortcut(c.id)) openSettingAt("keyboard", c.label, settingTarget("keyboard", c.label));
        },
      }),
    )
    .filter((a) => matches(`${a.label} ${a.words}`, query));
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
  const commands = runnableCommands();
  const takenLabels = new Set([...taken].map((l) => l.toLowerCase()));
  return [
    ...projectItems(q),
    ...ranked(
      [
        ...ranked(settingItems(q, new Set(commands.map((c) => c.label))), q).slice(0, GROUP_LIMIT.settings),
        ...ranked(pullItems(q), q).slice(0, GROUP_LIMIT.pulls),
        ...ranked(shortcutItems(q, commands, takenLabels), q).slice(0, GROUP_LIMIT.shortcuts),
      ],
      q,
    ),
  ];
}
