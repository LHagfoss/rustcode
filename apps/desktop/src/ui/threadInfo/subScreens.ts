/** The Thread info lists that open as a screen of their own instead of a section on the overview. */
export type SubScreen = "delegates" | "changes" | "pulls" | "log";

export interface SubScreenRow {
  id: SubScreen;
  label: string;
  /** What the row counts, left out when there is nothing to count. */
  count?: number;
}

export interface SubScreenFacts {
  delegates: number;
  /** Whether the thread's folder was read for changes at all. */
  changes: boolean;
  files: number;
  pullsOn: boolean;
  pulls: number;
  turns: number;
}

/**
 * The overview's rows into its sub-screens, one per list, in the order the panel draws them. A list
 * the thread cannot have (no delegates, no folder read, pull requests off) has no row.
 */
export function subScreenRows(facts: SubScreenFacts): SubScreenRow[] {
  const rows: SubScreenRow[] = [];
  const counted = (n: number) => (n > 0 ? n : undefined);
  if (facts.delegates > 0) rows.push({ id: "delegates", label: "Delegates", count: facts.delegates });
  if (facts.changes) rows.push({ id: "changes", label: "Changes", count: counted(facts.files) });
  if (facts.pullsOn) rows.push({ id: "pulls", label: "Pull requests", count: counted(facts.pulls) });
  rows.push({ id: "log", label: "Turns", count: counted(facts.turns) });
  return rows;
}

/** The screen still shown once the rows change: one whose row went away returns to the overview. */
export function shownScreen(rows: readonly SubScreenRow[], open: SubScreen | null): SubScreen | null {
  return open && rows.some((row) => row.id === open) ? open : null;
}
