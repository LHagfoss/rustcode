import { DropdownMenu } from "radix-ui";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { projectName, type SessionSummary } from "../acp/types";
import { isImeEvent } from "../lib/ime";
import { ArrowDownUp, Check, ChevronLeft, ListFilter } from "./icons";
import { MenuContent, MenuSearchField, menuItem, Tooltip } from "./primitives";
import { TOOL_BUTTON } from "./SidebarToolbar";

const defaults = { query: "", project: "", sort: "" };
const path = (row: SessionSummary) => row.worktree?.repo || row.cwd;

export function settledResults(items: SessionSummary[], { query, project, sort }: typeof defaults) {
  const term = query.trim().toLowerCase();
  const matches = items.filter(
    (row) =>
      (!project || path(row) === project) &&
      (!term || [row.title, path(row)].some((value) => value?.toLowerCase().includes(term))),
  );
  if (sort === "title") matches.sort((a, b) => (a.title ?? "").localeCompare(b.title ?? ""));
  if (sort === "old" || sort === "new")
    matches.sort((a, b) => ((a.updatedAt ?? 0) - (b.updatedAt ?? 0)) * (sort === "old" ? 1 : -1));
  return matches;
}

export function useSettledPanel(open: boolean, list: React.RefObject<HTMLElement | null>) {
  const [filters, setFilters] = useState(defaults);
  const scroll = useRef(0);
  const previous = useRef(open);
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    if (open) node.scrollTop = 0;
    else if (previous.current) {
      node.scrollTop = scroll.current;
      node.querySelector<HTMLElement>('[data-shelf="settled"] button')?.focus({ preventScroll: true });
      setFilters(defaults);
    }
    previous.current = open;
    if (!open) {
      const save = () => {
        scroll.current = node.scrollTop;
      };
      node.addEventListener("scroll", save);
      return () => node.removeEventListener("scroll", save);
    }
  }, [open, list]);
  const update = (patch: Partial<typeof filters>) => {
    setFilters((prev) => ({ ...prev, ...patch }));
    list.current?.scrollTo(0, 0);
  };
  return { filters, update };
}

function Choice({
  label,
  value,
  options,
  change,
  icon,
}: {
  label: string;
  value: string;
  options: [string, string][];
  change: (value: string) => void;
  icon: React.ReactNode;
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <Tooltip label={label}>
        <DropdownMenu.Trigger asChild>
          <button type="button" className={TOOL_BUTTON} aria-label={label}>
            {icon}
            {value && <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-accent" />}
          </button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <MenuContent align="end" className="max-h-72 min-w-40 overflow-y-auto">
        <DropdownMenu.RadioGroup value={value} onValueChange={change}>
          {options.map(([key, text]) => (
            <DropdownMenu.RadioItem key={key} value={key} className={menuItem}>
              <span className="max-w-60 flex-1 truncate" title={text === key ? undefined : text}>
                {text}
              </span>
              <DropdownMenu.ItemIndicator>
                <Check size={14} />
              </DropdownMenu.ItemIndicator>
            </DropdownMenu.RadioItem>
          ))}
        </DropdownMenu.RadioGroup>
      </MenuContent>
    </DropdownMenu.Root>
  );
}

export function SettledPanel({
  items,
  filters,
  update,
  back,
}: ReturnType<typeof useSettledPanel> & {
  items: SessionSummary[];
  back: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
  }, []);
  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        isImeEvent(event) ||
        document.querySelector('[role="dialog"], [role="menu"]')
      )
        return;
      event.preventDefault();
      back();
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [back]);
  const projects = useMemo(() => {
    const paths = [...new Set(items.map(path).filter(Boolean))].sort();
    const names = paths.map(projectName);
    return paths.map<[string, string]>((p, i) => {
      const name = names[i] ?? p;
      return [p, names.indexOf(name) === names.lastIndexOf(name) ? name : p];
    });
  }, [items]);
  return (
    <div className="px-3 pb-1">
      <div className="mb-2 flex items-center">
        <Tooltip label="Back to threads (Esc)">
          <button
            type="button"
            aria-label="Back to threads"
            className="mr-1 flex h-8 flex-1 items-center gap-4 rounded-md px-2 font-medium text-callout hover:bg-fill active:bg-fill-strong"
            onClick={back}
          >
            <ChevronLeft size={16} className="text-fg-muted" />
            Settled
          </button>
        </Tooltip>
        <Choice
          label="Filter settled threads"
          value={filters.project}
          change={(project) => update({ project })}
          options={[["", "All projects"], ...projects]}
          icon={<ListFilter size={16} />}
        />
        <Choice
          label="Sort settled threads"
          value={filters.sort}
          change={(sort) => update({ sort })}
          options={[
            ["", "Default order"],
            ["new", "Newest first"],
            ["old", "Oldest first"],
            ["title", "Title A–Z"],
          ]}
          icon={<ArrowDownUp size={16} />}
        />
      </div>
      <MenuSearchField
        inputRef={input}
        label="Search settled threads"
        placeholder="Search settled threads"
        value={filters.query}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || isImeEvent(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
          back();
        }}
        onChange={(query) => update({ query })}
        onClear={() => {
          update({ query: "" });
          input.current?.focus();
        }}
      />
    </div>
  );
}
