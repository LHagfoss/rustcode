import { projectName, type SessionSummary } from "../acp/types";

/** The most threads a sidebar search lists. */
export const SEARCH_LIMIT = 50;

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
