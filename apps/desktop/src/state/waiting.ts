// "Waiting on background work": a thread that runs no turn and is not finished
// either, because the threads it started or messaged still work, or because
// commands its last turn parked on still run. Not a turn — the composer stays
// idle — so the transcript's foot and the sidebar say it in one place. The
// decision is pure, so both, and their tests, read it the same way.

import { useMemo } from "react";
import { stateOf, subtreeQuiet, subtreeQuietBelow } from "./host";
import { isActive, type Link, type LinkState, linkThreads } from "./orchestration";
import { useApp } from "./store";
import { isRunning } from "./thread";

/** What {@link waitingOn} reads of the app. */
export interface WaitingRead {
  /** The thread itself. */
  id: string;
  /** A turn of it runs: then it works, and is not waiting. */
  running: boolean;
  /** Commands its last turn parked on (state/thread.ts `waiting`). */
  commands?: number;
  /** Every link in the book. */
  links: readonly Link[];
  /** A link's state as the app shows it (state/host.ts `stateOf`). */
  state: (link: Link) => LinkState;
  /** Whether a link's target owes it nothing more (state/host.ts `subtreeQuiet`). */
  quiet: (target: string) => boolean;
  /**
   * Whether what the target handed out is done, whatever its own turn does (state/host.ts
   * `subtreeQuietBelow`): what a link that has already answered still waits on.
   */
  quietBelow: (target: string) => boolean;
}

/**
 * Whether one link still owes its thread something. A link whose turn has not answered yet owes
 * while it is live, or while its target still works on it. One that already answered owes only the
 * work its target handed out on that turn: a turn the target runs later is someone else's (the user
 * writing to it), so a thread that messaged it once and was settled does not come back as waiting.
 */
export function linkOwes(link: Link, read: Pick<WaitingRead, "state" | "quiet" | "quietBelow">): boolean {
  if (isActive(link.state)) return isActive(read.state(link)) || !read.quiet(link.target);
  return !read.quietBelow(link.target);
}

/** The background work a thread still waits on. */
export interface Waiting {
  /** The links it waits on, in book order: live, or settled with work still running under them. */
  links: Link[];
  /** How many background commands its last turn parked on. */
  commands: number;
}

/**
 * The one state "waiting on background work": no turn of its own runs, and
 * something it handed out is still going. A link counts while it is live
 * (`queued`, `working`, `needs_user`) and while its target's own subtree is not
 * quiet: a link that settled on a turn which only started the work below it is
 * not an answer yet, which is how `wait_session` reads it too (state/host.ts
 * `wait`). Undefined when nothing is left, so a caller draws nothing.
 */
export function waitingOn(read: WaitingRead): Waiting | undefined {
  if (read.running) return undefined;
  const links = read.links.filter((link) => link.orchestrator === read.id && linkOwes(link, read));
  // One link per thread: a delegate messaged twice is one thread it waits on, not two.
  const threads = linkThreads(
    links,
    links.map((link) => read.state(link)),
  );
  const commands = read.commands ?? 0;
  return threads.length || commands ? { links: threads.map((thread) => thread.link), commands } : undefined;
}

/** The line itself: `Waiting on 2 threads`, `Waiting on a background command`, or both. */
export function waitingLabel(wait: Waiting): string {
  const parts: string[] = [];
  // Counted by thread, not by link: a follow-up to the same delegate is not another wait.
  const n = new Set(wait.links.map((link) => link.target)).size;
  if (n) parts.push(`${n} thread${n === 1 ? "" : "s"}`);
  if (wait.commands) {
    parts.push(wait.commands === 1 ? "a background command" : `${wait.commands} background commands`);
  }
  return `Waiting on ${parts.join(" and ")}`;
}

/**
 * What happens next, after the line: the thread picks up by itself, so a turn that ended on a short
 * "waiting on the tests" does not read as stopped. One thing finishes, or several do.
 */
export function waitingNext(wait: Waiting): string {
  const n = new Set(wait.links.map((link) => link.target)).size + wait.commands;
  return `continues on its own when ${n === 1 ? "it finishes" : "they finish"}`;
}

/** The threads it waits on, by title: the line's tooltip. */
export const waitingTitle = (wait: Waiting) =>
  [...new Map(wait.links.map((link) => [link.target, link.targetTitle])).values()].join(", ");

const EMPTY_STRINGS: ReadonlySet<string> = new Set();
const EMPTY_STATES: ReadonlyMap<string, LinkState> = new Map();
const EMPTY_WAITING: ReadonlyMap<string, Waiting> = new Map();

function runningThreadKeys(threads: Record<string, { turn?: unknown }>): string {
  let out = "";
  for (const id in threads) {
    if (isRunning(threads[id] as Parameters<typeof isRunning>[0])) out += out ? ` ${id}` : id;
  }
  return out;
}

/**
 * A thread's background work, read once for the transcript and the sidebar. The
 * store's threads object changes with every streamed chunk, so the turns that
 * run are read as one string: a turn starting or ending somewhere below a link
 * changes whether that link still owes an answer, and no link's own state says
 * so.
 */
