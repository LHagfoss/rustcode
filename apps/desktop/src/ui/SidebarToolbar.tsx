import { DropdownMenu } from "radix-ui";
import { projectName } from "../acp/types";
import {
  applySidebarSort,
  DEFAULT_SIDEBAR_SORT,
  PREF,
  SIDEBAR_SORTS,
  usePref,
  useSidebarDensity,
  useSidebarSort,
} from "../state/sidebarPrefs";
import { toast, useApp } from "../state/store";
import { enabled, showFolders } from "../state/threadFolders";
import { ArrowDownUp, Check, ListFilter, X } from "./icons";
import { cx, MenuContent, menuItem, menuLabel, menuSeparator, Tooltip } from "./primitives";
import { HiddenThreadItems } from "./SidebarMachineFilter";

export const TOOL_BUTTON =
  "relative inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-fill hover:text-fg data-[state=open]:bg-fill data-[state=open]:text-fg";

export function ProjectFilterChip() {
  const projectCwd = useApp((s) => s.projectCwd);
  const [onlyProject, setOnlyProject] = usePref(PREF.onlyProject, false);
  if (!onlyProject || !projectCwd) return null;
  return (
    <div className="flex min-w-0 items-center px-3 pb-2">
      <span className="inline-flex h-6 min-w-0 items-center gap-1 rounded-full bg-accent/12 pr-1 pl-3 text-caption text-accent">
        <span className="truncate">Only {projectName(projectCwd)}</span>
        <Tooltip label="Show every project">
          <button
            type="button"
            aria-label="Show every project"
            onClick={() => setOnlyProject(false)}
            className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-accent/20"
          >
            <X size={12} />
          </button>
        </Tooltip>
      </span>
    </div>
  );
}

/** Ordering is independent of which threads the list shows. */
export function SortMenu() {
  const [folders] = usePref(enabled, false);
  const [sort] = useSidebarSort();
  return (
    <DropdownMenu.Root>
      <Tooltip label="Sort threads">
        <DropdownMenu.Trigger asChild>
          <button type="button" aria-label="Sort threads" className={TOOL_BUTTON}>
            <ArrowDownUp size={16} />
            {sort !== DEFAULT_SIDEBAR_SORT && (
              <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-accent" />
            )}
          </button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <MenuContent align="end" className="min-w-[220px]">
        <DropdownMenu.Label className={menuLabel}>Sort by</DropdownMenu.Label>
        <DropdownMenu.RadioGroup value={folders ? "folders" : sort}>
          <DropdownMenu.RadioItem value="folders" className={menuItem} onSelect={() => showFolders(true)}>
            Custom folders {folders && <Check size={16} className="ms-auto text-accent" />}
          </DropdownMenu.RadioItem>
          {SIDEBAR_SORTS.map((option) => (
            <DropdownMenu.RadioItem
              key={option.id}
              value={option.id}
              className={menuItem}
              onSelect={() => {
                showFolders(false);
                applySidebarSort(option.id);
              }}
            >
              {option.label}
              {!folders && sort === option.id && <Check size={16} className="ms-auto shrink-0 text-accent" />}
            </DropdownMenu.RadioItem>
          ))}
        </DropdownMenu.RadioGroup>
      </MenuContent>
    </DropdownMenu.Root>
  );
}

/** Filtering and the existing list presentation preferences. */
export function FilterMenu({ filtering }: { filtering: boolean }) {
  const projectCwd = useApp((s) => s.projectCwd);
  const [onlyProject, setOnlyProject] = usePref(PREF.onlyProject, false);
  const [byProject, setByProject] = usePref(PREF.groupByProject, false);
  const [working, setWorking] = usePref(PREF.workingSection, true);
  const [density, setDensity] = useSidebarDensity();
  const [, setToolbar] = usePref(PREF.toolbar, true);
  const check = (on: boolean) => (on ? <Check size={16} className="ms-auto shrink-0 text-accent" /> : null);
  return (
    <DropdownMenu.Root>
      <Tooltip label="Filter threads">
        <DropdownMenu.Trigger asChild>
          <button type="button" aria-label="Filter threads" className={TOOL_BUTTON}>
            <ListFilter size={16} />
            {/* Something other than the default is on: the button says so. */}
            {filtering && (
              <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-accent" />
            )}
          </button>
        </DropdownMenu.Trigger>
      </Tooltip>
      <MenuContent align="end" className="min-w-[220px]">
        <DropdownMenu.Label className={menuLabel}>Show</DropdownMenu.Label>
        <DropdownMenu.CheckboxItem
          className={menuItem}
          checked={onlyProject}
          disabled={!projectCwd}
          onCheckedChange={(on) => setOnlyProject(on === true)}
          onSelect={(e) => e.preventDefault()}
        >
          <span className="min-w-0 truncate">
            {projectCwd ? `Only ${projectName(projectCwd)}` : "Only this project"}
          </span>
          {check(onlyProject)}
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.CheckboxItem
          className={menuItem}
          checked={byProject}
          onCheckedChange={(on) => {
            showFolders(false);
            setByProject(on === true);
          }}
          onSelect={(e) => e.preventDefault()}
        >
          Group by project
          {check(byProject)}
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.CheckboxItem
          className={menuItem}
          checked={working}
          onCheckedChange={(on) => setWorking(on === true)}
          onSelect={(e) => e.preventDefault()}
        >
          Working at the top
          {check(working)}
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.CheckboxItem
          className={menuItem}
          checked={density === "compact"}
          onCheckedChange={(on) => setDensity(on === true ? "compact" : "detailed")}
          onSelect={(e) => e.preventDefault()}
        >
          Compact rows
          {check(density === "compact")}
        </DropdownMenu.CheckboxItem>
        <HiddenThreadItems />
        <DropdownMenu.Separator className={menuSeparator} />
        <DropdownMenu.Item
          className={cx(menuItem, "text-fg-muted")}
          onSelect={() => {
            setToolbar(false);
            toast("Toolbar hidden. Turn it back on in Settings › Appearance or ⌘K.", "info", {
              action: { label: "Undo", run: () => setToolbar(true) },
            });
          }}
        >
          Hide toolbar
        </DropdownMenu.Item>
      </MenuContent>
    </DropdownMenu.Root>
  );
}
