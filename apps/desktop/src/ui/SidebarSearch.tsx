import { useEffect, useMemo, useState } from "react";
import type { SessionSummary } from "../acp/types";
import { isImeEvent } from "../lib/ime";
import { searchSessions } from "../state/sidebarSearch";
import { searchThreads } from "../state/store";
import { Search, X } from "./icons";
import { noTextHelpers } from "./primitives";
import { FilterMenu, SortMenu } from "./SidebarToolbar";

const SEARCH_DELAY_MS = 200;
const NO_HITS: ReadonlySet<string> = new Set();

/** The sidebar's search: what is typed, and the threads it finds by name and by what was said. */
export function useSidebarSearch(sessions: readonly SessionSummary[]) {
  const [query, setQuery] = useState("");
  const [said, setSaid] = useState<{ query: string; ids: ReadonlySet<string> }>({ query: "", ids: NO_HITS });
  const words = query.trim();
  useEffect(() => {
    if (words.length < 2) return;
    let live = true;
    const t = setTimeout(
      () =>
        void searchThreads(words).then((hits) => {
          if (live) setSaid({ query: words, ids: new Set(Object.keys(hits)) });
        }),
      SEARCH_DELAY_MS,
    );
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [words]);
  const results = useMemo(
    () => (words ? searchSessions(sessions, words, said.query === words ? said.ids : NO_HITS) : null),
    [sessions, words, said],
  );
  return { query, setQuery, results };
}

/**
 * The row over the thread list, as T3 Code has it: a search field that narrows the list in place,
 * then how the list is sorted and filtered. ↓ moves into the results, ⏎ opens the first, Esc
 * clears it.
 */
export function SidebarSearch({
  query,
  onQuery,
  onDown,
  onOpenFirst,
  filtering,
}: {
  query: string;
  onQuery: (query: string) => void;
  onDown: () => void;
  onOpenFirst: () => void;
  filtering: boolean;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1 px-3 pb-1.5">
      <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-sm px-2 text-body text-fg-muted focus-within:bg-fill focus-within:text-fg hover:bg-fill">
        <span className="flex size-5 shrink-0 items-center justify-center">
          <Search size={14} aria-hidden />
        </span>
        <input
          type="text"
          value={query}
          placeholder="Search"
          aria-label="Search threads"
          {...noTextHelpers}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (isImeEvent(e)) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              onDown();
            } else if (e.key === "Enter") {
              e.preventDefault();
              onOpenFirst();
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (query) onQuery("");
              else e.currentTarget.blur();
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-fg-muted"
        />
        {query && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={() => onQuery("")}
            className="flex size-5 shrink-0 items-center justify-center rounded-xs text-fg-muted hover:bg-fill hover:text-fg"
          >
            <X size={12} />
          </button>
        )}
      </label>
      <SortMenu />
      <FilterMenu filtering={filtering} />
    </div>
  );
}
