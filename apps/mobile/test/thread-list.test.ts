/**
 * The home list's pure half: what a row says, which project list it lands in,
 * the order that list keeps, the delegates folded under a parent row, what the
 * list draws when the Settled row is shut, the search, and the relative ages
 * (the desktop's own wording, so the phone and the Mac agree about a thread's
 * age).
 */
import { describe, expect, it } from 'vitest';

import {
  activityTime,
  buildThreadList,
  delegateSummary,
  foldDelegates,
  listSections,
  liveThreadIds,
  matchesThread,
  mergeThreads,
  relativeAge,
  rowPlacement,
  savedAsThread,
  searchThreadList,
  threadChip,
  threadListCount,
  threadListRows,
  threadRow,
  threadTitle,
  type RowSection,
  type ThreadRow,
} from '@/features/thread-list/thread-list';
import type { SavedThread, ThreadInfo } from '@/remote/protocol';

const NOW = Date.parse('2026-08-22T12:00:00Z');

function thread(overrides: Partial<ThreadInfo> = {}): ThreadInfo {
  return {
    threadId: 'thread-1',
    registrationEpoch: 3,
    title: 'Fix the parser',
    workspace: '/Users/dev/parser',
    model: 'gpt-5.5',
    activity: 'idle',
    attention: { approval: false, question: false },
    health: 'live',
    ...overrides,
  };
}

function row(overrides: Partial<ThreadInfo> = {}, marks = {}): ThreadRow {
  return threadRow(thread(overrides), NOW, marks);
}

/** A delegate row: one whose host named the thread that started it. */
function delegate(overrides: Partial<ThreadInfo>, parentThreadId: string): ThreadRow {
  return threadRow(
    thread({ ...overrides, parent: { threadId: parentThreadId, relationship: 'delegate' } }),
    NOW,
  );
}

function minutesAgo(minutes: number): string {
  return new Date(NOW - minutes * 60_000).toISOString();
}

function daysAgo(days: number): string {
  return new Date(NOW - days * 86_400_000).toISOString();
}

/** The ids one section draws, in order. */
function ids(section: RowSection): string[] {
  return section.items.map((item) => item.row.thread.threadId);
}

describe('titles and times', () => {
  it('falls back to a placeholder for an untitled thread', () => {
    expect(threadTitle(thread({ title: '  ' }))).toBe('Untitled thread');
    expect(threadTitle(thread({ title: ' Ship it ' }))).toBe('Ship it');
  });

  it('parses a timestamp, and gives 0 for a missing or unparseable one', () => {
    expect(activityTime('2026-08-22T11:00:00Z')).toBe(Date.parse('2026-08-22T11:00:00Z'));
    expect(activityTime(undefined)).toBe(0);
    expect(activityTime('not a date')).toBe(0);
  });

  it('reads ages the way the desktop does', () => {
    expect(relativeAge(0, NOW)).toBe('');
    expect(relativeAge(NOW - 10_000, NOW)).toBe('now');
    expect(relativeAge(NOW - 12 * 60_000, NOW)).toBe('12 min. ago');
    expect(relativeAge(NOW - 3 * 3_600_000, NOW)).toBe('3 h ago');
    expect(relativeAge(NOW - 2 * 86_400_000, NOW)).toBe('2 d ago');
    expect(relativeAge(Date.parse('2026-08-02T12:00:00Z'), NOW)).toBe('Aug 2');
  });
});

