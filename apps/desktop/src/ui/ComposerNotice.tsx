import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";
import { Ellipsis } from "./icons";
import { ChromeButton, cx, MenuContent, menuItem, menuItemDanger } from "./primitives";

export const noticeCard = "min-w-0 rounded-block bg-surface shadow-1 rc-in";

export function NoticeRow({
  title,
  detail,
  actions,
}: {
  title: ReactNode;
  detail?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex min-h-10 min-w-0 items-center gap-2 pr-2 pl-4 text-callout">
      <div className="selectable min-w-0 flex-1 break-words">{title}</div>
      {detail && <span className="shrink-0 text-fg-muted">{detail}</span>}
      {actions && (
        <div className="-mr-1 flex max-w-[65%] flex-wrap items-center justify-end gap-1">{actions}</div>
      )}
    </div>
  );
}

/** A mode of the message being written, inset in the top of the composer's box. */
export function NoticeStrip({
  icon,
  title,
  hint,
  urgent,
  wrap,
  children,
}: {
  icon?: ReactNode;
  title: ReactNode;
  hint?: ReactNode;
  /** The next ⏎ decides something: the strip takes the warning tint. */
  urgent?: boolean;
  /** Read in full on a narrow lane instead of truncating. */
  wrap?: boolean;
  children?: ReactNode;
}) {
  return (
    <div
      className={cx(
        "flex min-h-9 min-w-0 items-center gap-2 pr-2 pl-4 text-callout rc-in",
        urgent ? "text-warning" : "text-fg-muted",
      )}
    >
      {icon && (
        <span aria-hidden className="flex w-4 shrink-0 justify-center">
          {icon}
        </span>
      )}
      <div role="status" className={cx("min-w-0 flex-1 text-fg-muted", wrap ? "break-words" : "truncate")}>
        <span className={urgent ? "text-warning" : "text-fg"}>{title}</span>
        {hint && <span className="ml-2">{hint}</span>}
      </div>
      {children && <div className="flex shrink-0 items-center gap-0.5">{children}</div>}
    </div>
  );
}

export function NoticeMenu({
  label,
  action,
  onSelect,
}: {
  label: string;
  action: string;
  onSelect: () => void;
}) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <ChromeButton label={label}>
          <Ellipsis size={16} />
        </ChromeButton>
      </DropdownMenu.Trigger>
      <MenuContent side="top" align="end">
        <DropdownMenu.Item className={cx(menuItem, menuItemDanger)} onSelect={onSelect}>
          {action}
        </DropdownMenu.Item>
      </MenuContent>
    </DropdownMenu.Root>
  );
}
