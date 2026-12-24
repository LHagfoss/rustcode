import { DropdownMenu } from "radix-ui";
import { machineName, useMachines } from "../state/machines";
import { folderKeyOf, hideFolderHere, useShownThreads } from "../state/sidebarHidden";
import { PREF, usePref } from "../state/sidebarPrefs";
import { useApp } from "../state/store";
import { legacyFolderKey, showMachineHere } from "../state/threadVisibility";
import { Check, ChevronRight } from "./icons";
import { menuItem, menuLabel, menuSeparator, menuSurface } from "./primitives";

const NONE: string[] = [];

const mark = (on: boolean) => (on ? <Check size={14} className="ms-auto shrink-0 text-accent" /> : null);

/** The filter menu's rows for threads this computer leaves out: all of them, or one machine's. */
export default function HiddenThreadItems() {
  const sessions = useApp((s) => s.sessions);
  const hidden = sessions.length - useShownThreads(sessions).length;
  const [showHidden, setShowHidden] = usePref(PREF.showHidden, false);
  const [hiddenFolders] = usePref<string[]>(PREF.hiddenFolders, NONE);
  const repositories = [
    ...new Set([
      ...hiddenFolders,
      ...sessions.map(folderKeyOf).filter((key) => !hiddenFolders.includes(legacyFolderKey(key))),
    ]),
  ]
    .filter((key) => key.startsWith("remote:") || key.startsWith("name:") || hiddenFolders.includes(key))
    .sort();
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
      {repositories.length > 0 && (
        <DropdownMenu.Sub>
          <DropdownMenu.SubTrigger className={menuItem}>
            Repository visibility
            <ChevronRight size={12} className="ms-auto text-fg-muted" />
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent className={menuSurface} sideOffset={4}>
              {repositories.map((key) => {
                const [, host, ...name] = key.split(":");
                const machine = machines.find((m) => m.id === host);
                const label = key.startsWith("remote:")
                  ? `${name.join(":")} · ${machine ? machineName(machine) : host}`
                  : key.startsWith("all:")
                    ? `${key.slice(4)} · All machines`
                    : key === "no-folder:"
                      ? "No folder"
                      : key.slice(5);
                const visible = !hiddenFolders.includes(key);
                return (
                  <DropdownMenu.CheckboxItem
                    key={key}
                    className={menuItem}
                    checked={visible}
                    onCheckedChange={(on) => hideFolderHere(key, label, on !== true)}
                    onSelect={(e) => e.preventDefault()}
                  >
                    <span className="max-w-56 truncate">{label}</span>
                    {mark(visible)}
                  </DropdownMenu.CheckboxItem>
                );
              })}
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>
      )}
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
