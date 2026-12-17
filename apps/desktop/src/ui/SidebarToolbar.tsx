import { DropdownMenu } from "radix-ui";
import { type ReactNode, useEffect } from "react";
import { projectName } from "../acp/types";
import { useLoopThreads } from "../state/loops";
import { useMachines } from "../state/machines";
import {
  hasUnseenAttention,
  nextSeenAttention,
  SEEN_ATTENTION_PREF,
  sameIds,
} from "../state/machinesAttention";
import {
  applySidebarSort,
  DEFAULT_SIDEBAR_SORT,
  PREF,
  SIDEBAR_SORTS,
  usePref,
  useSidebarDensity,
  useSidebarSort,
} from "../state/sidebarPrefs";
import { setView, toast, useApp } from "../state/store";
import { enabled, showFolders } from "../state/threadFolders";
import { startNewThreadFromContext } from "../state/threadOpen";
import { ArrowDownUp, Check, LayoutGrid, ListFilter, RefreshDot, Server, SquarePen, X } from "./icons";
import { cx, MenuContent, menuItem, menuLabel, menuSeparator, Tooltip } from "./primitives";
import { HiddenThreadItems } from "./SidebarMachineFilter";
import { SIDEBAR_MARK_COLUMN, SIDEBAR_ROW_RADIUS, SIDEBAR_RULE } from "./sidebarRowStyle";

export const TOOL_BUTTON =
  "relative inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-fill hover:text-fg data-[state=open]:bg-fill data-[state=open]:text-fg";

/** A row in the nav block over the search: New thread and the destinations beside the threads. */
const NAV_ROW = cx(
  "relative flex h-8 w-full shrink-0 items-center gap-2 px-2 text-callout text-fg/80 hover:text-fg",
  SIDEBAR_ROW_RADIUS,
);

function NavRow({
  label,
  current,
  onClick,
  trailing,
  children,
}: {
  label: string;
  current?: boolean;
  onClick: () => void;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-current={current ? "page" : undefined}
      data-glide-current={current ? "" : undefined}
      data-glide-row=""
      className={cx(NAV_ROW, current && "text-fg")}
      onClick={onClick}
    >
      <span className={SIDEBAR_MARK_COLUMN}>{children}</span>
      <span className="flex-1 text-left">{label}</span>
      {trailing}
    </button>
  );
}

const NO_IDS: string[] = [];

function LoopsNavStatus() {
  const paused = useLoopThreads((s) => s.pausedLoops);
  if (paused.length === 0) return null;
  const label = paused.map((loop) => `${loop.name}: ${loop.reason}`).join("\n");
  return (
    <Tooltip label={label}>
      <span className="flex shrink-0 items-center gap-1.5 font-medium text-caption text-danger tabular">
        <span aria-hidden className="size-1.5 rounded-full bg-danger" />
        <span>{paused.length} paused</span>
      </span>
    </Tooltip>
  );
}

function MachinesNavStatus() {
  const machines = useMachines((s) => s.machines);
  const engineReady = useApp((s) => s.engine.phase === "ready");
  const viewing = useApp((s) => s.view.kind === "machines");
  const [seen, setSeen] = usePref<string[]>(SEEN_ATTENTION_PREF, NO_IDS);
  useEffect(() => {
    const next = nextSeenAttention(machines, seen, viewing);
    if (!sameIds(next, seen)) setSeen(next);
  }, [machines, seen, viewing, setSeen]);
  if (machines.length === 0) return null;
  const online = machines.filter((machine) => machine.state === "connected").length + (engineReady ? 1 : 0);
  const total = machines.length + 1;
  const attention = hasUnseenAttention(machines, seen);
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-caption text-fg-muted tabular">
      {attention && <span aria-hidden className="size-1.5 rounded-full bg-warning" />}
      <span>
        {online}/{total}
      </span>
    </span>
  );
}

export function SidebarToolbar() {
  const projectCwd = useApp((s) => s.projectCwd);
  const view = useApp((s) => s.view.kind);
  const composing = useApp((s) => s.view.kind === "chat" && !s.selectedId && !s.pendingSetup && !s.settings);
  const [onlyProject, setOnlyProject] = usePref(PREF.onlyProject, false);
  const filtering = onlyProject && !!projectCwd;
  return (
    <div className="relative flex shrink-0 flex-col gap-2 px-3 pb-2">
      <nav aria-label="Sidebar" className="flex flex-col gap-0.5">
        <NavRow label="New thread" current={composing} onClick={() => startNewThreadFromContext()}>
          <SquarePen size={16} />
        </NavRow>
        <NavRow
          label="Dashboard"
          current={view === "dashboard"}
          onClick={() => setView({ kind: "dashboard" })}
        >
          <LayoutGrid size={16} />
        </NavRow>
        <NavRow
          label="Autopilots"
          current={view === "loops"}
          trailing={<LoopsNavStatus />}
          onClick={() => setView({ kind: "loops" })}
        >
          <RefreshDot size={16} />
        </NavRow>
        <NavRow
          label="Machines"
          current={view === "machines"}
          trailing={<MachinesNavStatus />}
          onClick={() => setView({ kind: "machines" })}
        >
          <Server size={16} />
        </NavRow>
      </nav>
      {/* A hairline sets the actions apart from the list under them. */}
      <div aria-hidden className={cx("h-px shrink-0", SIDEBAR_RULE)} />
      {filtering && (
        <div className="flex min-w-0 items-center">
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
      )}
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
