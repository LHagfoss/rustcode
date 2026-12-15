// The scope pill in a Settings page title (docs/desktop.md › Settings on one
// machine or all). The choice is one for the whole panel; All machines offers
// every connected machine and leaves the offline ones alone.
//
// A row whose connected machines disagree draws `MixedChip` instead of one
// value, with each machine's value in its hover card.

import { DropdownMenu } from "radix-ui";
import { createContext, type ReactNode, useContext } from "react";
import { type ScopeBreakdownEntry, SOURCE_LABEL } from "../state/settingsRegistry";
import {
  type ProjectRowState,
  projectPathOn,
  scopeLabel,
  useProjectScope,
  useScope,
  useScopeProjects,
} from "../state/settingsScope";
import { Check, ChevronDown, Layers } from "./icons";
import { MenuContent, menuItem, menuLabel, menuSeparator, Pill, Tooltip } from "./primitives";
import { Action, SettingsTitleMeta } from "./settingsKit";

const THIS = "this";
const ALL = "all";
const ALL_PROJECTS = "";

/**
 * The scope choice as one pill beside the page title: `All projects · This machine` or
 * `Showing · <machine>`, opening a menu with both choices. It shows only when there is a
 * choice to make (a second project or machine) or a scope other than the default is set.
 */
export function SettingsScopePill({ machineOnly = false }: { machineOnly?: boolean }) {
  const { scope, setScope, machines, targets } = useScope();
  const project = useProjectScope((state) => state.project);
  const setProject = useProjectScope((state) => state.setProject);
  const projects = useScopeProjects();
  const remote = machines.filter((machine) => !machine.local);
  const shown =
    scope.mode === "machine" ? machines.find((machine) => machine.host === scope.host) : undefined;
  const offline = scope.mode === "all" ? machines.filter((machine) => !machine.online) : [];
  const skipped =
    project && !machineOnly ? targets.filter((machine) => !projectPathOn(project, machine.host)) : [];
  const choice = projects.length > 0 || remote.length > 0 || scope.mode !== "this" || Boolean(project);
  if (!choice) return null;
  const scopeName = scopeLabel(scope, machines);
  const label = machineOnly ? scopeName : `${project?.name ?? "All projects"} · ${scopeName}`;
  const pickMachine = (value: string) => {
    if (value === ALL) setScope({ mode: "all" });
    else if (value === THIS) setScope({ mode: "this" });
    else setScope({ mode: "machine", host: value.slice("machine:".length) });
  };
  const machineValue = scope.mode === "machine" ? `machine:${scope.host}` : scope.mode === "all" ? ALL : THIS;
  const rows = [
    { value: THIS, label: "This machine" },
    ...remote.map((machine) => ({
      value: `machine:${machine.host}`,
      label: machine.online ? machine.name : `${machine.name} · offline`,
    })),
    ...(machineOnly ? [] : [{ value: ALL, label: "All machines" }]),
  ];
  return (
    <SettingsTitleMeta>
      <DropdownMenu.Root modal={false}>
        <Tooltip
          side="bottom"
          label={
            machineOnly
              ? "These settings belong to the machine you pick."
              : "Server settings change on the machine you pick. App preferences stay on this computer."
          }
        >
          <DropdownMenu.Trigger asChild>
            <Pill
              className="min-w-0 max-w-80"
              aria-label={machineOnly ? `Showing ${label}` : `Applying to ${label}`}
            >
              {shown && !shown.online && <span aria-hidden className="size-1.5 rounded-full bg-warning" />}
              <span className="min-w-0 truncate">{label}</span>
              <ChevronDown size={12} />
            </Pill>
          </DropdownMenu.Trigger>
        </Tooltip>
        <MenuContent align="end" className="w-64">
          {!machineOnly && projects.length > 0 && (
            <>
              <DropdownMenu.Label className={menuLabel}>Project</DropdownMenu.Label>
              {[
                { value: ALL_PROJECTS, label: "All projects" },
                ...projects.map((entry) => ({ value: entry.path, label: entry.name })),
              ].map((entry) => {
                const picked = (project?.path ?? ALL_PROJECTS) === entry.value;
                return (
                  <DropdownMenu.Item
                    key={entry.value || "all"}
                    className={menuItem}
                    onSelect={() => setProject(projects.find((item) => item.path === entry.value) ?? null)}
                  >
                    <Check size={12} className={picked ? "shrink-0" : "shrink-0 opacity-0"} />
                    <span className="min-w-0 truncate">{entry.label}</span>
                  </DropdownMenu.Item>
                );
              })}
              <DropdownMenu.Separator className={menuSeparator} />
            </>
          )}
          <DropdownMenu.Label className={menuLabel}>{machineOnly ? "Showing" : "Machine"}</DropdownMenu.Label>
          {rows.map((row) => {
            const picked = row.value === machineValue;
            return (
              <DropdownMenu.Item key={row.value} className={menuItem} onSelect={() => pickMachine(row.value)}>
                <Check size={12} className={picked ? "shrink-0" : "shrink-0 opacity-0"} />
                <span className="min-w-0 truncate">{row.label}</span>
              </DropdownMenu.Item>
            );
          })}
          {(offline.length > 0 || skipped.length > 0 || (shown && !shown.online)) && (
            <>
              <DropdownMenu.Separator className={menuSeparator} />
              <div className="max-w-[46ch] px-2 py-1 text-caption text-fg-muted leading-normal">
                {shown && !shown.online && (
                  <p className="m-0">
                    {shown.name} is offline: its last values are shown, and a change is not sent.
                  </p>
                )}
                {offline.length > 0 && (
                  <p className="m-0">
                    {offline.map((machine) => machine.name).join(", ")}{" "}
                    {offline.length === 1
                      ? "is offline and keeps its value."
                      : "are offline and keep their values."}
                  </p>
                )}
                {skipped.length > 0 && (
                  <p className="m-0">
                    {skipped.map((machine) => machine.name).join(", ")}{" "}
                    {skipped.length === 1 ? "does not have" : "do not have"} {project?.name}: skipped.
                  </p>
                )}
              </div>
            </>
          )}
        </MenuContent>
      </DropdownMenu.Root>
    </SettingsTitleMeta>
  );
}

