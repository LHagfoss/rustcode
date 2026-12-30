// The needs-you inbox, across every thread: the approvals and questions that wait,
// the turns that failed while you looked elsewhere, and the delegates that ask for
// you — upstream dependencies first. Pure, so the sidebar's badge, the inbox view,
// the palette and their tests read the same list (ui/Inbox.tsx).
//
// Answered rows do not vanish from the view: the row a click or a key answered is
// remembered (`foldDecided`) and shown in a faded "Decided" section until the app
// is left. Nothing of that is written to disk, so a reload starts the inbox clean;
// a row put away by hand is the one thing that outlives the window
// (state/inboxDismissed.ts).

import type { PermissionRequest, SessionSummary } from "../acp/types";
import { approvalSubject, assessApproval, commandOf } from "../lib/approval";
import { type InboxDismissals, isDismissed } from "./inboxDismissed";
import { ancestorsOf, type Link } from "./orchestration";

export function inboxRequestKey(threadId: string, rpcId: PermissionRequest["rpcId"]): string {
  return `${threadId}:request:${rpcId}`;
}

/** What a row is. `delegate` is a link that asks for the user without a request in the app yet. */
export type InboxKind = "approval" | "question" | "failed" | "delegate";

export interface InboxItem {
  /** Stable within a view: the request's rpc id, the failure's thread, or the link's id. */
  key: string;
  kind: InboxKind;
  dependents?: number;
  threadId: string;
  /** The thread's title, or a stand-in when the app never read one. */
  title: string;
  /** The thread's folder, for its project mark and name. */
  project: string;
  /** What it wants, in one line: a command, a question, a failure, a delegate. */
  detail: string;
  /** When it arrived, newest first among ties. */
  at: number;
  /** The pending request, for the row's actions. */
  request?: PermissionRequest;
  /** How many approvals the thread waits on, and which one this is. */
  pending: number;
  number: number;
}

/** What {@link deriveInbox} reads of the app. */
export interface InboxRead {
  /** The thread list, for titles and folders of threads the app has not opened. */
  sessions: readonly SessionSummary[];
  /** Each loaded thread's pending requests, its title, and how its last turn ended. */
  threads: Readonly<
    Record<
      string,
      {
        title?: string;
        cwd?: string;
        permissions: readonly PermissionRequest[];
        items?: readonly { kind: string; outcome?: string; at?: number }[];
      }
    >
  >;
  /** Threads whose last turn failed while you looked elsewhere (state/store.ts `failed`). */
  failed: Readonly<Record<string, number>>;
  /** Hidden threads; their failure can return to the inbox if the user unarchives them. */
  archived?: Readonly<Record<string, number>>;
  /** The link book, for delegates that ask for the user. */
  links: readonly Link[];
  /**
   * Threads asleep until a time (state/store.ts `snoozed`): the user put them away, so a request,
   * a failure or a delegate of theirs is not a row until the snooze ends.
   */
  snoozed?: Readonly<Record<string, number>>;
  /** Rows put away by hand, which stay away until their thread asks again. */
  dismissed?: InboxDismissals;
  /**
   * The thread on screen. Its replayed failure is no row: the user is looking at it, and its
   * banner already says it (a failure that lands while the window is elsewhere still comes in
   * through `failed`).
   */
  viewing?: string | null;
}

/** The title a thread is known by, when the app has one. */
function knownTitle(read: InboxRead, id: string): string | undefined {
  return read.threads[id]?.title ?? read.sessions.find((s) => s.id === id)?.title;
}

/** The title a thread is known by, or a stand-in. */
function titleOf(read: InboxRead, id: string): string {
  return knownTitle(read, id) || "Untitled thread";
}

/** The folder a thread runs in, for the row's project mark. */
function projectOf(read: InboxRead, id: string): string {
  const thread = read.threads[id];
  if (thread?.cwd) return thread.cwd;
  const session = read.sessions.find((s) => s.id === id);
  return session?.worktree?.repo || session?.cwd || thread?.title || "";
}

/** What a request asks for, in one line. */
export function requestDetail(request: PermissionRequest): string {
  if (request.question) return request.question.text;
  const command = commandOf(request);
  if (command) return `Wants to run ${command.split("\n")[0]!.trim()}`;
  return `Wants to ${approvalSubject(request)}`;
}

/** One request as a row, with its place in the thread's approvals. */
function requestItem(
  read: InboxRead,
  threadId: string,
  request: PermissionRequest,
  pending: number,
  number: number,
  fallback: number,
): InboxItem {
  return {
    key: inboxRequestKey(threadId, request.rpcId),
    kind: request.question ? "question" : "approval",
    threadId,
    title: titleOf(read, threadId),
    project: projectOf(read, threadId),
    detail: requestDetail(request),
    at: request.at ?? fallback,
    request,
    pending: Math.max(1, pending),
    number,
  };
}

/**
 * Every row the inbox shows, blockers first. A pending request names its thread;
 * a failed turn names the failure; a delegate that asks is a row of its own only
 * when the app does not already hold the request it asks with, so one question is
 * never listed twice.
 */
