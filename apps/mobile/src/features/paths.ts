/**
 * Folder paths as the screens show them.
 *
 * The gateway answers absolute paths (`/Users/example/projects`) and refuses
 * anything outside the host user's home folder or a configured root, so the
 * phone only ever names paths the host sent back. These are the three
 * operations both the thread rows and the folder picker need, kept pure so
 * they are unit-tested without React Native.
 */
import type { DirectoryEntry } from '@/remote/protocol';

/** One step of a breadcrumb: what to show, and the path it leads to. */
export interface FolderCrumb {
  /** The last segment, or `/` for the filesystem root. */
  name: string;
  /** The absolute path of this step. */
  path: string;
}

/**
 * The last segment of a path, for a row or a group header: `/a/b/` → `b`.
 * An empty path means the host did not name a folder, and stays empty.
 */
export function folderName(path?: string): string {
  if (!path) return '';
  const trimmed = path.replace(/\/+$/, '');
  if (trimmed === '') return '/';
  const parts = trimmed.split('/');
  return parts[parts.length - 1] ?? trimmed;
}

/**
 * A path split into tappable steps, from the root down: `/a/b` →
 * `/`, `a`, `b`. A relative path (which the host does not send) keeps its own
 * segments and gets no root step.
 */
export function breadcrumb(path: string): FolderCrumb[] {
  const absolute = path.startsWith('/');
  const parts = path.split('/').filter((part) => part.length > 0);
  const crumbs: FolderCrumb[] = absolute ? [{ name: '/', path: '/' }] : [];
  let current = '';
  for (const part of parts) {
    current = current === '' ? (absolute ? `/${part}` : part) : `${current}/${part}`;
    crumbs.push({ name: part, path: current });
  }
  return crumbs;
}

/**
 * Folder entries in the order a person reads them: by name, ignoring case, so
 * `api` and `App` sit together instead of `App` jumping ahead of every
 * lowercase folder.
 */
export function sortFolders(entries: readonly DirectoryEntry[]): DirectoryEntry[] {
  return [...entries].sort((a, b) => {
    const left = a.name.toLowerCase();
    const right = b.name.toLowerCase();
    if (left !== right) return left < right ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}
