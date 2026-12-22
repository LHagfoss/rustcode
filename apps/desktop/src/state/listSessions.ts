import type { JsonObject } from "../acp/jsonrpc";
import type { ThreadStatus } from "../acp/v2";
import { cleanProjectPath, projectOf, type RuleThread, reachesThread, sameProject } from "./orchestration";
import { failure, failureJson } from "./orchestrationCalls";
import {
  type Execution,
  isPageError,
  type Lifecycle,
  limitOf,
  pageBy,
  type ThreadSort,
  type ThreadView,
} from "./threadInventory";

/** What the user decided about a thread, apart from what its turn does now. */
function lifecycleOf(status: ThreadStatus | undefined): Lifecycle {
  if (status === "done") return "settled";
  if (status === "review") return "review";
  return "active";
}

/** What the thread's turn does now. A settled thread can still be running. */
function executionOf(t: Pick<RuleThread, "running" | "status">): Execution {
  if (t.status === "needs_input") return "needs_input";
  if (t.running || t.status === "running") return "running";
  if (t.status === "stalled") return "stalled";
  return "idle";
}

const ISO = (at: number | undefined) => (at ? new Date(at).toISOString() : "");

interface InventoryEntry {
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

function entryOf(t: RuleThread, project: string, now = Date.now()): InventoryEntry {
  const snoozed = t.snoozedUntil !== undefined && t.snoozedUntil > now;
  return {
    thread: t,
    id: t.id,
    title: t.title,
    project,
    lifecycle: lifecycleOf(t.storedStatus ?? t.status),
    execution: executionOf(t),
    snoozed,
    ...(snoozed ? { snoozedUntil: ISO(t.snoozedUntil) } : {}),
    child: !!t.parent,
    worktree: !!t.worktree,
    harness: t.harness ?? "rustcode",
    updatedAt: ISO(t.updatedAt),
  };
}

interface InventoryFilter {
  view?: ThreadView;
  harness?: string;
  words: string[];
  lifecycle?: Lifecycle;
  execution?: Execution;
  children: boolean;
  worktrees: boolean;
  unassigned: boolean;
  snoozed: boolean;
}

function matches(filter: InventoryFilter, entry: InventoryEntry): boolean {
  if (filter.view === "open" && entry.lifecycle === "settled") return false;
  if (filter.view === "done" && entry.lifecycle !== "settled") return false;
  if (filter.view === "working" && !working(entry)) return false;
  if (filter.view === "snoozed" && !entry.snoozed) return false;
  if (filter.harness && filter.harness !== entry.harness) return false;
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

interface Counts {
  total: number;
  matching: number;
  active: number;
  review: number;
  settled: number;
  idle: number;
  stalled: number;
  running: number;
  needs_input: number;
  snoozed: number;
  children: number;
  worktrees: number;
  unassigned: number;
}

function countsOf(scope: InventoryEntry[], filter: InventoryFilter): Counts {
  const counts: Counts = {
    total: scope.length,
    matching: 0,
    active: 0,
    review: 0,
    settled: 0,
    idle: 0,
    stalled: 0,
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
    counts[entry.execution] += 1;
    if (entry.snoozed) counts.snoozed += 1;
    if (entry.child) counts.children += 1;
    if (entry.worktree) counts.worktrees += 1;
    if (!entry.project) counts.unassigned += 1;
  }
  return counts;
}

/** The counts as a JSON object, so an answer carries them beside its rows. */
const countsJson = (counts: Counts): JsonObject => ({
  ...counts,
  open: counts.active + counts.review,
  done: counts.settled,
  working: counts.running + counts.needs_input,
});

const working = (entry: InventoryEntry) => entry.execution === "running" || entry.execution === "needs_input";

function attention(entry: InventoryEntry): number {
  if (entry.execution === "needs_input") return 0;
  if (entry.execution === "stalled") return 1;
  if (entry.lifecycle === "review") return 2;
  if (entry.execution === "running") return 3;
  return entry.lifecycle === "active" ? 4 : 5;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function sortEntries(entries: InventoryEntry[], sort: ThreadSort) {
  entries.sort((a, b) => {
    const tie = compare(a.id, b.id);
    if (sort === "title") return compare(a.title.toLowerCase(), b.title.toLowerCase()) || tie;
    if (sort === "oldest")
      return Number(!a.updatedAt) - Number(!b.updatedAt) || compare(a.updatedAt, b.updatedAt) || tie;
    const rank = sort === "attention" ? attention(a) - attention(b) : 0;
    return rank || compare(b.updatedAt, a.updatedAt) || tie;
  });
}

/**
 * `list_sessions`: the other threads, newest first, metadata only. The caller's
 * project unless `allProjects`, where every entry names its project. One page at
 * a time with the counts behind it, so nothing is cut at fifty without saying so
 * (issue 4856); lifecycle and execution are separate fields, never one status.
 */
export function listSessions(
  threads: RuleThread[],
  caller: RuleThread,
  query: string,
  allProjects = false,
  page: SessionPage = {},
): JsonObject {
  const limit = limitOf(page.limit);
  if (typeof limit !== "number") return failureJson(failure("invalid", limit.error));
  const requestedProject = page.project?.trim() ? cleanProjectPath(page.project.trim()) : undefined;
  const filter: InventoryFilter = {
    words: query.toLowerCase().split(/\s+/).filter(Boolean),
    view: page.view,
    harness: page.harness,
    lifecycle: page.lifecycle,
    execution: page.execution,
    children: page.includeChildren !== false,
    worktrees: page.includeWorktrees !== false,
    unassigned: page.includeUnassigned !== false,
    snoozed: page.includeSnoozed !== false,
  };
  const scope = threads
    .filter(
      (t) =>
        t.id !== caller.id &&
        (requestedProject
          ? sameProject(projectOf(t), requestedProject)
          : allProjects || reachesThread(caller, t)),
    )
    .map((t) => entryOf(t, projectOf(t)));
  const sort = page.sort ?? "recent";
  const counts = countsOf(scope, filter);
  const matching = page.summaryOnly ? [] : scope.filter((entry) => matches(filter, entry));
  sortEntries(matching, sort);
  const paged = pageBy(matching, (entry) => entry.id, page.after, limit);
  if (isPageError(paged)) return failureJson(failure("invalid", paged.error));
  const includeProject = allProjects || !!requestedProject;
  const sessions = matching.slice(paged.start, paged.end).map((entry) => {
    const row: JsonObject = {
      session_id: entry.id,
      title: entry.title,
      working: working(entry),
      lifecycle: entry.lifecycle,
      execution: entry.execution,
      status: mergedStatus(entry),
      harness: entry.harness,
    };
    if (includeProject) row.project = entry.project;
    if (entry.snoozed) {
      row.snoozed = true;
      if (entry.snoozedUntil) row.snoozed_until = entry.snoozedUntil;
    }
    if (entry.updatedAt) row.updated_at = entry.updatedAt;
    if (entry.thread.worktree) {
      const { path, branch, repo } = entry.thread.worktree;
      row.worktree = { path, branch, repo };
    }
    return row;
  });
  const scopeInfo: JsonObject = {
    view: page.view ?? "all",
    sort,
    summary_only: page.summaryOnly ?? false,
    ...(page.harness ? { harness: page.harness } : {}),
    projects: requestedProject ?? (allProjects ? "all" : "current"),
    include_children: filter.children,
    include_worktrees: filter.worktrees,
    include_unassigned: filter.unassigned,
    include_snoozed: filter.snoozed,
    ...(filter.lifecycle ? { lifecycle: filter.lifecycle } : {}),
    ...(filter.execution ? { execution: filter.execution } : {}),
  };
  return {
    scope: scopeInfo,
    sessions,
    total: counts.matching,
    returned: sessions.length,
    has_more: paged.hasMore,
    ...(paged.next ? { next: paged.next } : {}),
    counts: countsJson(counts),
  };
}

/** `status` as the tools stated it before lifecycle and execution were told apart. */
const mergedStatus = (entry: InventoryEntry) =>
  entry.lifecycle === "settled" ? "done" : entry.lifecycle === "review" ? "review" : entry.execution;

/** What a `list_sessions` call narrows and pages by. */
export interface SessionPage {
  view?: ThreadView;
  sort?: ThreadSort;
  harness?: string;
  summaryOnly?: boolean;
  project?: string;
  limit?: number;
  after?: string;
  lifecycle?: Lifecycle;
  execution?: Execution;
  includeChildren?: boolean;
  includeWorktrees?: boolean;
  includeUnassigned?: boolean;
  includeSnoozed?: boolean;
}
