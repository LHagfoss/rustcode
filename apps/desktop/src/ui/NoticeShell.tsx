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
        "mx-auto flex w-fit min-w-0 max-w-full items-center gap-3 text-sub text-fg-muted",
        flat ? "py-0" : "py-1",
      )}
    >
      <span aria-hidden className="h-px w-10 min-w-4 bg-border" />
      <span
        className={cx("flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap", strong && "text-fg")}
      >
        {children}
      </span>
      <span aria-hidden className="h-px w-10 min-w-4 bg-border" />
    </div>
  );
}
