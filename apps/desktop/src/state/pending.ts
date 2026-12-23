import { useEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import type { PermissionRequest } from "../acp/types";
import type { Link, LinkState } from "./orchestration";
import { openThread, useApp } from "./store";
import { isLoaded, isLoading, type ThreadState } from "./thread";
import { splitThreadKey } from "./threadKeys";

export function requestsOf(thread: Pick<ThreadState, "permissions" | "followUpQuestion">) {
  return thread.permissions.length || !thread.followUpQuestion
    ? thread.permissions
    : [thread.followUpQuestion];
}

interface NumberedRequest {
  request: PermissionRequest;
  pending: number;
  number: number;
}

export function numberedRequests(requests: readonly PermissionRequest[]): NumberedRequest[] {
  const pending = Math.max(1, requests.filter((request) => !request.question).length);
  let number = 0;
  return requests.map((request) => ({ request, pending, number: request.question ? 1 : ++number }));
}

/** A pending request from a thread below the one showing it. */
export interface ChildRequest extends NumberedRequest {
  /** The thread that asks. */
  thread: string;
  project?: string;
  /** Its title, for the card's header. */
  title: string;
  /** When it was asked, for oldest first (the request's arrival, else the link's start). */
  at: number;
}

/** What the decision reads of the app. */
export interface PendingRead {
  /** The thread whose composer shows them. */
  id: string;
  /** Every link in the book. */
  links: readonly Link[];
  /** A thread's pending requests, when the app holds its state. */
  requests: (threadId: string) => readonly PermissionRequest[] | undefined;
  project?: (threadId: string) => string | undefined;
  title: (threadId: string) => string | undefined;
}

/** A link that no longer stands for work below it: stopped, or interrupted by a restart. */
const severed = (state: LinkState) => state === "cancelled" || state === "interrupted";

/**
 * The threads under `id`, each with the link it was reached through. A link still
 * in the book carries the thread: a settled one is included, because a middle
 * thread that ended its turn can leave a grandchild working (and asking) below
 * it. A link that was dismissed is gone from the book, and a stopped or
 * interrupted one no longer delegates, so neither carries requests up.
 */
function under(read: PendingRead): Map<string, Link> {
  const found = new Map<string, Link>();
  const seen = new Set([read.id]);
  let frontier = [read.id];
  while (frontier.length) {
    const next: string[] = [];
    for (const link of read.links) {
      if (severed(link.state) || !frontier.includes(link.orchestrator) || seen.has(link.target)) continue;
      seen.add(link.target);
      found.set(link.target, link);
      next.push(link.target);
    }
    frontier = next;
  }
  return found;
}

/**
 * The pending requests a thread shows from the threads below it, oldest first.
 * A thread further down appears once, named as itself (not as the link it came
 * through), so a grandchild's question is answerable from the top-level thread
 * without appearing twice. Both chats read the same requests from the child.
 */
export function pendingRequestsOn(read: PendingRead): ChildRequest[] {
  const below = under(read);
  const out: ChildRequest[] = [];
  for (const [threadId, link] of below) {
    const requests = read.requests(threadId);
    if (!requests?.length) continue;
    const title = read.title(threadId) ?? link.targetTitle;
    for (const entry of numberedRequests(requests)) {
      out.push({
        ...entry,
        thread: threadId,
        project: read.project?.(threadId),
        title,
        at: entry.request.at ?? link.createdAt,
      });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * The child requests a thread's composer shows, read once for it. The store's
 * threads object changes with every streamed chunk, so the requests are read
 * through a shallow list of requests and thread metadata, never whole items.
 * A request whose thread is not loaded is loaded now, so it can be answered and
 * its answer recorded in that thread like any other.
 */
export function useChildRequests(threadId: string): ChildRequest[] {
  const links = useApp((s) => s.links.links);
  const hosts = useApp((s) => s.connectedHosts);
  const signature = useApp(
    useShallow((s) => {
      const parts: (string | boolean | PermissionRequest)[] = [];
      if (!links.length) return parts;
      for (const thread of Object.values(s.threads)) {
        if (thread.id === threadId) continue;
        const pending = requestsOf(thread);
        if (pending.length)
          parts.push(thread.id, isLoaded(thread), thread.title ?? "", thread.cwd, ...pending);
      }
      return parts;
    }),
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands for the requests and titles it was built from
  const requests = useMemo(() => {
    const s = useApp.getState();
    return pendingRequestsOn({
      id: threadId,
      links,
      requests: (id) => {
        const thread = s.threads[id];
        const host = splitThreadKey(id).host;
        if (!thread || (host && !hosts.includes(host))) return;
        return requestsOf(thread);
      },
      project: (id) => s.threads[id]?.cwd,
      title: (id) => s.threads[id]?.title,
    });
  }, [threadId, links, signature, hosts]);
  useEffect(() => {
    for (const entry of requests) {
      const thread = useApp.getState().threads[entry.thread];
      if (thread && !isLoaded(thread) && !isLoading(thread)) void openThread(entry.thread);
    }
  }, [requests]);
  return requests;
}