describe('chips', () => {
  it('says Needs you for a pending approval or question, even while the turn runs', () => {
    expect(
      threadChip(thread({ activity: 'running', attention: { approval: true, question: false } })),
    ).toMatchObject({ kind: 'needs', label: 'Needs you' });
    expect(threadChip(thread({ activity: 'awaiting_question' }))).toMatchObject({
      kind: 'needs',
      label: 'Needs you',
    });
  });

  it('says Working while a live turn runs, and nothing for an idle thread', () => {
    expect(threadChip(thread({ activity: 'running' }))).toMatchObject({
      kind: 'working',
      label: 'Working',
    });
    expect(threadChip(thread({ activity: 'idle' }))).toBeUndefined();
    // An activity this client does not know is not work.
    expect(threadChip(thread({ activity: 'unknown' }))).toBeUndefined();
  });

  it('says Failed for a terminal that stopped answering, even if it last said running', () => {
    expect(threadChip(thread({ health: 'unresponsive' }))).toMatchObject({ kind: 'failed' });
    expect(threadChip(thread({ activity: 'running', health: 'unresponsive' }))).toMatchObject({
      kind: 'failed',
    });
    // What needs the user still wins over a dead terminal: it is the action.
    expect(
      threadChip(thread({ attention: { approval: true, question: false }, health: 'unresponsive' })),
    ).toMatchObject({ kind: 'needs' });
  });
});

describe('rows', () => {
  it('carries the project, the chip, the short age and whether the owner went away', () => {
    const held = row({
      workspace: '/Users/dev/parser/',
      activity: 'running',
      lastActiveAt: minutesAgo(5),
    });
    expect(held.project).toBe('parser');
    expect(held.projectPath).toBe('/Users/dev/parser/');
    expect(held.chip).toMatchObject({ kind: 'working' });
    expect(held.age).toBe('5m');
    expect(held.ownerAway).toBe(false);
    expect(held.updatedAt).toBe(NOW - 5 * 60_000);
  });

  it('leaves the chip off an idle row, which shows its age alone', () => {
    const held = row({ lastActiveAt: minutesAgo(12) });
    expect(held.chip).toBeUndefined();
    expect(held.age).toBe('12m');
  });

  it('names no project for a thread the host gave no folder', () => {
    expect(row({ workspace: undefined }).project).toBe('');
  });

  it('pins and settles nothing until the host sends those marks', () => {
    const held = row();
    expect(held.pinned).toBe(false);
    expect(held.settled).toBe(false);
    expect(held.branch).toBeUndefined();
    expect(held.delegates).toEqual([]);
    expect(held.parentThreadId).toBeUndefined();
  });

  it('takes the parent the host sent, but only for a delegate', () => {
    const parent = { threadId: 'parent', relationship: 'delegate' } as const;
    expect(threadRow(thread({ parent }), NOW).parentThreadId).toBe('parent');
    // A fork and a side chat are the user's own threads, and keep a row; a
    // relationship this client does not know is not one it can nest.
    for (const relationship of ['fork', 'side_chat', 'unknown'] as const) {
      const held = threadRow(thread({ parent: { ...parent, relationship } }), NOW);
      expect(held.parentThreadId).toBeUndefined();
    }
  });

  it('draws a pinned thread above every project, and a settled one behind the shelf', () => {
    expect(rowPlacement({ ...row(), pinned: true }, NOW)).toBe('pinned');
    expect(rowPlacement({ ...row(), settled: true }, NOW)).toBe('settled');
    expect(rowPlacement(row({ lastActiveAt: daysAgo(4) }), NOW)).toBe('settled');
    expect(rowPlacement(row({ lastActiveAt: minutesAgo(1) }), NOW)).toBe('project');
  });
});

