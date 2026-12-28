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
      role="group"
      {...triggerProps}
      aria-label={label}
      className={cx(
        "flex w-fit min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap text-caption text-fg-faint",
        flat ? "py-0" : "py-1",
        strong && "text-fg-muted",
      )}
    >
      {children}
    </div>
  );
}
