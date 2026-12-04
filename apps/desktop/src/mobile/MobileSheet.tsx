import { type ReactNode, useEffect } from "react";
import { X } from "../ui/icons";
import { cx } from "../ui/primitives";

/** Bottom sheet dialog for touch-first mobile navigation, pickers, and inspections. */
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
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="rc-m-sheet-scrim absolute inset-0 z-50 flex flex-col justify-end bg-bg/70"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cx(
          "rc-m-sheet-panel rc-m-safe-bottom flex w-full flex-col rounded-t-2xl bg-surface shadow-2",
          tall ? "h-[86%]" : "max-h-[82%]",
        )}
      >
        <div className="flex shrink-0 flex-col items-center pt-2 pb-1">
          <span aria-hidden className="h-1 w-10 rounded-full bg-fill-strong" />
        </div>
        <div className="rule-b flex shrink-0 items-center justify-between gap-2 px-4 pt-1 pb-3">
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-semibold text-title3 text-fg">{title}</h2>
            {subtitle && <p className="truncate text-caption text-fg-muted">{subtitle}</p>}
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
      </div>
    </div>
  );
}
