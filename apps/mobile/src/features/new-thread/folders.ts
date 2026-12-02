/**
 * The new-thread picker's sections: the folders the Mac already runs threads
 * in, then everything else at this level.
 *
 * A gateway lists one directory at a time, so the picker cannot know a
 * project's shape on its own. What it does know is which folders the host
 * shares threads from, which is what the desktop sidebar groups by: those
 * folders lead, because starting another thread in one is the common case.
 */
import type { DirectoryEntry } from '@/remote/protocol';

/** One heading of the picker, and the folders under it. */
export interface FolderSection {
  key: 'projects' | 'folders';
  title: string;
  folders: DirectoryEntry[];
}

/** `path` without trailing separators, for comparing two spellings of one folder. */
export function normalisePath(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/**
 * The listing split into the folders threads already run in and the rest. Both
 * keep the picker's own name order; a section with no folder is left out, so a
 * folder with no project above it is just a list, not an empty heading.
 */
export function folderSections(
  folders: readonly DirectoryEntry[],
  projectPaths: readonly string[],
): FolderSection[] {
  const projects = new Set(projectPaths.map(normalisePath).filter((path) => path !== '/'));
  const known: DirectoryEntry[] = [];
  const rest: DirectoryEntry[] = [];
  for (const folder of folders) {
    if (projects.has(normalisePath(folder.path))) known.push(folder);
    else rest.push(folder);
  }
  const sections: FolderSection[] = [];
  if (known.length > 0) sections.push({ key: 'projects', title: 'Projects', folders: known });
  if (rest.length > 0) {
    sections.push({
      key: 'folders',
      title: known.length > 0 ? 'Other folders' : 'Folders',
      folders: rest,
    });
  }
  return sections;
}