export function deriveInbox(read: InboxRead, now = Date.now()): InboxItem[] {
  const items: InboxItem[] = [];
  const asked = new Set<string>();

  for (const [threadId, thread] of Object.entries(read.threads)) {
    if (!thread.permissions.length) continue;
    asked.add(threadId);
    const approvals = thread.permissions.filter((request) => !request.question).length;
    let number = 0;
    for (const request of thread.permissions) {
      if (!request.question) number++;
      items.push(requestItem(read, threadId, request, approvals, request.question ? 1 : number, now));
    }
  }

  // A settled thread's failed turn waits on nobody: the thread was put away (by the user, by
  // `cleanup_worktree`, by the orchestrator that replaced it), so it is not a card to retry.
  const settled = new Set([
    ...read.sessions.filter((s) => s.status === "done").map((s) => s.id),
    ...Object.keys(read.archived ?? {}),
  ]);
  const failedThreads = new Set<string>(settled);
  for (const [threadId, at] of Object.entries(read.failed)) {
    if (settled.has(threadId)) continue;
    failedThreads.add(threadId);
    items.push({
      key: `${threadId}:failed`,
      kind: "failed",
      threadId,
      title: titleOf(read, threadId),
      project: projectOf(read, threadId),
      detail: "Its turn failed",
      at,
      pending: 1,
      number: 1,
    });
  }
  // A replayed thread whose last turn failed is a failure too, even when this app
  // sent no prompt: the mock seeds one, and a thread opened after a restart has one.
  for (const [threadId, thread] of Object.entries(read.threads)) {
    if (failedThreads.has(threadId) || threadId === read.viewing) continue;
    const tail = thread.items?.[thread.items.length - 1];
    if (tail?.kind !== "turnEnd" || tail.outcome !== "failed") continue;
    items.push({
      key: `${threadId}:failed`,
      kind: "failed",
      threadId,
      title: titleOf(read, threadId),
      project: projectOf(read, threadId),
      detail: "Its turn failed",
      at: tail.at ?? now,
      pending: 1,
      number: 1,
    });
  }

  for (const link of read.links) {
    if (link.state !== "needs_user" || asked.has(link.target)) continue;
    items.push({
      key: `${link.id}:delegate`,
      kind: "delegate",
      threadId: link.target,
      title: knownTitle(read, link.target) || link.targetTitle || "Untitled thread",
      project: projectOf(read, link.target),
      detail: "A delegated thread needs you",
      at: link.createdAt,
      pending: 1,
      number: 1,
    });
  }

  // A row the user put away is not one to answer: it leaves the list, and with it the
  // sidebar's count, until the thread asks again (state/inboxDismissed.ts). A row of a thread the
  // user snoozed is not one either: it waits until the snooze ends, then takes its place again.
  const dismissed = read.dismissed ?? {};
  const asleep = read.snoozed ?? {};
  const visible = items.filter((item) => !(item.threadId in asleep) && !isDismissed(dismissed, item));
  const counts = new Map<string, number>();
  for (const item of visible) {
    if (item.kind === "failed") continue;
    let count = counts.get(item.threadId);
    if (count === undefined) {
      const parents = ancestorsOf(read, item.threadId);
      parents.delete(item.threadId);
      count = parents.size;
      counts.set(item.threadId, count);
    }
    if (count) item.dependents = count;
  }
  return visible.sort((a, b) => (b.dependents ?? 0) - (a.dependents ?? 0) || b.at - a.at);
}

/** All pending rows from one thread, under the header that names it once. */
export interface InboxGroup {
  threadId: string;
  title: string;
  project: string;
  items: InboxItem[];
}

/**
 * The list as it is drawn: all rows from the same thread share one header
 * ("Add the login form · 2 requests"), ordered by each thread's first item so
 * interleaved arrivals never split one thread under repeated headers.
 */
export function groupInbox(items: readonly InboxItem[]): InboxGroup[] {
  const byThread = new Map<string, InboxGroup>();
  const groups: InboxGroup[] = [];
  for (const item of items) {
    const existing = byThread.get(item.threadId);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    const group: InboxGroup = {
      threadId: item.threadId,
      title: item.title,
      project: item.project,
      items: [item],
    };
    byThread.set(item.threadId, group);
    groups.push(group);
  }
  return groups;
}

/** A row that left the list because it was answered, retried, opened or put away. */
export interface DecidedItem extends InboxItem {
  /** When it left the list. */
  decidedAt: number;
  /** What the user did: `Approved`, `Declined`, `Answered`, `Retried`, `Opened`, `Dismissed`. */
  label: string;
}

/** How many decided rows the view keeps before the oldest fall away. */
export const DECIDED_MAX = 12;

/**
 * The decided section after a change: rows the inbox had and no longer has are
 * folded in, newest first, capped at {@link DECIDED_MAX}. A row that is back in the
 * list — an undone dismissal — is not decided, so it leaves the section. A first
 * render (nothing seen yet) decides nothing, so opening the view does not fold a
 * history it never showed.
 */
export function foldDecided(
  previous: readonly InboxItem[],
  next: readonly InboxItem[],
  decided: readonly DecidedItem[],
  opts: { now?: number; labels?: Readonly<Record<string, string>> } = {},
): DecidedItem[] {
  const live = new Set(next.map((item) => item.key));
  const kept = decided.filter((item) => !live.has(item.key));
  if (!previous.length) return kept;
  const now = opts.now ?? Date.now();
  const gone = previous.filter((item) => !live.has(item.key));
  if (!gone.length) return kept;
  const folded = gone.map((item) => ({
    ...item,
    decidedAt: now,
    label: opts.labels?.[item.key] ?? "Handled",
  }));
  return [...folded, ...kept].slice(0, DECIDED_MAX);
}

/**
 * The approvals waiting across every thread that only read: plainly read-only tools and commands
 * (`assessApproval` says `safe`). Questions are not approvals, and anything unknown is not safe,
 * so "Allow read-only" never answers a call that could change something.
 */
export function readOnlyApprovals(items: readonly InboxItem[]): InboxItem[] {
  return items.filter(
    (item) =>
      item.kind === "approval" &&
      !!item.request &&
      !item.request.question &&
      assessApproval(item.request, item.project).level === "safe",
  );
}