describe('one list per project', () => {
  it('names each list by its folder, and puts the most urgent one on top', () => {
    const list = buildThreadList(
      [
        row({ threadId: 'a', workspace: '/Users/dev/alpha', lastActiveAt: minutesAgo(90) }),
        row({ threadId: 'b', workspace: '/Users/dev/beta', lastActiveAt: minutesAgo(2) }),
        row({ threadId: 'c', workspace: '/Users/dev/alpha', lastActiveAt: minutesAgo(30) }),
      ],
      NOW,
    );
    expect(list.projects.map((project) => project.label)).toEqual(['beta', 'alpha']);
    // A project keeps its own order: the newest row of alpha leads the list.
    expect(list.projects[1]?.rows.map((entry) => entry.thread.threadId)).toEqual(['c', 'a']);
  });

  it('orders a project by what needs you, then what works, then the newest', () => {
    const list = buildThreadList(
      [
        row({ threadId: 'idle-old', lastActiveAt: minutesAgo(90) }),
        row({ threadId: 'idle-new', lastActiveAt: minutesAgo(1) }),
        row({ threadId: 'working', activity: 'running', lastActiveAt: minutesAgo(30) }),
        row({
          threadId: 'needs',
          attention: { approval: true, question: false },
          lastActiveAt: minutesAgo(60),
        }),
      ],
      NOW,
    );
    expect(list.projects).toHaveLength(1);
    expect(list.projects[0]?.rows.map((entry) => entry.thread.threadId)).toEqual([
      'needs',
      'working',
      'idle-new',
      'idle-old',
    ]);
    expect(list.projects[0]).toMatchObject({ label: 'parser', needs: true, running: true });
  });

  it('keeps threads without a folder in one unnamed list, after the named ones', () => {
    const list = buildThreadList(
      [
        row({ threadId: 'a', workspace: undefined, lastActiveAt: minutesAgo(1) }),
        row({ threadId: 'b', workspace: '/Users/dev/beta', lastActiveAt: minutesAgo(90) }),
        row({ threadId: 'c', workspace: undefined, lastActiveAt: minutesAgo(45) }),
      ],
      NOW,
    );
    expect(list.projects.map((project) => project.label)).toEqual(['beta', 'No project']);
    expect(list.projects[1]?.rows.map((entry) => entry.thread.threadId)).toEqual(['a', 'c']);
  });

  it('draws a pinned thread on top and the settled ones behind the shelf', () => {
    const list = buildThreadList(
      [
        { ...row({ threadId: 'pinned', lastActiveAt: minutesAgo(20) }), pinned: true },
        row({ threadId: 'fresh', lastActiveAt: minutesAgo(5) }),
        row({ threadId: 'old', lastActiveAt: daysAgo(4) }),
      ],
      NOW,
    );
    expect(list.pinned.map((entry) => entry.thread.threadId)).toEqual(['pinned']);
    expect(list.settled.map((entry) => entry.thread.threadId)).toEqual(['old']);
    expect(list.projects[0]?.rows.map((entry) => entry.thread.threadId)).toEqual(['fresh']);
    expect(threadListCount(list)).toBe(3);
  });

  it('draws an empty list for no thread at all', () => {
    expect(buildThreadList([], NOW)).toEqual({ pinned: [], projects: [], settled: [] });
    expect(threadListCount(buildThreadList([], NOW))).toBe(0);
  });
});

