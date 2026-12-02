/**
 * A row's chip, whether it draws its quiet second line, which part of the list
 * it is drawn in, and the order a list keeps — the desktop sidebar's rules,
 * ported.
 *
 * Source: `apps/desktop/src/state/sidebarRows.ts` (`rowStatus`, `rowMeta`,
 * `placeThread`, `sortSection`, `shelfOpen`) and
 * `apps/desktop/src/state/thread.ts` (`idleSettled`, `shortAge`).
 */
import { describe, expect, it } from 'vitest';

import {
  type OrderKey,
  type RowPlacementRead,
  compareRows,
  idleSettled,
  placeRow,
  rowGroup,
  rowMeta,
  rowStatus,
  settledOpen,
  shortAge,
  sortRows,
} from '@/features/thread-list/rows';

describe('the one chip', () => {
  it('says what asks the user before what the thread is doing', () => {
    const asked = rowStatus({ request: { title: 'bash' }, running: true, failed: true });
    expect(asked).toMatchObject({ kind: 'needs', label: 'Needs you', approval: true });
    expect(asked?.title).toBe('Approval: bash');
  });

  it('titles a question with what it asked, not an approval', () => {
    const asked = rowStatus({
      request: { title: 'pick', question: { text: 'Which one?' } },
      running: false,
    });
    expect(asked).toMatchObject({ kind: 'needs', approval: false });
    expect(asked?.title).toBe('Which one?');
  });

  it('takes the first state in the order the reader needs it', () => {
    expect(
      rowStatus({ running: true, waiting: { label: 'delegates', title: 'two' } }),
    ).toMatchObject({ kind: 'working', label: 'Working' });
    expect(
      rowStatus({ running: false, waiting: { label: 'delegates', title: 'two' } }),
    ).toMatchObject({ kind: 'waiting', label: 'Waiting', title: 'delegates: two' });
    expect(rowStatus({ running: false, failed: true })).toMatchObject({
      kind: 'failed',
      label: 'Failed',
    });
    expect(rowStatus({ running: false, fresh: true })).toMatchObject({
      kind: 'completed',
      label: 'Done',
    });
    expect(rowStatus({ running: false, review: true })).toMatchObject({
      kind: 'review',
      label: 'Review',
    });
  });

  it('says nothing for an idle thread, which shows its age instead', () => {
    expect(rowStatus({ running: false })).toBeUndefined();
  });
});

describe('the quiet line under the title', () => {
  it('is drawn for a branch, a project or a delegate count', () => {
    expect(rowMeta({ branch: true })).toBe(true);
    expect(rowMeta({ project: true })).toBe(true);
    expect(rowMeta({ parent: true })).toBe(true);
    expect(rowMeta({ delegates: true })).toBe(true);
  });

  it('is left out for a row with nothing beside its title', () => {
    expect(rowMeta({})).toBe(false);
    expect(rowMeta({ project: false, delegates: false })).toBe(false);
  });
});

function placement(overrides: Partial<RowPlacementRead> = {}): RowPlacementRead {
  return {
    pinned: false,
    settled: false,
    aged: false,
    needs: false,
    working: false,
    fresh: false,
    ...overrides,
  };
}

describe('where a thread is drawn', () => {
  it('puts Pinned on top, over what works and what asks you', () => {
    expect(placeRow(placement({ pinned: true, needs: true }))).toBe('pinned');
    expect(placeRow(placement({ pinned: true, working: true }))).toBe('pinned');
  });

  it('keeps a settled thread out of Pinned until it is unsettled', () => {
    expect(placeRow(placement({ pinned: true, settled: true }))).toBe('settled');
  });

  it('draws everything else under its project', () => {
    expect(placeRow(placement())).toBe('project');
    expect(placeRow(placement({ needs: true }))).toBe('project');
    expect(placeRow(placement({ working: true }))).toBe('project');
  });

  it('keeps a thread that needs you or works out of the Settled shelf', () => {
    expect(placeRow(placement({ settled: true, working: true }))).toBe('project');
    expect(placeRow(placement({ aged: true, needs: true }))).toBe('project');
    // A finish the user has not seen stays in the list, not in the shelf.
    expect(placeRow(placement({ settled: true, fresh: true }))).toBe('project');
  });

  it('shelves a thread the user settled, or one untouched long enough', () => {
    expect(placeRow(placement({ settled: true }))).toBe('settled');
    expect(placeRow(placement({ aged: true }))).toBe('settled');
  });
});