export function useWaiting(threadId: string, listedCommands = 0): Waiting | undefined {
  const turns = useApp((s) => runningThreadKeys(s.threads));
  const running = useMemo(() => (turns ? new Set(turns.split(" ")) : EMPTY_STRINGS), [turns]);
  const commands = useApp((s) => s.threads[threadId]?.waiting ?? listedCommands);
  const links = useApp((s) => s.links.links);
  // The links this thread handed out: the ones `waitingOn` asks about, and no other thread's.
  const mine = useMemo(() => links.filter((link) => link.orchestrator === threadId), [links, threadId]);
  // What each of them shows now, as one string: a link reads its target's own status (`stateOf`), so
  // a delegate starting, asking or finishing changes this even when no turn of this thread's moves.
  const shown = useApp((s) => (mine.length ? mine.map((link) => stateOf(s, link)).join(" ") : ""));
  const states = useMemo(() => (mine.length ? statesOf(mine, shown) : EMPTY_STATES), [mine, shown]);
  return useMemo(
    () =>
      waitingOn({
        id: threadId,
        running: running.has(threadId),
        commands,
        links: mine,
        state: (link) => states.get(link.id) ?? link.state,
        quiet: subtreeQuiet,
        quietBelow: subtreeQuietBelow,
      }),
    [threadId, running, commands, mine, states],
  );
}

/**
 * The links' shown states, read back from the joined reading the hooks watch (`stateOf`, one word
 * per link in book order): the dependency they need, and the answer per link.
 */
function statesOf(links: readonly Link[], shown: string): Map<string, LinkState> {
  const words = shown.split(" ");
  return new Map(links.map((link, i) => [link.id, (words[i] as LinkState | undefined) ?? link.state]));
}

/** What {@link waitingIds} reads of the app: one {@link waitingOn} for every thread at once. */
export interface WaitingIdsRead {
  /** The threads the list draws a row for. */
  ids: Iterable<string>;
  /** The threads whose own turn runs: they work, and are not waiting. */
  running: ReadonlySet<string>;
  /** How many commands each thread's last turn parked on (state/thread.ts `waiting`). */
  parked: ReadonlyMap<string, number>;
  links: readonly Link[];
  state: (link: Link) => LinkState;
  quiet: (target: string) => boolean;
  quietBelow: (target: string) => boolean;
}

/**
 * Every thread waiting on background work, by the rule one row reads ({@link waitingOn}), asked of
 * the whole list in one pass: the sidebar draws these under Working with the threads that run, so a
 * thread that handed work out is not lost among the idle ones. The links are grouped by the thread
 * that handed them out, so a long book costs one pass rather than one per thread.
 */
export function waitingMap(read: WaitingIdsRead): Map<string, Waiting> {
  const byParent = new Map<string, Link[]>();
  for (const link of read.links) {
    const list = byParent.get(link.orchestrator);
    if (list) list.push(link);
    else byParent.set(link.orchestrator, [link]);
  }
  const waiting = new Map<string, Waiting>();
  for (const id of read.ids) {
    if (read.running.has(id)) continue;
    const links = (byParent.get(id) ?? []).filter((link) => linkOwes(link, read));
    const threads = linkThreads(
      links,
      links.map((link) => read.state(link)),
    );
    const commands = read.parked.get(id) ?? 0;
    if (threads.length || commands) {
      waiting.set(id, { links: threads.map((thread) => thread.link), commands });
    }
  }
  return waiting;
}

export function waitingIds(read: WaitingIdsRead): Set<string> {
  return new Set(waitingMap(read).keys());
}

/**
 * {@link waitingMap} over the whole app, read once for the list rather than once per row: the
 * turns that run and the commands parked on are read as strings, so a streamed chunk changes
 * neither and the map keeps its identity.
 */
export function useWaitingMap(ids: readonly string[]): ReadonlyMap<string, Waiting> {
  const turns = useApp((s) => runningThreadKeys(s.threads));
  const running = useMemo(() => (turns ? new Set(turns.split(" ")) : EMPTY_STRINGS), [turns]);
  const parked = useApp((s) => {
    let out = "";
    for (const id in s.threads) {
      const w = s.threads[id]!.waiting;
      if (w) out += out ? ` ${id}:${w}` : `${id}:${w}`;
    }
    return out;
  });
  const sessions = useApp((s) => s.sessions);
  const listed = useMemo(() => {
    let out = "";
    for (const row of sessions) {
      if (row.waitingCommands) {
        const entry = `${row.id}:${row.waitingCommands}`;
        out += out ? ` ${entry}` : entry;
      }
    }
    return out;
  }, [sessions]);
  const links = useApp((s) => s.links.links);
  const shown = useApp((s) => (links.length ? links.map((link) => stateOf(s, link)).join(" ") : ""));
  const states = useMemo(() => (links.length ? statesOf(links, shown) : EMPTY_STATES), [links, shown]);
  return useMemo(() => {
    if (!links.length && !listed && !parked) return EMPTY_WAITING;
    const counts = new Map<string, number>();
    for (const row of `${listed} ${parked}`.split(" ")) {
      if (!row) continue;
      const at = row.indexOf(":");
      counts.set(row.slice(0, at), Number(row.slice(at + 1)));
    }
    return waitingMap({
      ids,
      running,
      parked: counts,
      links,
      state: (link) => states.get(link.id) ?? link.state,
      quiet: subtreeQuiet,
      quietBelow: subtreeQuietBelow,
    });
  }, [ids, running, parked, listed, links, states]);
}

/**
 * {@link waitingIds} over the whole app, read once for the list rather than once per row.
 */
export function useWaitingIds(ids: readonly string[]): ReadonlySet<string> {
  const map = useWaitingMap(ids);
  return useMemo(() => new Set(map.keys()), [map]);
}
