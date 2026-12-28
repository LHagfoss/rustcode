/**
 * The home list as data: how a shared thread is titled, which project it runs
 * in, what one row's chip says, where the row is drawn, and the order each
 * project keeps.
 *
 * The list is the desktop sidebar's, drawn in the phone's one column
 * (`apps/desktop/src/ui/Sidebar.tsx`, `apps/desktop/src/state/sidebarRows.ts`):
 * the threads the user pinned first, then one list per project named by its
 * folder, then a Settled row at the foot that opens onto the rest. Inside a
 * project the thread that needs you comes first, then the one that works, then
 * the newest; a branch is a line on the row, never a heading.
 *
 * Everything here is a pure function of `ThreadInfo`, so the screen is only
 * layout and the folding, the sections, the search and the order are unit
 * tested (`test/thread-list.test.ts`).
 */
import type { SavedThread, ThreadId, ThreadInfo } from '@/remote/protocol';
import { markOf, type ThreadMarks } from '@/connection/store';
import { folderName } from '../paths';
import {
  type OrderKey,
  type RowChip,
  type RowPlacement,
  compareRows,
  idleSettled,
  placeRow,
  rowMeta,
  rowStatus,
  settledOpen,
  shortAge,
  sortRows,
} from './rows';

/** One thread, ready to render. */
export interface ThreadRow {
  thread: ThreadInfo;
  /** The title, or a placeholder when the host shared an untitled thread. */
  title: string;
  /** The folder's own name, or '' when the host did not name a workspace. */
  project: string;
  /** The full workspace path, which is also the grouping key. */
  projectPath: string;
  /** The one word worth more than an age (`./rows` `rowStatus`); none when idle. */
  chip?: RowChip;
  /** The short age, `4m`: the row's trailing text, and the clock beside Working. */
  age: string;
  /**
   * The branch it works in. Version 1 of the contract carries no branch on a
   * shared thread, so this is empty today; a row opens its quiet line only when
   * a host names one (`./rows` `rowMeta`).
   */
  branch?: string;
  /**
   * Whether the user pinned it. The wire carries no pin on a thread row: the
   * phone keeps what it pinned in `threadMarks` and reads it here.
   */
  pinned: boolean;
  /**
   * Whether the user or the engine settled it. Also the phone's own mark; a
   * row the list itself settles is `aged`, which needs no mark.
   */
  settled: boolean;
  /** The terminal that owns the thread stopped answering. */
  ownerAway: boolean;
  /** When the thread last changed, epoch ms; 0 when the host did not say. */
  updatedAt: number;
  /**
   * The thread that started this one, when the host says which one did and it
   * was a delegate.
   *
   * The host records a thread's parent when it starts one (`_meta.rustcode.parent`,
   * carried on the wire as `ThreadInfo.parent`), with what the relationship is:
   * a `delegate` is the agent's thread and is folded under its parent, while a
   * `fork` and a `side chat` are the user's own and keep a row of their own, as
   * the desktop's `topLevel` does. Nothing is ever guessed from a title, and a
   * `relationship` this client does not know folds nothing.
   */
  parentThreadId?: ThreadId;
  /** The title of that parent, for a delegate a search drew on its own. */
  parentTitle?: string;
  /** The delegates folded under this row, in the order they are drawn. */
  delegates: ThreadRow[];
}

/** One project's threads: a heading, and the rows under it. */
export interface ProjectSection {
  /** The workspace path, which is also the grouping key; '' when the host named none. */
  key: string;
  /** The heading: the folder's own name, or `No project`. */
  label: string;
  /** Its rows, in the order its list keeps (needs you, working, then by recency). */
  rows: ThreadRow[];
  /** Something in it asks the user, which its heading says. */
  needs: boolean;
  /** Something in it works, which its heading says. */
  running: boolean;
}

/** The whole list, top to bottom: what is pinned, a list per project, the settled shelf. */
export interface ThreadList {
  /** The threads the user pinned, drawn above every project. */
  pinned: ThreadRow[];
  /** One list per project, the one holding the most urgent row first. */
  projects: ProjectSection[];
  /** The threads marked or counted as settled, behind the Settled row at the foot. */
  settled: ThreadRow[];
}

/** One row as a section draws it. */
export interface ListRowItem {
  row: ThreadRow;
  /** 0 for a thread of its own; 1 under the parent whose delegate count was tapped. */
  depth: number;
  /** It is drawn out of its project's list, so it names the project it comes from. */
  showProject: boolean;
  /** Stable key for the list, whatever section the row is in. */
  key: string;
}

