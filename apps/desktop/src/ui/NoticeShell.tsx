import type { ReactNode } from "react";
import { cx } from "./primitives";

/**
 * Something that happened to the thread (a pull request's news, a delegate finished, it compacted):
 * a small centred pill, as wide as its words, so it never draws a rule across the transcript and the
 * `Worked for` row under it keeps its own.
 */
export function NoticeShell({
  children,
  flat,
  strong,
  label,
}: {
  children: ReactNode;
  flat?: boolean;
  strong?: boolean;
  label?: string;
}) {
  return (
    <div role="separator" aria-label={label} className={cx("flex justify-center", flat ? "py-0" : "py-1")}>
      <span
        className={cx(
          "flex min-w-0 max-w-full items-center gap-1.5 h-6 rounded-full bg-fill-subtle px-3 text-caption text-fg-muted",
          strong && "text-fg",
        )}
      >
        {children}
      </span>
    </div>
  );
}
