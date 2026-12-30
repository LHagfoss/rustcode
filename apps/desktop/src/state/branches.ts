// Forks and side chats: threads the user opened from another thread, as opposed to the
// delegates an agent started (ui/DelegateTree.tsx). The engine records the relationship in the
// child's own metadata (`_meta.rustcode.parent`), so what is derived here survives a reload
// and needs no row stored in the parent's transcript. Pure, so the sidebar, the header, the
// details card and the transcript's lifecycle rows share one answer.

import { relationshipOf, type SessionSummary, type ThreadParent } from "../acp/types";
import type { ChildInfo } from "./children";

/** The relationships the user opens a thread with from another one. */
export type BranchKind = "fork" | "side_chat";

/** A thread opened from another. */
export interface Branch {
  id: string;
  title: string;
  kind: BranchKind;
}

/** The thread a fork or side chat came from; absent for any other thread. */
export interface Origin {
  /** The parent's id, when the record has one. */
  id?: string;
  /** The parent as it is now when it is listed, else as it was named when this was opened. */
  title: string;
  kind: BranchKind;
  /** The parent is still a thread the app lists, so it can be opened. */
  listed: boolean;
}

/** Whether a recorded parent makes its thread a fork or a side chat; a delegate is neither. */
export const branchKindOf = (parent: ThreadParent): BranchKind | undefined => {
  const relationship = relationshipOf(parent);
  return relationship === "fork" || relationship === "side_chat" ? relationship : undefined;
};

const branchKind = (session: SessionSummary): BranchKind | undefined =>
  session.parent ? branchKindOf(session.parent) : undefined;

/** Whether `session` is a fork or a side chat (and so not a delegate). */
export const isBranch = (session: SessionSummary): boolean => branchKind(session) !== undefined;

const NO_BRANCHES: Branch[] = [];
const branchesIndex = new WeakMap<readonly SessionSummary[], Map<string, Branch[]>>();

function branchesMap(sessions: readonly SessionSummary[]): Map<string, Branch[]> {
  let index = branchesIndex.get(sessions);
  if (!index) {
    index = new Map();
    for (const session of sessions) {
      const kind = branchKind(session);
      const parentId = session.parent?.id;
      if (!kind || !parentId || session.id === parentId) continue;
      let list = index.get(parentId);
      if (!list) {
        list = [];
        index.set(parentId, list);
      }
      list.push({ id: session.id, title: session.title?.trim() || "New thread", kind });
    }
    for (const list of index.values()) list.sort((a, b) => a.id.localeCompare(b.id));
    branchesIndex.set(sessions, index);
  }
  return index;
}

/** The forks and side chats opened from `parentId`, in a stable order (by id, as the sidebar's stacks). */
export function branchesOf(sessions: readonly SessionSummary[], parentId: string): Branch[] {
  return branchesMap(sessions).get(parentId) ?? NO_BRANCHES;
}

/** Where a fork or side chat came from, else nothing. */
export function originOf(sessions: readonly SessionSummary[], id: string): Origin | undefined {
  const session = sessions.find((x) => x.id === id);
  const kind = session && branchKind(session);
  if (!session?.parent || !kind) return undefined;
  const listed = sessions.find((x) => x.id === session.parent?.id);
  return {
    id: session.parent.id,
    title: listed?.title?.trim() || session.parent.title?.trim() || "another thread",
    kind,
    listed: !!listed,
  };
}

/** The lifecycle row a parent's transcript draws for one of its branches. */
export function branchLine(branch: Pick<Branch, "kind" | "title">): { label: string; title: string } {
  return { label: branch.kind === "fork" ? "Forked to" : "Side chat", title: branch.title };
}

/** The header's line on a fork or side chat, naming where it came from. */
export function originLine(origin: Pick<Origin, "kind" | "title">): { label: string; title: string } {
  return { label: origin.kind === "fork" ? "Forked from" : "Side chat on", title: origin.title };
}

/** One fork, side chat or delegate drawn under a row, and how far in. */
export interface BranchRow {
  session: SessionSummary;
  /** 1 for a child of the row itself; a child of a child is one deeper. */
  depth: number;
}

/** The deepest a nested row is indented; anything below shares the last level. */
const MAX_BRANCH_DEPTH = 4;

/**
 * The threads to draw under the row of `rootId`: every fork, side chat and delegate below it,
 * however deep, so a thread that handed out work shows it without being opened. `childrenOf` is
 * the nested children of a thread; `skip` holds the rows drawn another way (a detached delegate
 * has a row of its own), and what hangs below one is drawn at its level. Past `max` the newest
 * stay (ids sort by age) and `more` counts the rest. A loop in the records is cut by the seen set.
 */
export function branchRows(
  rootId: string,
  childrenOf: (id: string) => readonly SessionSummary[],
  skip: ReadonlySet<string>,
  max: number,
): { rows: BranchRow[]; more: number } {
  const all: BranchRow[] = [];
  const seen = new Set<string>([rootId]);
  const walk = (id: string, depth: number) => {
    for (const child of childrenOf(id)) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      if (!skip.has(child.id)) {
        all.push({ session: child, depth });
        walk(child.id, Math.min(depth + 1, MAX_BRANCH_DEPTH));
      } else {
        walk(child.id, depth);
      }
    }
  };
  walk(rootId, 1);
  if (all.length <= max) return { rows: all, more: 0 };
  const newest = new Set(
    all
      .map((row) => row.session.id)
      .sort((a, b) => b.localeCompare(a))
      .slice(0, max),
  );
  return { rows: all.filter((row) => newest.has(row.session.id)), more: all.length - max };
}

/** The nested delegates whose work is over: the sidebar lists them in Settled, not under their parent. */
export function settledDelegates(
  ownerOf: ReadonlyMap<string, string>,
  byId: ReadonlyMap<string, SessionSummary>,
  children: ReadonlyMap<string, ChildInfo>,
): ReadonlySet<string> {
  const out = new Set<string>();
  for (const id of ownerOf.keys()) {
    const session = byId.get(id);
    if (session && !isBranch(session) && children.get(id)?.state === "finished") out.add(id);
  }
  return out;
}

/**
 * The thread each nested row hangs under once the settled delegates have left the tree: what a
 * settled one started moves up to the nearest thread above it that is still there.
 */
export function ownersWithout(
  ownerOf: ReadonlyMap<string, string>,
  settled: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  if (!settled.size) return ownerOf;
  const out = new Map<string, string>();
  for (const [id, owner] of ownerOf) {
    if (settled.has(id)) continue;
    const seen = new Set<string>();
    let at: string | undefined = owner;
    while (at !== undefined && settled.has(at) && !seen.has(at)) {
      seen.add(at);
      at = ownerOf.get(at);
    }
    if (at !== undefined && !settled.has(at) && at !== id) out.set(id, at);
  }
  return out;
}

/**
 * The tree lines each nested row draws, one per level from 1 to its depth: whether that level's
 * line goes on below the row, because a later row sits at that level before the tree steps out of
 * it. The row's own level ends at its elbow when nothing at its depth follows.
 */
export function branchRails(rows: readonly Pick<BranchRow, "depth">[]): boolean[][] {
  const out: boolean[][] = [];
  const open: boolean[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const depth = rows[i]!.depth;
    open.length = Math.min(open.length, depth + 1);
    out[i] = Array.from({ length: depth }, (_, level) => !!open[level + 1]);
    open[depth] = true;
  }
  return out;
}
