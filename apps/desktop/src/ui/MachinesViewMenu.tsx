/** The Machines page's View menu: grid or list, order, and what each machine shows. */

import { DropdownMenu } from "radix-ui";
import {
  MACHINE_LAYOUTS,
  MACHINE_METERS,
  MACHINE_METRICS,
  MACHINE_SORTS,
  type useMachinesDisplay,
} from "../state/machinesDisplay";
import { Check } from "./icons";
import { SlidersHorizontal } from "./iconsExtra";
import { MenuContent, menuItem, menuLabel, menuSeparator, Segments } from "./primitives";
import { Action } from "./settingsKit";

const mark = (on: boolean) => (on ? <Check size={14} className="ms-auto shrink-0 text-accent" /> : null);
const stayOpen = (event: Event) => event.preventDefault();

function Options<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <>
      <DropdownMenu.Label className={menuLabel}>{label}</DropdownMenu.Label>
      <DropdownMenu.RadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
        {options.map((option) => (
          <DropdownMenu.RadioItem
            key={option.value}
            value={option.value}
            className={menuItem}
            onSelect={stayOpen}
          >
            {option.label}
            {mark(option.value === value)}
          </DropdownMenu.RadioItem>
        ))}
      </DropdownMenu.RadioGroup>
    </>
  );
}

export function MachinesViewMenu({ display }: { display: ReturnType<typeof useMachinesDisplay> }) {
  return (
    <>
      <Segments
        size="md"
        label="Layout"
        value={display.layout}
        options={[...MACHINE_LAYOUTS]}
        onChange={display.setLayout}
      />
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <Action size="sm" quiet>
            <SlidersHorizontal size={14} />
            View
          </Action>
        </DropdownMenu.Trigger>
        <MenuContent align="end">
          <Options label="Sort by" value={display.sort} options={MACHINE_SORTS} onChange={display.setSort} />
          <DropdownMenu.Separator className={menuSeparator} />
          <Options
            label="CPU and memory"
            value={display.meter}
            options={MACHINE_METERS}
            onChange={display.setMeter}
          />
          <DropdownMenu.Separator className={menuSeparator} />
          <DropdownMenu.Label className={menuLabel}>Show</DropdownMenu.Label>
          {MACHINE_METRICS.map(({ value, label }) => (
            <DropdownMenu.CheckboxItem
              key={value}
              className={menuItem}
              checked={display.shown.has(value)}
              onCheckedChange={(on) => display.setShown(value, on === true)}
              onSelect={stayOpen}
            >
              {label}
              {mark(display.shown.has(value))}
            </DropdownMenu.CheckboxItem>
          ))}
          <DropdownMenu.Separator className={menuSeparator} />
          <DropdownMenu.CheckboxItem
            className={menuItem}
            checked={display.hideOffline}
            onCheckedChange={(on) => display.setHideOffline(on === true)}
            onSelect={stayOpen}
          >
            Hide offline machines
            {mark(display.hideOffline)}
          </DropdownMenu.CheckboxItem>
        </MenuContent>
      </DropdownMenu.Root>
    </>
  );
}
