/**
 * The changes sheet's pure half: how a `changes` answer reads, and how a
 * unified diff is drawn. The file header of a diff must not be painted as a
 * one-line change, and an unavailable workspace must not read as "clean".
 */
import { describe, expect, it } from 'vitest';

import {
  changesSummary,
  changesView,
  diffLines,
  fileLabel,
  statusMark,
  visibleDiffLines,
} from '@/features/thread/changes';
import type { ChangedFile, ThreadChanges } from '@/remote/protocol';

function file(overrides: Partial<ChangedFile> = {}): ChangedFile {
  return {
    path: 'src/watch.rs',
    status: 'modified',
    additions: 2,
    deletions: 1,
    binary: false,
    diff: '',
    diffTruncated: false,
    ...overrides,
  };
}

function changes(overrides: Partial<ThreadChanges> = {}): ThreadChanges {
  return {
    capturedAt: '2026-07-14T09:41:03Z',
    workspace: '/Users/example/projects/rustcode',
    available: true,
    files: [file()],
    omittedFiles: 0,
    ...overrides,
  };
}

describe('file marks and counts', () => {
  it('gives each status one letter, and a dot for one it does not know', () => {
    expect(statusMark('modified')).toBe('M');
    expect(statusMark('added')).toBe('A');
    expect(statusMark('deleted')).toBe('D');
    expect(statusMark('renamed')).toBe('R');
    expect(statusMark('untracked')).toBe('?');
    expect(statusMark('conflicted')).toBe('!');
    expect(statusMark('unknown')).toBe('·');
  });

  it('sums the counted lines and pluralises the file count', () => {
    expect(changesSummary([])).toBe('No changes');
    expect(changesSummary([file()])).toBe('1 file · +2 −1');
    expect(
      changesSummary([file(), file({ path: 'b.rs', additions: 3, deletions: 0 })]),
    ).toBe('2 files · +5 −1');
    expect(
      changesSummary([file({ additions: 0, deletions: 0, binary: true })]),
    ).toBe('1 file');
  });
});

describe('the changes view', () => {
  it('names the branch, the commit and how old the reading is', () => {
    const view = changesView(
      changes({ branch: 'feat/watch', head: '3cf8743' }),
      Date.parse('2026-07-14T09:43:03Z'),
    );
    expect(view.title).toBe('1 file · +2 −1');
    expect(view.detail).toBe('feat/watch · 3cf8743 · 2 min. ago');
    expect(view.files[0]).toMatchObject({ mark: 'M', counts: '+2 −1', truncated: false });
    expect(view.available).toBe(true);
    expect(view.empty).toBe(false);
  });

  it('leaves the age out when the host sent no capture time', () => {
    const view = changesView(
      changes({ capturedAt: '', branch: 'main' }),
      Date.parse('2026-07-14T09:43:03Z'),
    );
    expect(view.detail).toBe('main');
  });

  it('says where a renamed file came from', () => {
    const view = changesView(
      changes({ files: [file({ path: 'src/watch.rs', oldPath: 'src/poll.rs', status: 'renamed' })] }),
    );
    expect(view.files[0]?.mark).toBe('R');
    expect(fileLabel(view.files[0]!)).toBe('src/poll.rs → src/watch.rs');
    expect(fileLabel({ ...view.files[0]!, oldPath: undefined })).toBe('src/watch.rs');
  });

  it('keeps a binary file without inventing line counts', () => {
    const view = changesView(changes({ files: [file({ binary: true, additions: 0, deletions: 0 })] }));
    expect(view.files[0]?.counts).toBe('binary');
  });

  it('says a workspace could not be read instead of calling it clean', () => {
    const view = changesView(
      changes({ available: false, reason: 'the workspace is gone', files: [] }),
    );
    expect(view.title).toBe('Changes unavailable');
    expect(view.reason).toBe('the workspace is gone');
    expect(view.empty).toBe(false);
  });

  it('calls an available workspace with no files clean', () => {
    const view = changesView(changes({ files: [] }));
    expect(view.title).toBe('No changes');
    expect(view.empty).toBe(true);
  });

  it('keeps the files the host left out', () => {
    expect(changesView(changes({ omittedFiles: 4 })).omitted).toBe(4);
  });
});

describe('a unified diff', () => {
  const diff = [
    'diff --git a/src/watch.rs b/src/watch.rs',
    '--- a/src/watch.rs',
    '+++ b/src/watch.rs',
    '@@ -10,3 +10,4 @@ fn check() {',
    '     let due = store.due(now);',
    '-    poll(due);',
    '+    poll(due).await;',
    '+    store.save();',
    ' }',
    '',
  ].join('\n');

  it('paints only the lines inside a hunk as changes', () => {
    const lines = diffLines(diff);
    expect(lines.map((line) => line.kind)).toEqual([
      'meta',
      'meta',
      'meta',
      'hunk',
      'context',
      'delete',
      'add',
      'add',
      'context',
    ]);
    expect(lines.find((line) => line.kind === 'add')?.text).toBe('+    poll(due).await;');
  });

  it('starts meta and empty for an empty diff', () => {
    expect(diffLines('')).toEqual([]);
  });

  it('gives every line a stable key, even when two lines are equal', () => {
    const keys = diffLines('@@ -1 +1 @@\n+same\n+same').map((line) => line.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('drawing a long diff', () => {
  const lines = diffLines(['@@ -1 +1 @@', '+a', '+b', '+c', '+d'].join('\n'));

  it('draws up to the cap and says how many lines are left', () => {
    const { shown, hidden } = visibleDiffLines(lines, 3);
    expect(shown.map((line) => line.text)).toEqual(['@@ -1 +1 @@', '+a', '+b']);
    expect(hidden).toBe(2);
  });

  it('leaves nothing out when the diff fits', () => {
    expect(visibleDiffLines(lines, 400)).toMatchObject({ hidden: 0 });
    expect(visibleDiffLines(lines, 400).shown).toHaveLength(lines.length);
  });

  it('never draws a negative number of lines', () => {
    expect(visibleDiffLines(lines, -4)).toEqual({ shown: [], hidden: lines.length });
  });
});
