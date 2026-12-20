// The project's pull requests as the sidebar's rows read them: a thread whose
// branch has one shows the pull's state beside its project (ui/Sidebar.tsx).
//
// The answers themselves live in `state/pullQueries.ts`, shared with the panel,
// the detail and the review view, so one read answers whoever asks next. This is
// the wide "all" read the rows need, trusted for minutes where a panel trusts a
// read for seconds: `gh` is a process per read, and a row is not worth another.

import type { PullError, PullRequest } from "../acp/rustcode";
import {
  pullList,
  pullListError,
  pullListFailedAt,
  pullQueriesVersion,
  readPullList,
  subscribePullQueries,
} from "./pullQueries";
import { useApp } from "./store";

/** How long a project's read is trusted: a pull request changes on the host, not under our hands. */
export const PULLS_TTL = 5 * 60_000;

/** The most pull requests one read keeps: enough to hold the branches of a project's threads. */
const LIMIT = 50;

/** How many projects the sidebar reads for: a list is one or two projects in practice. */
export const MAX_PROJECTS = 4;

/** A number that changes whenever a read or linked pull changes, for `useSyncExternalStore`. */
let linkVersion = 0;
const linkListeners = new Set<() => void>();
const linkedPullByThread = new Map<string, number>();

export function recordLinkedPull(threadId: string, number: number): void {
  if (!threadId || !Number.isFinite(number) || number <= 0) return;
  if (linkedPullByThread.get(threadId) === number) return;
  linkedPullByThread.set(threadId, number);
  linkVersion += 1;
  for (const listener of linkListeners) listener();
}

export function linkedPullNumber(threadId: string): number | undefined {
  return linkedPullByThread.get(threadId);
}

export function pullsVersion(): number {
  return pullQueriesVersion() * 10000 + linkVersion;
}

export function subscribePulls(listener: () => void): () => void {
  const unsubQueries = subscribePullQueries(listener);
  linkListeners.add(listener);
  return () => {
    unsubQueries();
    linkListeners.delete(listener);
  };
}

/** A project's pull requests, when they were read recently enough to show (or saved on the device). */
export function cachedPulls(cwd: string): PullRequest[] | undefined {
  const answer = pullList(cwd, "all", LIMIT);
  if (!answer) return undefined;
  return answer.saved || Date.now() - answer.readAt < PULLS_TTL ? answer.pulls : undefined;
}

/**
 * Reads a project's pull requests once, unless they were read in the last
 * `PULLS_TTL`, or the last try failed in that time: a project that cannot answer
 * keeps its failure for the same while, so a row says nothing about a branch and
 * a re-render does not spawn another `gh`. A read in flight is not repeated
 * either: the rows and the panel that asks at the same moment wait on one process.
 */
export function loadPulls(cwd: string): void {
  if (!cwd || !useApp.getState().agent?.pullRequests) return;
  const failedAt = pullListFailedAt(cwd, "all", LIMIT);
  if (failedAt !== undefined && Date.now() - failedAt < PULLS_TTL) return;
  void readPullList(cwd, "all", { limit: LIMIT, maxAge: PULLS_TTL });
}

/** Why the project's last read failed, while that failure is still the answer (`PULLS_TTL`). */
export function pullsError(cwd: string): PullError | undefined {
  const failedAt = pullListFailedAt(cwd, "all", LIMIT);
  if (failedAt === undefined || Date.now() - failedAt >= PULLS_TTL) return undefined;
  return pullListError(cwd, "all", LIMIT);
}

/** Reads a project's pull requests again now, past a remembered failure. */
export function retryPulls(cwd: string): void {
  if (!cwd || !useApp.getState().agent?.pullRequests) return;
  void readPullList(cwd, "all", { limit: LIMIT, maxAge: PULLS_TTL, force: true });
}

/** The projects a list of branches would read for, most useful first and capped. */
export function projectFolders(folders: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const cwd of folders) if (cwd) seen.add(cwd);
  return [...seen].slice(0, MAX_PROJECTS);
}

/**
 * The pull request a thread's branch has. A pull that was merged or closed
 * still names its branch, so the row keeps telling you what became of it.
 */
export function pullForBranch(
  pulls: PullRequest[] | undefined,
  branch: string | undefined,
): PullRequest | undefined {
  if (!pulls || !branch) return undefined;
  return pulls.find((pull) => pull.headRef === branch);
}

export function pullForNumber(
  pulls: PullRequest[] | undefined,
  number: number | undefined,
): PullRequest | undefined {
  if (!pulls || number === undefined) return undefined;
  return pulls.find((pull) => pull.number === number);
}

/** What a pull's mark says: a draft is its own state, and the rest is the pull's own. */
export function pullState(pull: PullRequest): "open" | "draft" | "merged" | "closed" {
  if (pull.state === "merged" || pull.state === "closed") return pull.state;
  return pull.draft ? "draft" : "open";
}