describe('the Settled shelf', () => {
  it('stays shut until the user opens it, and opens during a search', () => {
    expect(settledOpen(undefined)).toBe(false);
    expect(settledOpen(true)).toBe(true);
    expect(settledOpen(false)).toBe(false);
    expect(settledOpen(undefined, { searching: true })).toBe(true);
  });
});

describe('the order inside a list', () => {
  it('reads the run a row belongs to: what needs you, what works, the rest', () => {
    expect(rowGroup({ backAt: 0, needs: true })).toBe('needs');
    expect(rowGroup({ backAt: 0, running: true })).toBe('running');
    expect(rowGroup({ backAt: 0 })).toBe('rest');
  });

  it('puts what asks you before what works before the rest', () => {
    const keyed: Record<string, OrderKey> = {
      idle: { backAt: 100 },
      working: { backAt: 1, running: true, sentAt: 50 },
      needs: { backAt: 1, needs: true, askedAt: 5 },
    };
    const order = sortRows(['idle', 'working', 'needs'], (id) => keyed[id]!);
    expect(order).toEqual(['needs', 'working', 'idle']);
  });

  it('puts the request that waited longest first, and the newest work first', () => {
    const asked = [
      { id: 'later', at: 20 },
      { id: 'older', at: 10 },
    ];
    expect(
      sortRows(asked, (row) => ({ backAt: 0, needs: true, askedAt: row.at })).map((row) => row.id),
    ).toEqual(['older', 'later']);
    expect(
      sortRows(asked, (row) => ({ backAt: 0, running: true, sentAt: row.at })).map((row) => row.id),
    ).toEqual(['later', 'older']);
  });

  it('leads the rest with what came back unseen, then the newest', () => {
    const rows = [
      { id: 'seen-new', at: 30, unseen: false },
      { id: 'seen-old', at: 10, unseen: false },
      { id: 'unseen-old', at: 5, unseen: true },
    ];
    expect(
      sortRows(rows, (row) => ({ backAt: row.at, unseen: row.unseen })).map((row) => row.id),
    ).toEqual(['unseen-old', 'seen-new', 'seen-old']);
  });

  it('keeps the order it was given for rows the key cannot tell apart', () => {
    const rows = [{ id: 'a', at: 10 }, { id: 'b', at: 10 }, { id: 'c', at: 10 }];
    expect(sortRows(rows, (row) => ({ backAt: row.at })).map((row) => row.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(compareRows({ backAt: 10 }, { backAt: 10 })).toBe(0);
  });
});

describe('time', () => {
  const NOW = Date.parse('2026-08-22T12:00:00Z');

  it('counts a thread untouched for three days as settled', () => {
    expect(idleSettled(undefined, NOW)).toBe(false);
    expect(idleSettled(NOW - 2 * 86_400_000, NOW)).toBe(false);
    expect(idleSettled(NOW - 3 * 86_400_000, NOW)).toBe(true);
  });

  it('reads a short age for the edge of a row', () => {
    expect(shortAge(0, NOW)).toBe('');
    expect(shortAge(NOW - 10_000, NOW)).toBe('now');
    expect(shortAge(NOW - 4 * 60_000, NOW)).toBe('4m');
    expect(shortAge(NOW - 3 * 3_600_000, NOW)).toBe('3h');
    expect(shortAge(NOW - 2 * 86_400_000, NOW)).toBe('2d');
    expect(shortAge(Date.parse('2026-08-02T12:00:00Z'), NOW)).toBe('Aug 2');
  });
});
