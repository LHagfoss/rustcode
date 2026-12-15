import type { ComponentProps } from "react";
import { cx } from "./primitives";

export function NoticeShell({
  children,
  flat,
  strong,
  label,
  ...triggerProps
}: ComponentProps<"div"> & {
  flat?: boolean;
  strong?: boolean;
  label?: string;
}) {
  return (
    <div
      {...triggerProps}
      role="group"
      aria-label={label}
      className={cx("flex min-w-0 items-center gap-3 text-caption text-fg-muted", flat ? "py-0" : "py-1")}
    >
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
      <span
        className={cx("flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap", strong && "text-fg")}
      >
        {children}
      </span>
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
}
