import type { ReactNode } from "react";
import { cx } from "./primitives";
import { TranscriptPair } from "./TranscriptParts";

/** The card every notice above the composer sits on, on the request dock's radius and 14px inset. */
export const noticeCard = "min-w-0 rounded-block bg-surface p-0.5 shadow-1 rc-in";

/** One notice: its mark and title, a quieter line under it, and its actions, which wrap below on a narrow lane. */
export function NoticeRow({
  icon,
  title,
  detail,
  actions,
  beside,
}: {
  icon: ReactNode;
  title: ReactNode;
  detail?: ReactNode;
  actions?: ReactNode;
  /** Short actions that stay beside the text on a narrow lane too. */
  beside?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5">
      <div className={cx("selectable min-w-0 flex-1", beside ? "basis-32" : "basis-56")}>
        <TranscriptPair icon={icon} title={title}>
          {detail}
        </TranscriptPair>
      </div>
      {actions && (
        <div className="-mr-1 ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
          {actions}
        </div>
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
        "mx-2 mt-2 flex min-h-8 min-w-0 items-center gap-2 rounded-row py-1 pr-1 pl-2 text-callout rc-in",
        urgent ? "bg-warning/10" : "bg-fill-subtle",
      )}
    >
      {icon && (
        <span aria-hidden className="flex shrink-0">
          {icon}
        </span>
      )}
      <div role="status" className={cx("min-w-0 flex-1 text-fg-muted", wrap ? "break-words" : "truncate")}>
        <span className="font-medium text-fg">{title}</span>
        {hint && <span className="ml-2">{hint}</span>}
      </div>
      {children && <div className="flex shrink-0 items-center gap-0.5">{children}</div>}
    </div>
  );
}
