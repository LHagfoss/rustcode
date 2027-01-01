import { DropdownMenu } from "radix-ui";
import { lazy, Suspense } from "react";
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
import { importRepositoryFolders } from "../state/threadFolders";
import { ArrowDownUp, Check, ChevronRight, Ellipsis, ListFilter, X } from "./icons";
import { cx, MenuContent, menuItem, menuLabel, menuSeparator, menuSurface, Tooltip } from "./primitives";

const HiddenThreadItems = lazy(() => import("./SidebarMachineFilter"));

export const TOOL_BUTTON =
  "rc-icon-action relative inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-fill hover:text-fg data-[state=open]:bg-fill data-[state=open]:text-fg";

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
function SortItems() {
  const [sort] = useSidebarSort();
  return (
    <>
      <DropdownMenu.Label className={menuLabel}>Sort by</DropdownMenu.Label>
      <DropdownMenu.RadioGroup value={sort}>
        {SIDEBAR_SORTS.map((option) => (
          <DropdownMenu.RadioItem
            key={option.id}
            value={option.id}
            className={menuItem}
            onSelect={() => applySidebarSort(option.id)}
          >
            {option.label}
            {sort === option.id && <Check size={16} className="ms-auto shrink-0 text-accent" />}
          </DropdownMenu.RadioItem>
        ))}
      </DropdownMenu.RadioGroup>
    </>
  );
}
export function SortMenu({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const [sort] = useSidebarSort();
  return (
    <DropdownMenu.Root modal={false} onOpenChange={onOpenChange}>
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
        <SortItems />
      </MenuContent>
    </DropdownMenu.Root>
  );
}

/** Filtering and the existing list presentation preferences. */
export function FilterMenu({
  sidebar,
  controls,
  toolbar = true,
  filtering,
  onScopeChange,
  onOpenChange,
}: {
  onOpenChange?: (open: boolean) => void;
  sidebar?: boolean;
  controls?: React.ReactNode;
  toolbar?: boolean;
  filtering: boolean;
  onScopeChange?: () => void;
}) {
  const projectCwd = useApp((s) => s.projectCwd);
  const [, setOnlyProject] = usePref(PREF.onlyProject, false);
  const [projectFolders, setProjectFolders] = usePref(PREF.projectFolders, false);
  const [working, setWorking] = usePref(PREF.workingSection, true);
  const [density, setDensity] = useSidebarDensity();
  const [, setToolbar] = usePref(PREF.toolbar, true);
  const label = sidebar ? "Thread options" : "Filter threads";
  const check = (on: boolean) => (on ? <Check size={16} className="ms-auto shrink-0 text-accent" /> : null);
  const trigger = (
    <Tooltip label={label}>
      <DropdownMenu.Trigger asChild>
        <button type="button" aria-label={label} className={TOOL_BUTTON}>
          {sidebar ? <Ellipsis size={18} /> : <ListFilter size={16} />}
          {/* Something other than the default is on: the button says so. */}
          {filtering && (
            <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-accent" />
          )}
        </button>
      </DropdownMenu.Trigger>
    </Tooltip>
  );
  if (!toolbar)
    return (
      <DropdownMenu.Root modal={false}>
        {trigger}
        <MenuContent align="end">{controls}</MenuContent>
      </DropdownMenu.Root>
    );
  return (
    <DropdownMenu.Root modal={false} onOpenChange={onOpenChange}>
      {trigger}
      <MenuContent align="end" className={sidebar ? "w-68" : "min-w-[220px]"}>
        {controls}
        {sidebar && (
          <>
            <DropdownMenu.Sub>
              <DropdownMenu.SubTrigger className={menuItem}>
                Sort threads <ChevronRight size={12} className="ms-auto text-fg-muted" />
              </DropdownMenu.SubTrigger>
              <DropdownMenu.Portal>
                <DropdownMenu.SubContent className={menuSurface} sideOffset={4}>
                  <SortItems />
                </DropdownMenu.SubContent>
              </DropdownMenu.Portal>
            </DropdownMenu.Sub>
            <DropdownMenu.Separator className={menuSeparator} />
          </>
        )}
        <DropdownMenu.Label className={menuLabel}>Show</DropdownMenu.Label>
        <DropdownMenu.CheckboxItem
          className={menuItem}
          checked={filtering}
          disabled={!projectCwd}
          onCheckedChange={(on) => {
            setOnlyProject(on === true);
            onScopeChange?.();
          }}
          onSelect={(e) => e.preventDefault()}
        >
          <span className="min-w-0 truncate">
            {projectCwd ? `Only ${projectName(projectCwd)}` : "Only this project"}
          </span>
          {check(filtering)}
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.CheckboxItem
          className={menuItem}
          checked={projectFolders}
          onCheckedChange={setProjectFolders}
        >
          Project folders {check(projectFolders)}
        </DropdownMenu.CheckboxItem>
        <DropdownMenu.Item
          className={menuItem}
          onSelect={() => {
            importRepositoryFolders(useApp.getState().sessions);
          }}
        >
          Create folders from repositories
        </DropdownMenu.Item>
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
        <Suspense fallback={null}>
          <HiddenThreadItems />
        </Suspense>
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

export function ProjectScope() {
  const [, setOnlyProject] = usePref(PREF.onlyProject, false);
  return (
    <button
      type="button"
      className="block max-w-full truncate px-2 py-1 text-left text-accent text-sub hover:underline"
      onClick={() => setOnlyProject(false)}
    >
      Show all projects
    </button>
  );
}