describe('the sections the screen draws', () => {
  const list = buildThreadList(
    [
      { ...row({ threadId: 'pinned', lastActiveAt: minutesAgo(20) }), pinned: true },
      row({ threadId: 'a', workspace: '/Users/dev/alpha', lastActiveAt: minutesAgo(2) }),
      row({ threadId: 'b', workspace: '/Users/dev/beta', lastActiveAt: minutesAgo(5) }),
      row({ threadId: 'old', workspace: '/Users/dev/alpha', lastActiveAt: daysAgo(4) }),
    ],
    NOW,
  );

  it('draws Pinned, then a list per project, then the Settled row', () => {
    const sections = listSections(list);
    expect(sections.map((section) => section.label)).toEqual(['Pinned', 'alpha', 'beta', 'Settled']);
    expect(sections.map((section) => section.kind)).toEqual([
      'pinned',
      'project',
      'project',
      'settled',
    ]);
    // A pinned row is drawn out of its project's list, so it names the project.
    expect(sections[0]?.items[0]).toMatchObject({ depth: 0, showProject: true });
    expect(sections[2]?.items.map((item) => item.row.thread.threadId)).toEqual(['b']);
  });

  it('draws the Settled row shut, and its threads once the user opens it', () => {
    const shut = listSections(list);
    expect(shut[3]).toMatchObject({ shelf: true, open: false, count: 1, items: [] });
    expect(shut.flatMap((section) => section.items)).toHaveLength(3);

    const open = listSections(list, { settledOpen: true });
    expect(open[3]).toMatchObject({ open: true });
    expect(open[3]?.items.map((item) => item.row.thread.threadId)).toEqual(['old']);
    expect(open[3]?.items[0]?.showProject).toBe(true);
  });

  it('opens the shelf while a search runs, and draws no section with no row', () => {
    const searching = listSections(list, { searching: true });
    expect(searching[3]?.open).toBe(true);
    expect(listSections(buildThreadList([], NOW))).toEqual([]);
  });

  it('folds a project the user collapsed, and opens it again while a search runs', () => {
    const folded = listSections(list, { collapsed: new Set(['/Users/dev/alpha']) });
    expect(folded[1]).toMatchObject({
      label: 'alpha',
      open: false,
      count: 1,
      items: [],
      path: '/Users/dev/alpha',
    });
    expect(folded[2]).toMatchObject({ label: 'beta', open: true });

    const searching = listSections(list, {
      collapsed: new Set(['/Users/dev/alpha']),
      searching: true,
    });
    expect(searching[1]?.open).toBe(true);
    expect(searching[1]?.items).toHaveLength(1);
  });

  it('says on a project heading what asks the user, and what works', () => {
    const busy = buildThreadList(
      [
        row({ threadId: 'needs', attention: { approval: true, question: false } }),
        row({ threadId: 'working', activity: 'running' }),
        row({ threadId: 'quiet', workspace: '/Users/dev/quiet' }),
      ],
      NOW,
    );
    const [project, quiet] = listSections(busy);
    expect(project).toMatchObject({ needs: true, running: true, count: 2 });
    expect(quiet).toMatchObject({ needs: false, running: false });
  });

  it('wears a project heading only when another list sits beside it', () => {
    const lone = buildThreadList([row({ threadId: 'a', workspace: '/Users/dev/alpha' })], NOW);
    expect(listSections(lone)).toMatchObject([{ kind: 'project', label: 'alpha', heading: false }]);

    // Two projects name each other, and the shelf names itself.
    const two = buildThreadList(
      [
        row({ threadId: 'a', workspace: '/Users/dev/alpha' }),
        row({ threadId: 'b', workspace: '/Users/dev/beta' }),
      ],
      NOW,
    );
    expect(listSections(two).map((section) => section.heading)).toEqual([true, true]);

    const withShelf = buildThreadList(
      [
        row({ threadId: 'a', workspace: '/Users/dev/alpha' }),
        row({ threadId: 'old', workspace: '/Users/dev/alpha', lastActiveAt: daysAgo(4) }),
      ],
      NOW,
    );
    expect(listSections(withShelf).map((section) => section.heading)).toEqual([true, true]);
    // Pinned always says what it is.
    expect(
      listSections(buildThreadList([{ ...row({ threadId: 'p' }), pinned: true }], NOW))[0],
    ).toMatchObject({ kind: 'pinned', heading: true, label: 'Pinned' });
  });
});

