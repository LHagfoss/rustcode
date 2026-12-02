/**
 * The new-thread picker's pure half: the folders that lead because the Mac
 * already runs threads there, and the optional harness/model that only a host
 * advertising `thread_create_options` may receive.
 */
import { describe, expect, it } from 'vitest';

import {
  folderSections,
  normalisePath,
} from '@/features/new-thread/folders';
import {
  THREAD_CREATE_OPTIONS,
  createOptionsOffered,
  newThreadOptions,
} from '@/features/new-thread/new-thread';
import type { DirectoryEntry } from '@/remote/protocol';

function folder(name: string, path = `/Users/dev/${name}`): DirectoryEntry {
  return { name, path };
}

describe('the folder picker sections', () => {
  it('leads with the folders threads already run in', () => {
    const sections = folderSections(
      [folder('alpha'), folder('beta'), folder('gamma')],
      ['/Users/dev/gamma', '/Users/dev/alpha'],
    );
    expect(sections.map((section) => section.title)).toEqual(['Projects', 'Other folders']);
    expect(sections[0]?.folders.map((entry) => entry.name)).toEqual(['alpha', 'gamma']);
    expect(sections[1]?.folders.map((entry) => entry.name)).toEqual(['beta']);
  });

  it('keeps the picker name order inside a section', () => {
    const sections = folderSections(
      [folder('Zeta'), folder('api'), folder('App')],
      [],
    );
    expect(sections[0]?.title).toBe('Folders');
    // The caller sorted already; this function does not reorder its input.
    expect(sections[0]?.folders.map((entry) => entry.name)).toEqual(['Zeta', 'api', 'App']);
  });

  it('has no section when the listing is empty', () => {
    expect(folderSections([], ['/Users/dev/alpha'])).toEqual([]);
  });

  it('leaves out a project heading when no folder matches', () => {
    const sections = folderSections([folder('alpha')], ['/Users/dev/elsewhere']);
    expect(sections).toHaveLength(1);
    expect(sections[0]?.key).toBe('folders');
    expect(sections[0]?.title).toBe('Folders');
  });

  it('ignores trailing separators and duplicates in the project paths', () => {
    const sections = folderSections(
      [folder('alpha', '/Users/dev/alpha/')],
      ['/Users/dev/alpha', '/Users/dev/alpha/', '/'],
    );
    expect(sections[0]?.key).toBe('projects');
    expect(sections).toHaveLength(1);
    expect(normalisePath('/Users/dev/alpha/')).toBe('/Users/dev/alpha');
  });
});

describe('the optional harness and model', () => {
  it('is offered only by a host that advertises the capability', () => {
    expect(createOptionsOffered([])).toBe(false);
    expect(createOptionsOffered(['saved_threads'])).toBe(false);
    expect(createOptionsOffered([THREAD_CREATE_OPTIONS])).toBe(true);
  });

  it('sends nothing when the host does not take options', () => {
    expect(newThreadOptions(false, { harness: 'codex', model: 'gpt-5.5' })).toBeUndefined();
  });

  it('trims what is typed and omits an empty model', () => {
    expect(newThreadOptions(true, { harness: ' codex ', model: '' })).toEqual({
      harness: 'codex',
    });
    expect(newThreadOptions(true, { harness: 'codex', model: ' gpt-5.5 ' })).toEqual({
      harness: 'codex',
      model: 'gpt-5.5',
    });
  });

  it('never sends a model without a harness', () => {
    // A model name belongs to a harness; the Mac's default harness may not know it.
    expect(newThreadOptions(true, { harness: '', model: 'gpt-5.5' })).toBeUndefined();
    expect(newThreadOptions(true, { harness: '  ', model: '  ' })).toBeUndefined();
  });
});
