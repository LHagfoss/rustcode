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
      className={cx("flex justify-center", flat ? "py-0" : "py-1")}
    >
      <span
        className={cx(
          "flex min-w-0 max-w-full flex-wrap items-baseline gap-x-2 gap-y-0 rounded-xl bg-fill-subtle px-3 py-1 text-callout leading-5 text-fg-muted [&>svg]:self-start [&>svg]:mt-1",
          strong && "text-fg",
        )}
      >
        {children}
      </span>
    </div>
  );
}
