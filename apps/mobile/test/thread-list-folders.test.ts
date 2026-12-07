/**
 * Folder paths as the thread rows and the new-thread picker show them: the
 * last segment for a label, the breadcrumb the picker lets the user tap back
 * through, and a readable order for the folders it lists.
 */
import { describe, expect, it } from 'vitest';

import { breadcrumb, folderName, sortFolders } from '@/features/paths';

describe('folder names', () => {
  it('is the last segment, without a trailing slash', () => {
    expect(folderName('/Users/dev/parser')).toBe('parser');
    expect(folderName('/Users/dev/parser/')).toBe('parser');
    expect(folderName('/Users/dev/parser///')).toBe('parser');
  });

  it('is the root for the root, and empty when no folder is named', () => {
    expect(folderName('/')).toBe('/');
    expect(folderName(undefined)).toBe('');
    expect(folderName('')).toBe('');
  });
});

describe('breadcrumb', () => {
  it('splits an absolute path from the root down', () => {
    expect(breadcrumb('/Users/dev/parser')).toEqual([
      { name: '/', path: '/' },
      { name: 'Users', path: '/Users' },
      { name: 'dev', path: '/Users/dev' },
      { name: 'parser', path: '/Users/dev/parser' },
    ]);
  });

  it('tolerates a trailing slash and collapsed separators', () => {
    expect(breadcrumb('/Users//dev/parser/')).toEqual(breadcrumb('/Users/dev/parser'));
  });

  it('has just the root for the root, and nothing for an empty path', () => {
    expect(breadcrumb('/')).toEqual([{ name: '/', path: '/' }]);
    expect(breadcrumb('')).toEqual([]);
  });

  it('keeps a relative path relative, with no root step', () => {
    expect(breadcrumb('dev/parser')).toEqual([
      { name: 'dev', path: 'dev' },
      { name: 'parser', path: 'dev/parser' },
    ]);
  });
});

describe('folder order', () => {
  it('sorts by name ignoring case, and breaks a case tie by code unit', () => {
    const sorted = sortFolders([
      { name: 'beta', path: '/beta' },
      { name: 'App', path: '/App' },
      { name: 'alpha', path: '/alpha' },
      { name: 'app', path: '/app' },
    ]);
    expect(sorted.map((entry) => entry.path)).toEqual([
      '/alpha',
      '/App',
      '/app',
      '/beta',
    ]);
  });

  it('does not change the list it was given', () => {
    const entries = [
      { name: 'b', path: '/b' },
      { name: 'a', path: '/a' },
    ];
    sortFolders(entries);
    expect(entries.map((entry) => entry.name)).toEqual(['b', 'a']);
  });
});