/** One run of rows the list draws, with the heading over it. */
export interface RowSection {
  key: string;
  kind: 'pinned' | 'project' | 'settled';
  /** The heading it wears. */
  label: string;
  /** How many rows it draws, a delegate counted on its parent's row. */
  count: number;
  /** Something in it asks the user (`Needs you`): the heading says so. */
  needs: boolean;
  /** Something in it works: the heading shows a spinner. */
  running: boolean;
  /** It is the control at the foot of the list: drawn shut, its rows only once opened. */
  shelf: boolean;
  open: boolean;
  /**
   * Its heading is drawn. A lone list is the whole screen and needs no name of
   * its own; the shelf always wears its name (the desktop's `sectionLabelled`).
   */
  heading: boolean;
  /** A project's workspace path, so its heading can start a thread there; '' when unknown. */
  path?: string;
  folderKey?: string;
  items: ListRowItem[];
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** The title to show, with a placeholder for a thread the host left untitled. */
export function threadTitle(thread: Pick<ThreadInfo, 'title'>): string {
  const title = thread.title.trim();
  return title === '' ? 'Untitled thread' : title;
}

/** A `lastActiveAt` timestamp in epoch ms; 0 when absent or unparseable. */
export function activityTime(iso?: string): number {
  if (!iso) return 0;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 0 : at;
}

/**
 * The desktop's `relativeAge` (`apps/desktop/src/state/thread.ts`), so the
 * phone and the Mac read the same age for a thread: `now`, `12 min. ago`,
 * `3 h ago`, `2 d ago`, then a date.
 */
export function relativeAge(at: number, now: number): string {
  if (!at) return '';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min. ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} d ago`;
  const date = new Date(at);
  return `${MONTHS[date.getMonth()] ?? ''} ${date.getDate()}`;
}

/**
 * The chip a shared thread wears, from what the list knows: a request the user
 * must answer, a terminal that stopped answering, or a running turn.
 *
 * `Done` and `Review` are the host's marks, which the shared list does not
 * carry yet (TODO(engine): the finish mark that turns a row into Done or
 * Review without opening it), so they cannot appear here.
 */
export function threadChip(thread: ThreadInfo): RowChip | undefined {
  const question = thread.attention.question;
  const asked = thread.attention.approval || question;
  const awaiting = thread.activity === 'awaiting_approval' || thread.activity === 'awaiting_question';
  return rowStatus({
    ...(asked || awaiting
      ? {
          request: question
            ? { title: 'The agent asked a question', question: { text: 'The agent asked a question' } }
            : { title: 'a call in this thread' },
        }
      : {}),
    // A terminal that stopped answering must not read as work, whatever it
    // last said: the failure is what the reader has to act on.
    running: thread.health !== 'unresponsive' && thread.activity === 'running',
    ...(thread.health === 'unresponsive' ? { failed: true } : {}),
  });
}

/** One thread as a row, with the age it reads at `now` and its pin and settle marks. */
export function threadRow(thread: ThreadInfo, now: number, marks: ThreadMarks = {}): ThreadRow {
  const chip = threadChip(thread);
  const updatedAt = activityTime(thread.lastActiveAt);
  const mark = markOf(marks, thread.threadId);
  // Only a delegate is folded under its parent: a fork and a side chat are the
  // user's own threads, and a relationship this client does not know is not one
  // it can nest.
  const parentThreadId =
    thread.parent !== undefined && thread.parent.relationship === 'delegate'
      ? thread.parent.threadId
      : undefined;
  return {
    thread,
    title: threadTitle(thread),
    project: folderName(thread.workspace),
    projectPath: thread.workspace ?? '',
    ...(chip === undefined ? {} : { chip }),
    age: shortAge(updatedAt, now),
    pinned: mark.pinned === true,
    settled: mark.settled === true,
    ownerAway: thread.health === 'unresponsive',
    updatedAt,
    ...(parentThreadId === undefined ? {} : { parentThreadId }),
    delegates: [],
  };
}

// ---------------------------------------------------------------------------
// Delegates
// ---------------------------------------------------------------------------

/**
 * Every row with the threads it started pinned under it, so a delegate is a
 * count on its parent's row and not a row of the list
 * (`apps/desktop/src/state/topLevel.ts`).
 *
 * A delegate whose parent is not in the list keeps a row of its own: with no
 * parent row to sit under, nesting it would take it off the screen. A thread
 * that claims to be its own ancestor is treated the same way. So is a delegate
 * the user pinned, because the pin is theirs: folded, it would be lost inside a
 * tree instead of sitting in Pinned where they put it.
 */
export function foldDelegates(rows: readonly ThreadRow[]): ThreadRow[] {
  const byId = new Map<ThreadId, ThreadRow>();
  for (const row of rows) byId.set(row.thread.threadId, row);
  const children = new Map<ThreadId, ThreadRow[]>();
  const top: ThreadRow[] = [];
  for (const row of rows) {
    const parent = row.pinned ? undefined : parentOf(row, byId);
    if (parent === undefined) {
      top.push(row);
      continue;
    }
    const held = children.get(parent);
    if (held) held.push(row);
    else children.set(parent, [row]);
  }
  // A delegate's own delegates hang under it, however deep the tree goes.
  const attach = (row: ThreadRow): ThreadRow => {
    const held = children.get(row.thread.threadId);
    if (!held) return row;
    return { ...row, delegates: held.map(attach) };
  };
  return top.map(attach);
}

/**
 * The parent a row hangs under, or `undefined` when it keeps a row of its own:
 * no parent named, the parent is not listed, or the chain of parents leads back
 * to the row itself.
 */
function parentOf(row: ThreadRow, byId: Map<ThreadId, ThreadRow>): ThreadId | undefined {
  const parent = row.parentThreadId;
  if (parent === undefined) return undefined;
  const seen = new Set<ThreadId>([row.thread.threadId]);
  let at: ThreadId | undefined = parent;
  while (at !== undefined) {
    if (seen.has(at)) return undefined;
    seen.add(at);
    const held = byId.get(at);
    if (!held) return undefined;
    at = held.parentThreadId;
  }
  return parent;
}

/** What a row's delegate count says: how many, and how many of them run. */
export interface DelegateSummary {
  /** Every delegate, at every depth. */
  total: number;
  /** The ones working right now. */
  running: number;
  /** The ones asking the user something, which leads the count's tone. */
  needs: number;
}

/** The delegates a row folds, counted at every depth. */
export function delegateSummary(delegates: readonly ThreadRow[]): DelegateSummary {
  const summary: DelegateSummary = { total: 0, running: 0, needs: 0 };
  for (const delegate of delegates) {
    summary.total += 1;
    if (delegate.chip?.kind === 'working') summary.running += 1;
    if (delegate.chip?.kind === 'needs') summary.needs += 1;
    const under = delegateSummary(delegate.delegates);
    summary.total += under.total;
    summary.running += under.running;
    summary.needs += under.needs;
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

/** A row's order inside its list, from the marks the list already has. */
function orderKey(row: ThreadRow): OrderKey {
  const needs = row.chip?.kind === 'needs';
  const working = row.chip?.kind === 'working';
  return {
    sentAt: row.updatedAt,
    askedAt: row.updatedAt,
    backAt: row.updatedAt,
    unseen: false,
    running: working,
    needs,
  };
}

/** The part of the list one row is drawn in. */
export function rowPlacement(row: ThreadRow, now: number): RowPlacement {
  return placeRow({
    pinned: row.pinned,
    settled: row.settled,
    aged: idleSettled(row.updatedAt, now),
    needs: row.chip?.kind === 'needs',
    working: row.chip?.kind === 'working',
    fresh: false,
  });
}

/**
 * The whole list: what is pinned, one list per project, the settled shelf.
 *
 * A project's heading is its folder's name, and the projects are ordered by
 * their leading row, so the one holding what asks you sits on top and a quiet
 * project sinks. Threads whose host named no folder share one unnamed list at
 * the end; when no thread names a folder the list is that one list, with no
 * names to show.
 */
export function buildThreadList(rows: readonly ThreadRow[], now: number): ThreadList {
  const pinned: ThreadRow[] = [];
  const settled: ThreadRow[] = [];
  const byProject = new Map<string, ThreadRow[]>();
  for (const row of foldDelegates(rows)) {
    switch (rowPlacement(row, now)) {
      case 'pinned':
        pinned.push(row);
        break;
      case 'settled':
        settled.push(row);
        break;
      default: {
        const folder = row.thread.sidebarFolder;
        const key = folder ? 'sidebar:' + folder.key : row.projectPath;
        const held = byProject.get(key);
        if (held) held.push(row);
        else byProject.set(key, [row]);
      }
    }
  }
  const projects: ProjectSection[] = [...byProject.entries()].map(([key, held]) => {
    const folder = held[0]?.thread.sidebarFolder;
    const ordered = folder
      ? held.sort((a, b) => (a.thread.sidebarFolder?.position ?? 0) - (b.thread.sidebarFolder?.position ?? 0)
          || a.thread.threadId.localeCompare(b.thread.threadId))
      : sortRows(held, orderKey);
    return {
      key,
      label: folder?.label ?? (key === '' ? 'No project' : folderName(key)),
      rows: ordered,
      needs: ordered.some((row) => row.chip?.kind === 'needs'),
      running: ordered.some((row) => row.chip?.kind === 'working'),
    };
  });
  projects.sort((a, b) => {
    const first = a.rows[0]?.thread.sidebarFolder;
    const second = b.rows[0]?.thread.sidebarFolder;
    if (first && second) return first.order - second.order || first.key.localeCompare(second.key);
    if (first || second) return first ? -1 : 1;
    // Threads the host gave no folder are not a folder: they go last.
    if (a.key === '' && b.key !== '') return 1;
    if (b.key === '' && a.key !== '') return -1;
    const left = a.rows[0];
    const right = b.rows[0];
    if (left && right) {
      const order = compareRows(orderKey(left), orderKey(right));
      if (order !== 0) return order;
    }
    return a.label.localeCompare(b.label);
  });
  return { pinned: sortRows(pinned, orderKey), projects, settled: sortRows(settled, orderKey) };
}

/** Every row of the list, in draw order, delegates included. */
export function threadListRows(list: ThreadList): ThreadRow[] {
  const withDelegates = (rows: readonly ThreadRow[]): ThreadRow[] =>
    rows.flatMap((row) => [row, ...withDelegates(row.delegates)]);
  return withDelegates([
    ...list.pinned,
    ...list.projects.flatMap((project) => project.rows),
    ...list.settled,
  ]);
}

/** How many threads the list holds, delegates included. */
export function threadListCount(list: ThreadList): number {
  return threadListRows(list).length;
}

/** The rows of one section, delegates shown only where their parent is open. */
function sectionItems(
  rows: readonly ThreadRow[],
  options: { depth?: number; showProject?: boolean; expanded?: ReadonlySet<ThreadId> },
): ListRowItem[] {
  const depth = options.depth ?? 0;
  const items: ListRowItem[] = [];
  for (const row of rows) {
    items.push({
      row,
      depth,
      showProject: options.showProject === true,
      key: `row-${row.thread.threadId}`,
    });
    // A row's delegates are drawn under it once the user taps its count; a
    // delegate's own delegates follow the same rule one step deeper.
    if (row.delegates.length > 0 && options.expanded?.has(row.thread.threadId)) {
      items.push(
        ...sectionItems(row.delegates, {
          depth: depth + 1,
          ...(options.expanded === undefined ? {} : { expanded: options.expanded }),
        }),
      );
    }
  }
  return items;
}

/**
 * The sections the screen draws, top to bottom: Pinned, a list per project, the
 * Settled row at the foot. A section with no row draws nothing, a project drawn
 * alone wears no heading, and the Settled row is drawn shut until the user opens
 * it (`./rows` `settledOpen`), or open while a search runs, which reaches every
 * match.
 */
export function listSections(
  list: ThreadList,
  options: {
    settledOpen?: boolean;
    expanded?: ReadonlySet<ThreadId>;
    searching?: boolean;
    /** The projects (by `key`) the user folded shut; a search opens them all. */
    collapsed?: ReadonlySet<string>;
  } = {},
): RowSection[] {
  const sections: RowSection[] = [];
  if (list.pinned.length > 0) {
    sections.push({
      key: 'pinned',
      kind: 'pinned',
      label: 'Pinned',
      count: list.pinned.length,
      needs: list.pinned.some((row) => row.chip?.kind === 'needs'),
      running: list.pinned.some((row) => row.chip?.kind === 'working'),
      shelf: false,
      open: true,
      heading: true,
      // Pinned rows are drawn above every project, so they name the one they are from.
      items: sectionItems(list.pinned, {
        showProject: true,
        ...(options.expanded === undefined ? {} : { expanded: options.expanded }),
      }),
    });
  }
  for (const project of list.projects) {
    // A folded project keeps its heading, with its count and what is hidden
    // under it, as the desktop sidebar's folded project does.
    const open = options.searching === true || options.collapsed?.has(project.key) !== true;
    sections.push({
      key: `project-${project.key}`,
      kind: 'project',
      label: project.label,
      count: project.rows.length,
      needs: project.needs,
      running: project.running,
      shelf: false,
      open,
      heading: true,
      ...(project.rows[0]?.thread.sidebarFolder ? { folderKey: project.key } : { path: project.key }),
      items: open
        ? sectionItems(project.rows, {
            ...(options.expanded === undefined ? {} : { expanded: options.expanded }),
          })
        : [],
    });
  }
  if (list.settled.length > 0) {
    const open = settledOpen(options.settledOpen, { searching: options.searching === true });
    sections.push({
      key: 'settled',
      kind: 'settled',
      label: 'Settled',
      count: list.settled.length,
      needs: list.settled.some((row) => row.chip?.kind === 'needs'),
      running: list.settled.some((row) => row.chip?.kind === 'working'),
      shelf: true,
      open,
      heading: true,
      items: open
        ? sectionItems(list.settled, {
            showProject: true,
            ...(options.expanded === undefined ? {} : { expanded: options.expanded }),
          })
        : [],
    });
  }
  // A lone list is the whole screen, so it needs no name of its own above it:
  // only a project drawn beside another list (Pinned, another project, the
  // Settled row) wears its folder's name (`./rows`, the desktop's
  // `sectionLabelled`). The shelf and Pinned always say what they are.
  for (const section of sections) {
    if (section.kind === 'project') section.heading = !!section.folderKey || sections.length > 1;
  }
  return sections;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Whether one row answers a search: every word of the query appears in the
 * title, the folder, the model, the chip, or the thread that started it (on a
 * delegate a search drew on its own). So `parser working` finds the working
 * thread in the parser folder, and one word still matches a substring — typing
 * as you remember it should not need the exact title.
 */
export function matchesThread(row: ThreadRow, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    row.title,
    row.project,
    row.projectPath,
    row.thread.model,
    row.chip?.label ?? '',
    row.parentTitle ?? '',
  ]
    .join(' ')
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

/**
 * The list narrowed to what answers `query`, drawn by the same rules: every
 * match, the settled shelf included, and a delegate that matches drawn as a row
 * of its own that says which thread started it, so a search finds one without
 * unrolling the whole tree it sits in.
 */
export function searchThreadList(list: ThreadList, now: number, query: string): ThreadList {
  if (query.trim() === '') return list;
  const found: ThreadRow[] = [];
  /**
   * Every match as a row of its own; a delegate keeps the name of what started
   * it, and answers to that name too, since its own row says `in <parent>`.
   */
  const walk = (rows: readonly ThreadRow[], parentTitle?: string): void => {
    for (const row of rows) {
      const held = parentTitle === undefined ? row : { ...row, parentTitle };
      if (matchesThread(held, query)) {
        found.push({ ...held, parentThreadId: undefined, delegates: [] });
      }
      walk(row.delegates, row.title);
    }
  };
  walk([...list.pinned, ...list.projects.flatMap((project) => project.rows), ...list.settled]);
  return buildThreadList(found, now);
}

// ---------------------------------------------------------------------------
// Saved threads
// ---------------------------------------------------------------------------

/**
 * A saved thread as a list row sees it. It has no live activity of its own:
 * state `shared` marks one that is also in the live list, and a saved or
 * open one is waiting for you to open it.
 */
export function savedAsThread(saved: SavedThread): ThreadInfo {
  return {
    threadId: saved.threadId,
    registrationEpoch: 0,
    title: saved.title,
    workspace: saved.workspace,
    ...(saved.sidebarFolder ? { sidebarFolder: saved.sidebarFolder } : {}),
    model: '',
    activity: 'idle',
    attention: { approval: false, question: false },
    health: 'live',
    lastActiveAt: saved.updatedAt,
  };
}

/**
 * Every thread on the host: the live ones, plus each saved one the live list
 * does not carry. Live state wins for a thread that is both, so a working
 * thread shows as working.
 */
export function mergeThreads(
  live: readonly ThreadInfo[],
  saved: readonly SavedThread[],
): ThreadInfo[] {
  const byId = new Map<ThreadId, ThreadInfo>();
  for (const thread of live) byId.set(thread.threadId, thread);
  for (const thread of saved) {
    const current = byId.get(thread.threadId);
    if (!current) byId.set(thread.threadId, savedAsThread(thread));
    else if (thread.sidebarFolder) {
      byId.set(thread.threadId, { ...current, sidebarFolder: thread.sidebarFolder });
    }
  }
  return [...byId.values()];
}

/** The ids in the live list: a row for one of these is already shared. */
export function liveThreadIds(live: readonly ThreadInfo[]): Set<ThreadId> {
  return new Set(live.map((thread) => thread.threadId));
}

/** What a row says it has beside its title, for its quiet second line. */
export function rowHasMeta(row: ThreadRow, showProject: boolean): boolean {
  return rowMeta({
    branch: row.branch !== undefined && row.branch !== '',
    project: showProject && row.project !== '',
    parent: row.parentTitle !== undefined,
    delegates: row.delegates.length > 0,
  });
}