const SCOPE_TIP_LIMIT = 6;

function ScopeBreakdownTip({
  heading,
  breakdown,
}: {
  heading?: string;
  breakdown: readonly ScopeBreakdownEntry[];
}) {
  const shown = breakdown.slice(0, SCOPE_TIP_LIMIT);
  const hidden = breakdown.length - shown.length;
  return (
    <span className="flex flex-col gap-0.5">
      {heading && <span className="block font-medium">{heading}</span>}
      {shown.map((entry) => (
        <span key={entry.host || "local"} className="block truncate">
          <span className="font-medium">{entry.name}:</span> {entry.label}
        </span>
      ))}
      {hidden > 0 && <span className="text-caption text-fg-faint">+{hidden} more</span>}
    </span>
  );
}

/** `Mixed` with the layers mark: the connected machines disagree, and the hover card says how. */
export function MixedChip({ breakdown }: { breakdown: ScopeBreakdownEntry[] }) {
  return (
    <Tooltip side="top" label={<ScopeBreakdownTip breakdown={breakdown} />}>
      <span className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-warning/12 px-2 font-medium text-caption text-warning">
        <Layers size={12} />
        Mixed
      </span>
    </Tooltip>
  );
}

/**
 * Where a project row's value comes from (built-in default, the machine, or the project), with
 * the same layers mark and hover card as Mixed, and "Use the machine's value" for an override.
 */
export function SourceChip({ project }: { project: ProjectRowState }) {
  return (
    <span className="flex max-w-full flex-wrap items-center gap-2">
      <Tooltip side="top" label={<ScopeBreakdownTip heading={project.name} breakdown={project.breakdown} />}>
        <span
          className={`inline-flex h-6 shrink-0 items-center gap-1 text-sub ${
            project.source === "project"
              ? "rounded-full bg-accent/12 px-2 font-medium text-accent"
              : "text-fg-muted"
          }`}
        >
          <Layers size={12} />
          {SOURCE_LABEL[project.source]}
        </span>
      </Tooltip>
      {project.clear && (
        <Action quiet size="sm" onClick={() => void project.clear?.()}>
          Use the machine's value
        </Action>
      )}
    </span>
  );
}

export const SharedScopeNotice = createContext(false);

/** The value a row shows: the control, or the Mixed chip above it; with a project, its source. */
export function ScopedValue({
  mixed,
  breakdown,
  project = null,
  children,
}: {
  mixed: boolean;
  breakdown: ScopeBreakdownEntry[];
  project?: ProjectRowState | null;
  children: ReactNode;
}) {
  const shared = useContext(SharedScopeNotice);
  if (project?.readOnly)
    return (
      <div className="flex max-w-full flex-wrap items-center gap-2">
        <span className={shared ? "sr-only" : "max-w-[28ch] text-right text-caption text-fg-muted"}>
          {project.readOnly}
        </span>
        <div inert aria-disabled className="pointer-events-none max-w-full opacity-60">
          {children}
        </div>
      </div>
    );
  return (
    <div className="flex max-w-full flex-wrap items-center gap-2">
      {project ? <SourceChip project={project} /> : mixed && <MixedChip breakdown={breakdown} />}
      {children}
    </div>
  );
}

export { scopeLabel };
