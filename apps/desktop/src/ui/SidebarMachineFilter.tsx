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
export default function HiddenThreadItems() {
  const sessions = useApp((s) => s.sessions);
  const hidden = sessions.length - useShownThreads(sessions).length;
  const [showHidden, setShowHidden] = usePref(PREF.showHidden, false);
  const [hiddenMachines] = usePref<string[]>(PREF.hiddenMachines, NONE);
  const machines = useMachines((s) => s.machines);
  const failed = useMachines((s) => s.listFailed);
  const error = useMachines((s) => s.error);
  return (
    <>
      {error && <DropdownMenu.Label className={menuLabel}>Machine list unavailable</DropdownMenu.Label>}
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
            const on = !hiddenMachines.includes(machine.id);
            return (
              <DropdownMenu.CheckboxItem
                key={machine.id}
                className={menuItem}
                checked={on}
                onCheckedChange={(next) => showMachineHere(machine.id, next === true)}
                onSelect={(e) => e.preventDefault()}
              >
                <span className="min-w-0 truncate">{machineName(machine)}</span>
                {(failed[machine.id] || machine.state !== "connected") && (
                  <span className="text-sub text-fg-muted">Live list unavailable</span>
                )}
                {mark(on)}
              </DropdownMenu.CheckboxItem>
            );
          })}
        </>
      )}
    </>
  );
}
