/**
 * A thread list's rows: what one row's chip says, whether it has a second
 * line, where the row is drawn, and the order a list keeps.
 *
 * Ported from the desktop sidebar's own rules, so the phone and the Mac put a
 * thread in the same place and call it the same thing:
 *
 * - `apps/desktop/src/state/sidebarRows.ts` — `rowStatus`, `rowMeta`,
 *   `placeThread`, `sortSection`, `shelfOpen`.
 * - `apps/desktop/src/state/thread.ts` — `idleSettled` and `shortAge`.
 *
 * The phone draws the desktop's one Threads list as one list per project, so
 * the project is a heading rather than a caption on the row, and the states
 * that the desktop spells in a chip (`Needs you`, `Working`) are the order
 * inside each project instead of sections of their own. Everything here is a
 * pure function of flags the caller resolves, so the screen holds no rule of
 * its own and `test/thread-list-rows.test.ts` holds each one down.
 */

// ---------------------------------------------------------------------------
// The one chip
// ---------------------------------------------------------------------------

/** What a row's one status chip says: the states worth words rather than an age. */
export type RowStatusKind = 'needs' | 'working' | 'waiting' | 'failed' | 'completed' | 'review';

/** The chip a row's first line ends with. */
export interface RowChip {
  kind: RowStatusKind;
  /** The chip's words: `Needs you`, `Working`, `Waiting`, `Failed`, `Done`, `Review`. */
  label: string;
  /** What the chip says on hover, when its words leave something out. */
  title?: string;
  /** The permission is an approval of a call, not a question the agent asked. */
  approval?: boolean;
}

/** What {@link rowStatus} reads of a row: the caller resolves each flag. */
export interface RowStatusRead {
  /** The permission it waits on: the oldest of its requests. */
  request?: { title: string; question?: { text: string } };
  /** A turn of its own runs. */
  running: boolean;
  /** Background work it handed out and still waits on. */
  waiting?: { label: string; title: string };
  /** Its last turn failed while the row was not open. */
  failed?: boolean;
  /** Its last turn finished while the row was not open, and it has not been opened since. */
  fresh?: boolean;
  /** The thread is listed as waiting for review. */
  review?: boolean;
}

/**
 * The one chip a row shows. One state at a time, in the order the reader needs
 * it: what it asks of you, then that it works, then that it waits on work it
 * handed out, then a failure, then a completion you have not seen, then a
 * review. Nothing when it is idle or settled: the row then shows how long ago
 * it moved, as it always has.
 */
export function rowStatus(read: RowStatusRead): RowChip | undefined {
  const request = read.request;
  if (request) {
    return {
      kind: 'needs',
      label: 'Needs you',
      title: request.question ? request.question.text : `Approval: ${request.title}`,
      approval: !request.question,
    };
  }
  if (read.running) return { kind: 'working', label: 'Working' };
  if (read.waiting) {
    const waiting = read.waiting;
    return {
      kind: 'waiting',
      label: 'Waiting',
      title: waiting.title ? `${waiting.label}: ${waiting.title}` : waiting.label,
    };
  }
  if (read.failed) return { kind: 'failed', label: 'Failed', title: 'Its last turn failed' };
  if (read.fresh) {
    return { kind: 'completed', label: 'Done', title: 'It finished while you were elsewhere' };
  }
  if (read.review) return { kind: 'review', label: 'Review', title: 'It waits for your review' };
  return undefined;
}

// ---------------------------------------------------------------------------
// The quiet line under the title
// ---------------------------------------------------------------------------

/** What a row has besides its title and its chip, for {@link rowMeta}. */
export interface RowMetaRead {
  /** It works in a worktree, so it has a branch to name. */
  branch?: boolean;
  /** It is drawn out of its project's list (Pinned, Settled), so it names the project it is from. */
  project?: boolean;
  /** It is a delegate a search found, drawn on its own: it names the thread that started it. */
  parent?: boolean;
  /** Delegates are folded under it, and the line carries their count. */
  delegates?: boolean;
}

/**
 * Whether a row draws its second, quiet line. The desktop's `rowMeta` opens a
 * third line for a branch, a pull request or a stack of delegates; the phone
 * has room for two lines and keeps the count in the second one, because the
 * chip or the age holds the trailing slot of the first.
 *
 * A line is never opened for a diff alone, where it would make one card in a
 * column a line taller than the rest; the phone does not read a row's diff yet.
 */
export function rowMeta(read: RowMetaRead): boolean {
  return !!(read.branch || read.project || read.parent || read.delegates);
}

// ---------------------------------------------------------------------------
// Where a row is drawn
// ---------------------------------------------------------------------------

/** The parts of the list a row can be drawn in. */
export type RowPlacement = 'pinned' | 'project' | 'settled';