describe('delegates', () => {
  it('folds a delegate under its parent instead of drawing a row of its own', () => {
    const parent = row({ threadId: 'parent' });
    const child = delegate({ threadId: 'child' }, 'parent');
    const folded = foldDelegates([parent, child]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.delegates.map((entry) => entry.thread.threadId)).toEqual(['child']);
    const list = buildThreadList([parent, child], NOW);
    expect(threadListCount(list)).toBe(2);
    expect(list.projects[0]?.rows).toHaveLength(1);
  });

  it('counts what the delegates are doing, at every depth', () => {
    const parent = row({ threadId: 'parent' });
    const working = delegate({ threadId: 'working', activity: 'running' }, 'parent');
    const asked = delegate(
      { threadId: 'asked', attention: { approval: true, question: false } },
      'parent',
    );
    const under = delegate({ threadId: 'under' }, 'working');
    const folded = foldDelegates([parent, working, asked, under]);
    const summary = delegateSummary(folded[0]?.delegates ?? []);
    expect(summary).toEqual({ total: 3, running: 1, needs: 1 });
    expect(delegateSummary([])).toEqual({ total: 0, running: 0, needs: 0 });
  });

  it('keeps a row of its own for a delegate whose parent is not listed', () => {
    const orphan = delegate({ threadId: 'child' }, 'gone');
    expect(foldDelegates([orphan])).toHaveLength(1);
    expect(foldDelegates([orphan])[0]?.thread.threadId).toBe('child');
  });

  it('folds nothing a host named as a fork or a side chat', () => {
    const parent = row({ threadId: 'parent' });
    for (const relationship of ['fork', 'side_chat', 'unknown'] as const) {
      const child = threadRow(
        thread({ threadId: 'child', parent: { threadId: 'parent', relationship } }),
        NOW,
      );
      const list = buildThreadList([parent, child], NOW);
      expect(list.projects[0]?.rows.map((entry) => entry.thread.threadId)).toEqual([
        'parent',
        'child',
      ]);
    }
  });

  it('keeps a delegate the user pinned a row of its own, in Pinned', () => {
    const parent = row({ threadId: 'parent' });
    const pinned = { ...delegate({ threadId: 'child' }, 'parent'), pinned: true };
    const list = buildThreadList([parent, pinned], NOW);
    expect(list.pinned.map((entry) => entry.thread.threadId)).toEqual(['child']);
    expect(list.pinned[0]?.delegates).toEqual([]);
    expect(list.projects[0]?.rows.map((entry) => entry.thread.threadId)).toEqual(['parent']);
  });

  it('treats a thread that claims to be its own ancestor as a row of its own', () => {
    const self = { ...row({ threadId: 'self' }), parentThreadId: 'self' };
    expect(foldDelegates([self])[0]?.thread.threadId).toBe('self');
    const a = { ...row({ threadId: 'a' }), parentThreadId: 'b' };
    const b = { ...row({ threadId: 'b' }), parentThreadId: 'a' };
    expect(foldDelegates([a, b]).map((entry) => entry.thread.threadId)).toEqual(['a', 'b']);
  });

  it('lists a delegate under its parent once the count is tapped open', () => {
    const parent = row({ threadId: 'parent' });
    const child = delegate({ threadId: 'child' }, 'parent');
    const list = buildThreadList([parent, child], NOW);
    expect(listSections(list)[0]?.items.map((item) => item.depth)).toEqual([0]);
    const expanded = listSections(list, { expanded: new Set(['parent']) });
    expect(expanded[0]?.items.map((item) => [item.row.thread.threadId, item.depth])).toEqual([
      ['parent', 0],
      ['child', 1],
    ]);
  });

  it('lists a delegate a search found on its own, saying which thread started it', () => {
    const parent = row({ threadId: 'parent', title: 'Rework the sidebar' });
    const child = delegate({ threadId: 'child', title: 'Rewrite the rows' }, 'parent');
    const list = buildThreadList([parent, child], NOW);
    const found = searchThreadList(list, NOW, 'rewrite');
    const rows = threadListRows(found);
    expect(rows.map((entry) => entry.thread.threadId)).toEqual(['child']);
    expect(rows[0]?.parentTitle).toBe('Rework the sidebar');
  });

  it('finds a folded delegate by the title of the thread that started it', () => {
    const parent = row({ threadId: 'parent', title: 'Rework the sidebar' });
    const child = delegate({ threadId: 'child', title: 'Rewrite the rows' }, 'parent');
    const list = buildThreadList([parent, child], NOW);
    const rows = threadListRows(searchThreadList(list, NOW, 'sidebar'));
    expect(rows.map((entry) => entry.thread.threadId)).toEqual(['parent', 'child']);
  });
});

