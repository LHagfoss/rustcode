// The sidebar's project folders, for the "Group by project" pref. The list is one flat list of
// every computer's threads (docs/desktop.md › Several machines); matching folder names share a group.

import type { SessionSummary } from "../acp/types";
import { projectName } from "../acp/types";
import { projectsOn } from "./projects";
import { LOCAL_HOST } from "./threadKeys";

/** One project's rows. */
export interface ProjectGroup {
  /** The folder name shared across machines. */
  key: string;
  label: string;
  items: SessionSummary[];
  /** The folder the group's threads run in on this computer: what **New thread** under it starts on. */
  project?: string;
}

/** A thread's machine: its host, or this computer when the list came from here. */
export function hostOf(session: Pick<SessionSummary, "host">): string {
  return session.host ?? LOCAL_HOST;
}

/** Group matching folder names across computers. Worktrees belong to their repository. */
export function sidebarProjects(items: readonly SessionSummary[]): ProjectGroup[] {
  const projects = new Map<string, ProjectGroup>();
  for (const item of items) {
    const project = item.worktree?.repo || item.cwd || "";
    const label = project ? projectName(project) : "No folder";
    const key = project ? `name:${label}` : "no-folder:";
    const group = projects.get(key) ?? { key, label, items: [] };
    group.items.push(item);
    if (!group.project && hostOf(item) === LOCAL_HOST && project) group.project = project;
    projects.set(key, group);
  }
  return [...projects.values()];
}

/** What dropping a thread on a project's group does: move it there, on its machine or another, or nothing. */
export type ProjectDrop =
  | { kind: "move"; path: string }
  | { kind: "moveMachine"; host: string; path: string }
  | { kind: "none" };

const folderOf = (s: Pick<SessionSummary, "cwd" | "worktree">) =>
  (s.worktree?.repo || s.cwd || "").replace(/\/+$/, "");

/**
 * A thread dropped on a project's group moves into that project's folder. A group is one folder
 * name shared across computers: the thread stays on its own machine when that machine has the
 * project, else it goes to a computer that has one — a machine with a row in the group first, then
 * this computer, then any machine whose thread list names the project (`projectsOn`). A thread
 * already in the project's folder does nothing, and a group of threads with no folder does too.
 */
export function projectDrop(
  group: Pick<ProjectGroup, "items">,
  thread: Pick<SessionSummary, "host" | "cwd" | "worktree">,
  sessions: readonly SessionSummary[] = [],
): ProjectDrop {
  const host = hostOf(thread);
  const named = group.items.map(folderOf).find(Boolean);
  if (!named) return { kind: "none" };
  const name = projectName(named);
  const foldersOn = (at: string): string[] => {
    const rows = group.items
      .filter((s) => hostOf(s) === at)
      .map(folderOf)
      .filter(Boolean);
    if (rows.length) return rows;
    return projectsOn(sessions, at)
      .filter((project) => project.name === name)
      .map((project) => project.path);
  };
  const here = foldersOn(host)[0];
  if (here) return here === folderOf(thread) ? { kind: "none" } : { kind: "move", path: here };
  const seen = new Set(group.items.map(hostOf));
  const candidates = [...seen, LOCAL_HOST, ...sessions.map(hostOf)].filter((at) => at !== host);
  for (const at of new Set(candidates)) {
    const path = foldersOn(at)[0];
    if (path) return { kind: "moveMachine", host: at, path };
  }
  return { kind: "none" };
}

/**
 * The folders A–Z by name, whatever the rows' sort: a folder never jumps when one of its threads
 * starts or finishes. Names with equal sort order keep a fixed order by key.
 */
export function byProjectName(groups: ProjectGroup[]): ProjectGroup[] {
  return groups.sort(
    (a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

/** Count threads in the active filter once, even when they have several inbox items. */
export function filteredNeedsCount(items: readonly { threadId: string }[], ids: ReadonlySet<string>): number {
  return new Set(items.filter((item) => ids.has(item.threadId)).map((item) => item.threadId)).size;
}
