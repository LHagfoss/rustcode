/**
 * The thread inventory `list_sessions`, `list_projects` and `list_worktrees` answer from
 * (issue 4856): one entry per thread, the filters a call may narrow by, the counts behind
 * every number, and a cursor page instead of a silent cut at fifty. The engine's
 * `threads/inventory.rs` states the same rules for a thread whose app is closed.
 */

import type { JsonObject } from "../acp/jsonrpc";

/** Entries one page returns when the call names no `limit`, and the most it may ask for. */
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

export type Lifecycle = "active" | "review" | "settled";
export type Execution = "idle" | "running" | "needs_input" | "stalled";

export const LIFECYCLES: Lifecycle[] = ["active", "review", "settled"];
export const EXECUTIONS: Execution[] = ["idle", "running", "needs_input", "stalled"];

export type ThreadView = "all" | "open" | "working" | "done" | "snoozed";
export type ThreadSort = "recent" | "oldest" | "title" | "attention";
export const THREAD_VIEWS: ThreadView[] = ["all", "open", "working", "done", "snoozed"];
export const THREAD_SORTS: ThreadSort[] = ["recent", "oldest", "title", "attention"];

export interface Paged {
  start: number;
  end: number;
  next?: string;
  hasMore: boolean;
}

/** The window `after` and `limit` select, refusing a cursor from another list. */
export function pageBy<T>(
  ordered: T[],
  key: (row: T) => string,
  after: string | undefined,
  limit: number,
): Paged | { error: string } {
  const cursor = after?.trim();
  let start = 0;
  if (cursor) {
    const at = ordered.findIndex((row) => key(row) === cursor);
    if (at < 0) {
      return { error: `after \`${cursor}\` is not in this list; call again without \`after\` to start over` };
    }
    start = at + 1;
  }
  const end = Math.min(start + limit, ordered.length);
  const hasMore = end < ordered.length;
  const last = ordered[end - 1];
  const next = hasMore && last !== undefined ? key(last) : undefined;
  return { start, end, next, hasMore };
}

export const isPageError = (paged: Paged | { error: string }): paged is { error: string } => "error" in paged;

/** `limit` as the call named it: defaulted, and refused rather than cut. */
export function limitOf(asked: unknown): number | { error: string } {
  if (asked === undefined || asked === null) return DEFAULT_PAGE;
  const value = typeof asked === "number" ? asked : Number.NaN;
  if (Number.isInteger(value) && value >= 1 && value <= MAX_PAGE) return value;
  return { error: `limit must be 1 to ${MAX_PAGE}` };
}

export interface ProjectEntry {
  path: string;
  threads: number;
  working: boolean;
  updatedAt: string;
}

export interface Projects {
  rows: ProjectEntry[];
  threads: number;
  unassignedThreads: number;
  worktreeThreads: number;
  childThreads: number;
}

export interface ProjectInput {
  project: string;
  worktree: boolean;
  child: boolean;
  running: boolean;
  /** RFC 3339, empty when nothing recorded one. */
  updatedAt: string;
}

export function projectsOf(entries: ProjectInput[]): Projects {
  const byPath = new Map<string, ProjectEntry>();
  const projects: Projects = {
    rows: [],
    threads: entries.length,
    unassignedThreads: 0,
    worktreeThreads: 0,
    childThreads: 0,
  };
  for (const entry of entries) {
    if (entry.worktree) projects.worktreeThreads += 1;
    if (entry.child) projects.childThreads += 1;
    if (!entry.project) {
      projects.unassignedThreads += 1;
      continue;
    }
    const row = byPath.get(entry.project) ?? {
      path: entry.project,
      threads: 0,
      working: false,
      updatedAt: "",
    };
    row.threads += 1;
    row.working ||= entry.running;
    if (entry.updatedAt > row.updatedAt) row.updatedAt = entry.updatedAt;
    byPath.set(entry.project, row);
  }
  projects.rows = [...byPath.values()];
  sortProjects(projects);
  return projects;
}

/** Most recently updated first; a path breaks the tie, so two pages never overlap. */
export function sortProjects(projects: Projects) {
  projects.rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.path.localeCompare(b.path));
  return projects;
}

export const projectCounts = (projects: Projects, returned: number): JsonObject => ({
  projects: projects.rows.length,
  returned_projects: returned,
  threads: projects.threads,
  unassigned_threads: projects.unassignedThreads,
  worktree_threads: projects.worktreeThreads,
  child_threads: projects.childThreads,
});
