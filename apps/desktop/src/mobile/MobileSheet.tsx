import type { ReactNode } from "react";
import { Drawer } from "vaul";
import { X } from "../ui/icons";
import { cx } from "../ui/primitives";

/** Physics-driven swipe-to-dismiss bottom sheet for mobile navigation, pickers, and inspections. */
export function MobileSheet({
  open,
  title,
  subtitle,
  tall,
  headerAction,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  tall?: boolean;
  headerAction?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Drawer.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-50 bg-bg/70" />
        <Drawer.Content
          aria-describedby={undefined}
          className={cx(
            "rc-m-safe-bottom fixed inset-x-0 bottom-0 z-50 flex w-full flex-col rounded-t-2xl bg-surface shadow-2 outline-none",
            tall ? "h-[86dvh]" : "max-h-[82dvh]",
          )}
        >
          <div className="flex shrink-0 flex-col items-center pt-2 pb-1">
            <Drawer.Handle className="h-1 w-10 rounded-full bg-fill-strong" />
          </div>
          <div className="rule-b flex shrink-0 items-center justify-between gap-2 px-4 pt-1 pb-3">
            <div className="min-w-0 flex-1">
              <Drawer.Title className="truncate font-semibold text-title3 text-fg">{title}</Drawer.Title>
              {subtitle && (
                <Drawer.Description className="truncate text-caption text-fg-muted">
                  {subtitle}
                </Drawer.Description>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {headerAction}
              <button
                type="button"
                aria-label={`Close ${title}`}
                onClick={onClose}
                className="rc-m-tap flex size-9 items-center justify-center rounded-full text-fg-muted active:bg-fill-strong"
              >
                <X size={16} />
              </button>
            </div>
          </div>
          <div className="rc-m-scroll min-h-0 flex-1">{children}</div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
