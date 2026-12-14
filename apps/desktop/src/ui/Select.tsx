import { Select as RadixSelect } from "radix-ui";
import { Check, ChevronDown } from "./icons";
import { cx, menuItem } from "./primitives";

export interface SelectOption {
  value: string;
  label: string;
  detail?: string;
  triggerLabel?: string;
  disabled?: boolean;
}

const EMPTY_OPTION = "__empty__";

/** One choice from a list: every picker that is not a `Segments` or the composer's own. */
export function Select({
  label,
  value,
  options,
  onChange,
  disabled,
  size = "md",
  settings = false,
  className,
}: {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  size?: "sm" | "md";
  settings?: boolean;
  className?: string;
}) {
  return (
    <RadixSelect.Root
      value={value || EMPTY_OPTION}
      disabled={disabled}
      onValueChange={(next) => onChange(next === EMPTY_OPTION ? "" : next)}
    >
      <RadixSelect.Trigger
        aria-label={label}
        className={cx(
          "inline-flex max-w-[min(100%,260px)] min-w-0 items-center gap-1.5 rounded-full bg-fill font-medium text-callout text-fg outline-none enabled:hover:bg-fill-strong disabled:opacity-60 focus:bg-fill-strong data-[state=open]:bg-fill-strong",
          size === "sm" ? "h-6 pr-2 pl-2" : "h-7 pr-2 pl-3",
          settings && "group/picker",
          className,
        )}
      >
        <span className="min-w-0 truncate">
          <RadixSelect.Value>{options.find((o) => o.value === value)?.triggerLabel}</RadixSelect.Value>
        </span>
        <RadixSelect.Icon className="shrink-0 text-fg-muted">
          <ChevronDown
            size={12}
            strokeWidth={2.5}
            className={
              settings
                ? "motion-safe:transition-transform group-data-[state=open]/picker:rotate-180"
                : undefined
            }
          />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content
          position="popper"
          align="end"
          sideOffset={settings ? 4 : 6}
          collisionPadding={8}
          style={{ maxWidth: "min(420px, var(--radix-select-content-available-width))" }}
          className="elevated rounded-menu z-[60] max-h-[min(360px,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden p-2"
        >
          <RadixSelect.Viewport>
            {options.map((o) => (
              <RadixSelect.Item
                key={o.value}
                value={o.value || EMPTY_OPTION}
                disabled={o.disabled}
                className={cx(
                  menuItem,
                  settings && "data-[state=checked]:font-medium",
                  o.disabled && "text-fg-muted",
                )}
                style={{ opacity: o.disabled ? 1 : undefined, overflowWrap: "anywhere" }}
              >
                <RadixSelect.ItemText>{o.label}</RadixSelect.ItemText>
                {o.detail && <span className="ml-auto shrink-0 pl-4 text-callout">{o.detail}</span>}
                <RadixSelect.ItemIndicator
                  className={cx("ml-auto shrink-0", settings ? "pl-3 text-accent" : "text-fg-muted")}
                >
                  <Check size={settings ? 16 : 13} />
                </RadixSelect.ItemIndicator>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}
