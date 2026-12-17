import { projectName, type SessionSummary } from "../acp/types";

/** The most threads a sidebar search lists. */
export const SEARCH_LIMIT = 50;

/** What the engine said about one query: the threads its words were found in. */
export interface ContentHits {
  query: string;
  ids: ReadonlySet<string>;
}

export const NO_HITS: ReadonlySet<string> = new Set();

/**
 * The content hits a search may show: the ones fetched for these words, never an older query's,
 * so a slow answer to abandoned words cannot widen the list under what is typed now.
 */
export function contentHitsFor(said: ContentHits, query: string): ReadonlySet<string> {
  return said.query === query ? said.ids : NO_HITS;
}

/**
 * The threads a sidebar search lists: those whose title, project or branch holds every word, then
 * those where the words were said (`contentHits`, thread ids), each newest first.
 */
export function searchSessions(
  sessions: readonly SessionSummary[],
  query: string,
  contentHits: ReadonlySet<string> = new Set(),
): SessionSummary[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const named: SessionSummary[] = [];
  const said: SessionSummary[] = [];
  for (const s of sessions) {
    const text = [s.title, projectName(s.worktree?.repo || s.cwd || ""), s.worktree?.branch]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (words.every((word) => text.includes(word))) named.push(s);
    else if (contentHits.has(s.id)) said.push(s);
  }
  const newest = (a: SessionSummary, b: SessionSummary) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  return [...named.sort(newest), ...said.sort(newest)].slice(0, SEARCH_LIMIT);
}

export function rememberSearch(history: string[], query: string) {
  const term = query.trim();
  if (!term) return history;
  return [term, ...history.filter((item) => item.toLowerCase() !== term.toLowerCase())].slice(0, 5);
}
