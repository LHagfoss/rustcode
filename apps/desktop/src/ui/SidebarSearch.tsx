import { DropdownMenu } from "radix-ui";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionSummary } from "../acp/types";
import { isImeEvent } from "../lib/ime";
import { refreshMachineThreads } from "../state/machines";
import {
  type ContentHits,
  contentHitsFor,
  NO_HITS,
  rememberSearch,
  searchSessions,
} from "../state/sidebarSearch";
import { searchThreads } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { FolderControls } from "./FolderControls";
import { Clock, Search, SquarePen, X } from "./icons";
import { cx, MenuContent, menuItem, menuSeparator, noTextHelpers, Tooltip } from "./primitives";
import { FilterMenu, SortMenu, TOOL_BUTTON } from "./SidebarToolbar";

const SEARCH_DELAY_MS = 200;

/** The sidebar's search: what is typed, and the threads it finds by name and by what was said. */
export function useSidebarSearch(sessions: readonly SessionSummary[]) {
  const [query, setQuery] = useState("");
  const [said, setSaid] = useState<ContentHits>({ query: "", ids: NO_HITS });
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
    () => (words ? searchSessions(sessions, words, contentHitsFor(said, words)) : null),
    [sessions, words, said],
  );
  const [history, setHistory] = useState<string[]>([]);
  function finish() {
    setHistory((previous) => rememberSearch(previous, query));
    setQuery("");
  }
  return { query, setQuery, results, history, finish, clearHistory: () => setHistory([]) };
}

/**
 * The row over the thread list, as T3 Code has it: a search field that narrows the list in place,
 * then how the list is sorted and filtered. ↓ moves into the results, ⏎ opens the first, Esc
 * clears it.
 */
export function SidebarSearch({
  query,
  onQuery,
  history,
  clearHistory,
  onDown,
  onOpenFirst,
  filtering,
}: {
  query: string;
  onQuery: (query: string) => void;
  history: string[];
  clearHistory: () => void;
  onDown: () => void;
  onOpenFirst: () => void;
  filtering: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex shrink-0 items-center gap-1 px-3 pb-2">
      <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-md bg-fill-subtle px-2 text-callout text-fg-muted focus-within:text-fg focus-within:bg-fill">
        <span className="flex size-5 shrink-0 items-center justify-center">
          <Search size={14} aria-hidden />
        </span>
        <input
          ref={input}
          type="text"
          value={query}
          placeholder="Search"
          onFocus={() => refreshMachineThreads()}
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
        {!query && history.length > 0 && (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                aria-label="Recent searches"
                className="flex size-5 shrink-0 items-center justify-center rounded-xs hover:bg-fill hover:text-fg"
              >
                <Clock size={14} />
              </button>
            </DropdownMenu.Trigger>
            <MenuContent
              align="end"
              className="w-56"
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                input.current?.focus();
              }}
            >
              {history.map((term) => (
                <DropdownMenu.Item key={term} className={menuItem} onSelect={() => onQuery(term)}>
                  <Clock size={14} />
                  <span dir="auto" className="truncate">
                    {term}
                  </span>
                </DropdownMenu.Item>
              ))}
              <DropdownMenu.Separator className={menuSeparator} />
              <DropdownMenu.Item className={menuItem} onSelect={clearHistory}>
                Clear search history
              </DropdownMenu.Item>
            </MenuContent>
          </DropdownMenu.Root>
        )}
      </div>
      <FolderControls />
      <SortMenu />
      <FilterMenu filtering={filtering} />
      <Tooltip label="New thread">
        <button
          type="button"
          aria-label="New thread"
          className={cx(TOOL_BUTTON, "rounded-full bg-fg text-bg hover:bg-fg/90 hover:text-bg")}
          onClick={() => startNewThreadFromContext()}
        >
          <SquarePen size={18} />
        </button>
      </Tooltip>
    </div>
  );
}
