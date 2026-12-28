import type { ContextMenu, DropdownMenu } from "radix-ui";
import type { SessionSummary } from "../acp/types";
import { currentPlatform } from "../lib/platform";
import {
  machineGlyph,
  machineName,
  machineTint,
  platformIcon,
  selfName,
  useLocalIdentity,
  useMachines,
} from "../state/machines";
import { folderKeyOf } from "../state/sidebarHidden";
import { PREF, usePref } from "../state/sidebarPrefs";
import { LOCAL_HOST } from "../state/threadKeys";
import {
  isShownHere,
  isShownOn,
  showThreadsHere,
  showThreadsThere,
  useVisibility,
} from "../state/threadVisibility";
import { Check, ChevronRight, Eye, EyeOff } from "./icons";
import { DeviceGlyphIcon } from "./MachineGlyph";
import { cx, menuItem, menuSurface, surfaceCollisionPadding } from "./primitives";

/** Which computers list a thread: one item alone, or a submenu of every paired computer. */
export function ShowOnMenu({
  threads,
  Menu,
  Item,
}: {
  threads: readonly SessionSummary[];
  Menu: typeof DropdownMenu | typeof ContextMenu;
  Item: typeof DropdownMenu.Item | typeof ContextMenu.Item;
}) {
  const machines = useMachines((s) => s.machines);
  const local = useLocalIdentity();
  const visibility = useVisibility();
  const ids = threads.map((thread) => thread.id);
  const [hiddenOffline, setHiddenOffline] = usePref<string[]>(PREF.hiddenOffline, []);
  const showOffline = ids.every((id) => !hiddenOffline.includes(id));
  const here = threads.every((thread) => isShownHere(thread, visibility, folderKeyOf));
  const platform = currentPlatform();
  const rows = [
    {
      id: LOCAL_HOST,
      name: "This Computer",
      glyph: local.icon ?? platformIcon(platform === "mac" ? "macos" : platform),
      tint: local.tint,
      shown: here,
      set: () => showThreadsHere(ids, !here),
    },
    ...machines.map((machine) => {
      const shown = threads.every((thread) => isShownOn(thread, machine.id));
      return {
        id: machine.id,
        name: machineName(machine),
        glyph: machineGlyph(machine),
        tint: machineTint(machine),
        shown,
        set: () => void showThreadsThere(ids, machine.id, machineName(machine), !shown),
      };
    }),
  ];
  return (
    <>
      <Item className={menuItem} onSelect={() => showThreadsHere(ids, !here)}>
        {here ? <EyeOff size={13} /> : <Eye size={13} />}
        {here ? "Hide on This Computer" : "Show on This Computer"}
      </Item>
      {machines.length > 0 && (
        <Menu.Sub>
          <Menu.SubTrigger className={menuItem}>
            <Eye size={13} /> Show on
            <ChevronRight size={12} strokeWidth={2.5} className="ml-auto text-fg-faint" />
          </Menu.SubTrigger>
          <Menu.Portal>
            <Menu.SubContent
              sideOffset={4}
              alignOffset={-5}
              collisionPadding={surfaceCollisionPadding}
              className={cx(menuSurface, "min-w-[220px]")}
            >
              {threads.every((thread) => thread.host) && (
                <Item
                  role="menuitemcheckbox"
                  aria-checked={showOffline}
                  className={menuItem}
                  onSelect={() =>
                    setHiddenOffline((prev) =>
                      showOffline ? [...new Set([...prev, ...ids])] : prev.filter((id) => !ids.includes(id)),
                    )
                  }
                >
                  <Eye size={13} /> Show offline copies here
                  {showOffline && <Check size={14} className="ml-auto text-accent" />}
                </Item>
              )}
              {rows.map((row) => (
                <Item
                  key={row.id || "local"}
                  role="menuitemcheckbox"
                  aria-checked={row.shown}
                  aria-label={row.id ? row.name : `${row.name} (${selfName()})`}
                  className={cx(menuItem, "gap-2")}
                  onSelect={row.set}
                >
                  <DeviceGlyphIcon glyph={row.glyph} tint={row.tint} size={13} />
                  <span className="min-w-0 flex-1 truncate">{row.name}</span>
                  {row.shown && <Check size={14} className="shrink-0 text-accent" />}
                </Item>
              ))}
            </Menu.SubContent>
          </Menu.Portal>
        </Menu.Sub>
      )}
    </>
  );
}
