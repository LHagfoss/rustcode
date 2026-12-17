import { DropdownMenu } from "radix-ui";
import { machineName, useMachines } from "../state/machines";
import { useShownThreads } from "../state/sidebarHidden";
import { PREF, usePref } from "../state/sidebarPrefs";
import { useApp } from "../state/store";
import { showMachineHere } from "../state/threadVisibility";
import { Check } from "./icons";
import { menuItem, menuLabel, menuSeparator } from "./primitives";

const NONE: string[] = [];

const mark = (on: boolean) => (on ? <Check size={14} className="ms-auto shrink-0 text-accent" /> : null);

/** The filter menu's rows for threads this computer leaves out: all of them, or one machine's. */
export function HiddenThreadItems() {
  const sessions = useApp((s) => s.sessions);
  const hidden = sessions.length - useShownThreads(sessions).length;
  const [showHidden, setShowHidden] = usePref(PREF.showHidden, false);
  const [shown] = usePref<string[]>(PREF.shownMachines, NONE);
  const machines = useMachines((s) => s.machines);
  return (
    <>
      <DropdownMenu.CheckboxItem
        className={menuItem}
        checked={showHidden}
        disabled={!hidden && !showHidden}
        onCheckedChange={(on) => setShowHidden(on === true)}
        onSelect={(e) => e.preventDefault()}
      >
        Show hidden on this computer{hidden ? ` (${hidden})` : ""}
        {mark(showHidden)}
      </DropdownMenu.CheckboxItem>
      {machines.length > 0 && (
        <>
          <DropdownMenu.Separator className={menuSeparator} />
          <DropdownMenu.Label className={menuLabel}>All threads from</DropdownMenu.Label>
          {machines.map((machine) => {
            const on = shown.includes(machine.id);
            return (
              <DropdownMenu.CheckboxItem
                key={machine.id}
                className={menuItem}
                checked={on}
                onCheckedChange={(next) => showMachineHere(machine.id, next === true)}
                onSelect={(e) => e.preventDefault()}
              >
                <span className="min-w-0 truncate">{machineName(machine)}</span>
                {mark(on)}
              </DropdownMenu.CheckboxItem>
            );
          })}
        </>
      )}
    </>
  );
}

export function MachineScope({ excluded, otherProjects }: { excluded: Set<string>; otherProjects: boolean }) {
  const machines = useMachines((s) => s.machines);
  const failed = useMachines((s) => s.listFailed);
  const error = useMachines((s) => s.error);
  const [, setOnlyProject] = usePref(PREF.onlyProject, false);
  const action = "block max-w-full truncate px-2 py-1 text-left text-accent text-sub hover:underline";
  return (
    <>
      {error && (
        <p role="status" className="px-2 py-1 text-fg-muted text-sub">
          Machine list unavailable
        </p>
      )}
      {machines.map((m) => (
        <div key={m.id}>
          {(failed[m.id] || m.state !== "connected") && (
            <p role="status" className="px-2 py-1 text-fg-muted text-sub">
              {machineName(m)} · Live thread list unavailable
            </p>
          )}
          {excluded.has(m.id) && (
            <button type="button" className={action} onClick={() => showMachineHere(m.id, true)}>
              Show threads from {machineName(m)}
            </button>
          )}
        </div>
      ))}
      {otherProjects && (
        <button type="button" className={action} onClick={() => setOnlyProject(false)}>
          Show all projects
        </button>
      )}
    </>
  );
}
