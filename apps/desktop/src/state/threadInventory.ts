/**
 * The thread inventory `list_sessions`, `list_projects` and `list_worktrees` answer from
 * (issue 4856): one entry per thread, the filters a call may narrow by, the counts behind
 * every number, and a cursor page instead of a silent cut at fifty. The engine's
 * `threads/inventory.rs` states the same rules for a thread whose app is closed.
 */

import type { JsonObject } from "../acp/jsonrpc";
import type { ThreadStatus } from "../acp/v2";
import type { RuleThread } from "./orchestration";

/** Entries one page returns when the call names no `limit`, and the most it may ask for. */
export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

export type Lifecycle = "active" | "review" | "settled";
export type Execution = "idle" | "running" | "needs_input" | "stalled";

export const LIFECYCLES: Lifecycle[] = ["active", "review", "settled"];
export const EXECUTIONS: Execution[] = ["idle", "running", "needs_input", "stalled"];

/** What the user decided about a thread, apart from what its turn does now. */
export function lifecycleOf(status: ThreadStatus | undefined): Lifecycle {
  if (status === "done") return "settled";
  if (status === "review") return "review";
  return "active";
}

/** What the thread's turn does now. A settled thread can still be running. */
export function executionOf(t: Pick<RuleThread, "running" | "status">): Execution {
  if (t.status === "needs_input") return "needs_input";
  if (t.running || t.status === "running") return "running";
  if (t.status === "stalled") return "stalled";
  return "idle";
}

const ISO = (at: number | undefined) => (at ? new Date(at).toISOString() : "");

export interface InventoryEntry {
  thread: RuleThread;
  id: string;
  title: string;
  /** The thread's project, empty when it has none (`unassigned`). */
  project: string;
  lifecycle: Lifecycle;
  execution: Execution;
  snoozed: boolean;
  /** RFC 3339 wake time when snoozed. */
  snoozedUntil?: string;
  child: boolean;
  worktree: boolean;
  harness: string;
  /** RFC 3339, empty when nothing recorded one. */
  updatedAt: string;
}

export function entryOf(t: RuleThread, project: string, now = Date.now()): InventoryEntry {
  const snoozed = t.snoozedUntil !== undefined && t.snoozedUntil > now;
  return {
    thread: t,
    id: t.id,
    title: t.title,
    project,
    lifecycle: lifecycleOf(t.status),
    execution: executionOf(t),
    snoozed,
    ...(snoozed ? { snoozedUntil: ISO(t.snoozedUntil) } : {}),
    child: !!t.parent,
    worktree: !!t.worktree,
    harness: t.harness ?? "rustcode",
    updatedAt: ISO(t.updatedAt),
  };
}

export interface InventoryFilter {
  words: string[];
  lifecycle?: Lifecycle;
  execution?: Execution;
  children: boolean;
  worktrees: boolean;
  unassigned: boolean;
  snoozed: boolean;
}

export function matches(filter: InventoryFilter, entry: InventoryEntry): boolean {
  const title = entry.title.toLowerCase();
  if (!filter.words.every((word) => title.includes(word))) return false;
  if (filter.lifecycle && filter.lifecycle !== entry.lifecycle) return false;
  if (filter.execution && filter.execution !== entry.execution) return false;
  if (!filter.children && entry.child) return false;
  if (!filter.worktrees && entry.worktree) return false;
  if (!filter.unassigned && !entry.project) return false;
  if (!filter.snoozed && entry.snoozed) return false;
  return true;
}

export interface Counts {
  total: number;
  matching: number;
  active: number;
  review: number;
  settled: number;
  running: number;
  needs_input: number;
  snoozed: number;
  children: number;
  worktrees: number;
  unassigned: number;
}

export function countsOf(scope: InventoryEntry[], filter: InventoryFilter): Counts {
  const counts: Counts = {
    total: scope.length,
    matching: 0,
    active: 0,
    review: 0,
    settled: 0,
    running: 0,
    needs_input: 0,
    snoozed: 0,
    children: 0,
    worktrees: 0,
    unassigned: 0,
  };
  for (const entry of scope.filter((one) => matches(filter, one))) {
    counts.matching += 1;
    counts[entry.lifecycle] += 1;
    if (entry.execution === "running") counts.running += 1;
    if (entry.execution === "needs_input") counts.needs_input += 1;
    if (entry.snoozed) counts.snoozed += 1;
    if (entry.child) counts.children += 1;
    if (entry.worktree) counts.worktrees += 1;
    if (!entry.project) counts.unassigned += 1;
  }
  return counts;
}

/** The counts as a JSON object, so an answer carries them beside its rows. */
export const countsJson = (counts: Counts): JsonObject => ({ ...counts });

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

/** Newest first, ties broken by id so two pages never overlap. */
export const newestFirst = (entries: InventoryEntry[]) =>
  entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));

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