describe('search', () => {
  const parser = row({
    threadId: 'a',
    title: 'Fix the parser',
    workspace: '/Users/dev/parser',
    model: 'gpt-5.5',
    activity: 'running',
    lastActiveAt: minutesAgo(1),
  });
  const release = row({
    threadId: 'b',
    title: 'Ship the release',
    workspace: '/Users/dev/release',
    model: 'claude-sonnet-5',
    lastActiveAt: minutesAgo(30),
  });
  const list = buildThreadList([parser, release], NOW);

  it('matches the title, folder, model and chip, ignoring case', () => {
    expect(matchesThread(parser, 'parser')).toBe(true);
    expect(matchesThread(parser, 'WORKING')).toBe(true);
    expect(matchesThread(release, 'release')).toBe(true);
    expect(matchesThread(release, 'sonnet')).toBe(true);
    expect(matchesThread(release, 'parser')).toBe(false);
  });

  it('requires every word, so a folder and a word from the title narrow together', () => {
    expect(matchesThread(parser, 'parser fix')).toBe(true);
    expect(matchesThread(parser, 'parser ship')).toBe(false);
  });

  it('keeps only matching rows and the projects they are in', () => {
    const found = searchThreadList(list, NOW, 'release');
    expect(found.projects.map((project) => project.label)).toEqual(['release']);
    expect(threadListRows(found).map((entry) => entry.thread.threadId)).toEqual(['b']);
    expect(threadListCount(found)).toBe(1);
  });

  it('returns the list unchanged for an empty or blank query', () => {
    expect(searchThreadList(list, NOW, '')).toBe(list);
    expect(searchThreadList(list, NOW, '   ')).toBe(list);
  });

  it('has nothing to show for a query no row answers', () => {
    expect(threadListCount(searchThreadList(list, NOW, 'kubernetes'))).toBe(0);
  });

  it('finds a settled thread too, which the shelf would have hidden', () => {
    const old = row({ threadId: 'old', title: 'Archive the logs', lastActiveAt: daysAgo(5) });
    const settledList = buildThreadList([old], NOW);
    expect(listSections(settledList)[0]?.items).toEqual([]);
    expect(
      listSections(searchThreadList(settledList, NOW, 'archive'), { searching: true })[0]?.items,
    ).toHaveLength(1);
  });
});

describe('saved threads', () => {
  function saved(overrides: Partial<SavedThread> = {}): SavedThread {
    return {
      threadId: 'saved-1',
      title: 'Older work',
      workspace: '/Users/dev/parser',
      updatedAt: minutesAgo(30),
      messageCount: 4,
      state: 'saved',
      ...overrides,
    };
  }

  it('reads a saved thread as an idle row waiting to be opened', () => {
    const savedRow = threadRow(savedAsThread(saved()), NOW);
    expect(savedRow.title).toBe('Older work');
    expect(savedRow.chip).toBeUndefined();
    expect(savedRow.project).toBe('parser');
  });

  it('lists a thread started through another connection before it is shared live', () => {
    const external = saved({ threadId: 'external', title: 'ChatGPT project review' });
    const rows = mergeThreads([], [external]).map((entry) => threadRow(entry, NOW));
    const sections = listSections(buildThreadList(rows, NOW));
    expect(sections[0]?.items[0]?.row.title).toBe('ChatGPT project review');
  });

  it('keeps shared filing and order separate from the workspace of live and saved threads', () => {
    const folder = { key: 'folder-a', label: 'Launch', order: 0, position: 2 };
    const merged = mergeThreads([thread({ threadId: 'live', workspace: '/a' })], [
      saved({ threadId: 'live', sidebarFolder: folder }),
      saved({ sidebarFolder: { ...folder, position: 1 } }),
    ]);
    const list = buildThreadList(merged.map((item) => threadRow(item, NOW)), NOW);
    expect(list.projects[0]?.rows.map((r) => r.projectPath)).toEqual(['/Users/dev/parser', '/a']);
    const section = listSections(list)[0]!;
    expect(section.heading).toBe(true);
    expect(section.label).toBe('Launch');
    expect(section.path).toBeUndefined();
  });

  it('lets live state win for a thread that is both shared and saved', () => {
    const live = thread({ threadId: 'shared', activity: 'running', lastActiveAt: minutesAgo(1) });
    const merged = mergeThreads([live], [saved({ threadId: 'shared' }), saved()]);
    expect(merged).toHaveLength(2);
    expect(threadRow(merged[0]!, NOW).chip).toMatchObject({ kind: 'working' });
    expect(liveThreadIds([live]).has('shared')).toBe(true);
  });
});
