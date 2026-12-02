/**
 * The changes view as data: what the Mac's workspace has that is not committed,
 * and how a unified diff is drawn.
 *
 * `get_changes` answers a `changes` snapshot (`docs/remote-protocol`, "Read a
 * thread's changes"); this module turns it into the header line, the file rows
 * and the coloured lines of one file's diff, so the sheet is only layout and
 * the wording is unit-tested (`test/thread-changes.test.ts`).
 */
import type { ChangedFile, ChangedFileStatus, ThreadChanges } from '@/remote/protocol';
import { activityTime, relativeAge } from '@/features/thread-list/thread-list';

/** One line of a unified diff, and how it is drawn. */
export type DiffLineKind = 'add' | 'delete' | 'hunk' | 'meta' | 'context';

export interface DiffLine {
  key: string;
  kind: DiffLineKind;
  text: string;
}

/** One changed file, ready to render. */
export interface ChangeFileRow {
  path: string;
  /** Where it came from, for a rename. */
  oldPath?: string;
  status: ChangedFileStatus;
  /** One letter: `M`, `A`, `D`, `R`, `?`, `U`. */
  mark: string;
  /** `+12 −4` when the host counted lines, `binary` for a file that has none. */
  counts: string;
  binary: boolean;
  /** The diff to draw, empty when the host sent none. */
  diff: string;
  /** Whether the host cut the diff at its size bound. */
  truncated: boolean;
}

/** What the sheet shows above the file list. */
export interface ChangesView {
  /** The one line that says what changed. */
  title: string;
  /** Branch, HEAD and how long ago the Mac read them; omitted when it named none. */
  detail?: string;
  /** Why there is nothing to show, when the host said the workspace is gone. */
  reason?: string;
  /** Whether the workspace answered with a list of changes at all. */
  available: boolean;
  files: ChangeFileRow[];
  /** Files the host left out; 0 when the list is whole. */
  omitted: number;
  /** Whether anything actually changed. */
  empty: boolean;
}

/** The one letter a file's status is drawn as. */
export function statusMark(status: ChangedFileStatus): string {
  switch (status) {
    case 'modified':
      return 'M';
    case 'added':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'untracked':
      return '?';
    case 'conflicted':
      return '!';
    default:
      return '·';
  }
}

/** `3 files · +12 −4`; the counts are only there when the host counted them. */
export function changesSummary(files: readonly ChangedFile[]): string {
  const count = files.length;
  if (count === 0) return 'No changes';
  const filesLabel = count === 1 ? '1 file' : `${count} files`;
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  if (additions === 0 && deletions === 0) return filesLabel;
  return `${filesLabel} · +${additions} −${deletions}`;
}

function fileCounts(file: ChangedFile): string {
  if (file.binary) return 'binary';
  if (file.additions === 0 && file.deletions === 0) return '';
  return `+${file.additions} −${file.deletions}`;
}

function changeFileRow(file: ChangedFile): ChangeFileRow {
  return {
    path: file.path,
    ...(file.oldPath === undefined ? {} : { oldPath: file.oldPath }),
    status: file.status,
    mark: statusMark(file.status),
    counts: fileCounts(file),
    binary: file.binary,
    diff: file.diff ?? '',
    truncated: file.diffTruncated,
  };
}

/** The name a file row shows; a rename says where the file came from. */
export function fileLabel(file: ChangeFileRow): string {
  const old = file.oldPath?.trim() ?? '';
  if (old === '' || old === file.path) return file.path;
  return `${old} → ${file.path}`;
}

/**
 * The sheet's view of one `changes` answer. An unavailable workspace (the
 * thread's folder was moved or deleted) keeps its reason, because "no changes"
 * would be wrong: the host could not look at all.
 */
export function changesView(changes: ThreadChanges, now = Date.now()): ChangesView {
  const files = changes.files.map(changeFileRow);
  const summary = changesSummary(changes.files);
  // The branch, the commit and how old the reading is, when the host named them.
  const where = [
    changes.branch,
    changes.head,
    relativeAge(activityTime(changes.capturedAt), now),
  ]
    .filter((part) => part !== undefined && part !== '')
    .join(' · ');
  return {
    title: changes.available ? summary : 'Changes unavailable',
    ...(where === '' ? {} : { detail: where }),
    ...(changes.reason === undefined || changes.reason === ''
      ? {}
      : { reason: changes.reason }),
    available: changes.available,
    files,
    omitted: changes.omittedFiles,
    empty: changes.available && files.length === 0,
  };
}

/**
 * A unified diff split into drawable lines. A line counts as added or removed
 * only after the `@@` hunk header, so the `--- a/…` / `+++ b/…` header of the
 * file is not painted as a one-line change.
 */
export function diffLines(diff: string): DiffLine[] {
  if (diff === '') return [];
  const lines = diff.replace(/\n$/, '').split('\n');
  let inHunk = false;
  return lines.map((text, index) => {
    const key = `${index}:${text}`;
    if (text.startsWith('@@')) {
      inHunk = true;
      return { key, kind: 'hunk', text };
    }
    if (text.startsWith('diff ') || text.startsWith('index ')) {
      inHunk = false;
      return { key, kind: 'meta', text };
    }
    if (!inHunk) return { key, kind: 'meta', text };
    if (text.startsWith('+')) return { key, kind: 'add', text };
    if (text.startsWith('-')) return { key, kind: 'delete', text };
    return { key, kind: 'context', text };
  });
}

/**
 * The lines a sheet draws of one file's diff, and how many it leaves out. The
 * host bounds a diff already, but a phone should still not draw a whole file.
 */
export function visibleDiffLines(
  lines: readonly DiffLine[],
  limit: number,
): { shown: DiffLine[]; hidden: number } {
  const shown = lines.slice(0, Math.max(0, limit));
  return { shown, hidden: lines.length - shown.length };
}