/** What {@link placeRow} reads of one thread. */
export interface RowPlacementRead {
  /** The user (or the engine) pinned it. */
  pinned: boolean;
  /** The user (or the engine) settled it: its status is done. */
  settled: boolean;
  /** Untouched long enough to count as settled without being marked. */
  aged: boolean;
  /** A permission or question waits on the user. */
  needs: boolean;
  working: boolean;
  /** Just finished, not seen yet. */
  fresh: boolean;
}

/**
 * Where a thread is drawn: Pinned on top, under its own project, or behind the
 * Settled row at the foot.
 *
 * A settled thread never sits under Pinned, whatever it was pinned as (the pin
 * returns when it is unsettled), and a thread that needs you or works stays out
 * of the shelf that would hide it. Pinned wins over what works, so a pinned
 * thread stays where the user put it and says what it is doing in its chip,
 * rather than being drawn twice.
 */
export function placeRow(read: RowPlacementRead): RowPlacement {
  const busy = read.needs || read.working;
  if (read.settled && !busy && !read.fresh) return 'settled';
  if (read.pinned) return 'pinned';
  if (read.aged && !busy && !read.fresh) return 'settled';
  return 'project';
}

/** Settled is shut until the user opens it, as on the desktop. */
export const SETTLED_DEFAULT_OPEN = false;

/**
 * Whether the Settled row at the foot of the list is open. A search shows every
 * match, the shelf too; the stored value is the user's choice, and `undefined`
 * (never chosen) takes the shelf's default.
 */
export function settledOpen(
  stored: boolean | undefined,
  options: { searching?: boolean } = {},
): boolean {
  return !!options.searching || (stored ?? SETTLED_DEFAULT_OPEN);
}

// ---------------------------------------------------------------------------
// Order inside a list
// ---------------------------------------------------------------------------

/**
 * What a list's own order reads of one thread: marks the app already keeps,
 * never a running clock or a streamed chunk, so the order cannot change under
 * a reader's finger.
 */
export interface OrderKey {
  /** When the user last sent it work: its running turn's start, else the last thing recorded. */
  sentAt?: number;
  /** When the request that waits on the user reached the app. */
  askedAt?: number;
  /** When it last came back to the user: a finish or failure mark, else its last update. */
  backAt: number;
  /** A finish or failure the user has not seen yet. */
  unseen?: boolean;
  /** A turn of its own runs. */
  running?: boolean;
  /** An approval or a question waits on the user. */
  needs?: boolean;
}

/** The three runs a list keeps, in the order the reader needs them. */
export type RowGroup = 'needs' | 'running' | 'rest';

/** The run a row belongs to: what it asks of you, then what works, then the rest. */
export function rowGroup(key: OrderKey): RowGroup {
  if (key.needs) return 'needs';
  if (key.running) return 'running';
  return 'rest';
}

const GROUPS: readonly RowGroup[] = ['needs', 'running', 'rest'];

/**
 * The order two rows of one list keep: what needs you before what works before
 * the rest, the request that waited longest first, the thread the user sent
 * work to last first, and otherwise what came back to the user last, with what
 * they have not seen ahead of it.
 */
export function compareRows(a: OrderKey, b: OrderKey): number {
  const group = GROUPS.indexOf(rowGroup(a)) - GROUPS.indexOf(rowGroup(b));
  if (group !== 0) return group;
  switch (rowGroup(a)) {
    case 'needs':
      return (a.askedAt ?? a.backAt) - (b.askedAt ?? b.backAt);
    case 'running':
      return (b.sentAt ?? b.backAt) - (a.sentAt ?? a.backAt);
    default:
      // What came back unseen leads, and stays at the top until it is opened.
      return Number(!!b.unseen) - Number(!!a.unseen) || b.backAt - a.backAt;
  }
}

/**
 * A list's rows in its own order. `Array.sort` is stable here, so rows the key
 * cannot tell apart keep the order they came in, which is what the host listed
 * them in.
 */
export function sortRows<T>(items: readonly T[], key: (item: T) => OrderKey): T[] {
  const keyed = items.map((item) => ({ item, at: key(item) }));
  keyed.sort((a, b) => compareRows(a.at, b.at));
  return keyed.map((row) => row.item);
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

/** Three days untouched counts as settled, as on the desktop (`SETTLE_AFTER_MS`). */
export const SETTLE_AFTER_MS = 3 * 86_400_000;

/** Whether a thread untouched since `at` counts as settled without being marked. */
export function idleSettled(at: number | undefined, now: number): boolean {
  return at !== undefined && at > 0 && now - at >= SETTLE_AFTER_MS;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The short age a row's first line holds: `now`, `4m`, `3h`, `2d`, then a date
 * (`apps/desktop/src/state/thread.ts` `shortAge`). Short enough to sit at the
 * edge of a row beside a chip, where `12 min. ago` would not.
 */
export function shortAge(at: number, now: number): string {
  if (!at) return '';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  const date = new Date(at);
  return `${MONTHS[date.getMonth()] ?? ''} ${date.getDate()}`;
}
