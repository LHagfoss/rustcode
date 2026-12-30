import type { ReactNode } from "react";
import { ChevronRight } from "./icons";
import { cx } from "./primitives";

export const messageBubble = "rounded-block px-4 py-3 text-reading";
export const sentBubble = `${messageBubble} bg-message shadow-1`;
export const requestCard = "flex w-full min-w-0 flex-col gap-3 p-3 rc-in";
export const agentCard = "w-full max-w-md rounded-row bg-surface ring-1 ring-inset ring-border";
export const compactRow = "w-fit max-w-[min(100%,36rem)]";
export const activityButton =
  "group -mx-1.5 flex min-h-6 w-fit min-w-0 max-w-[min(calc(100%+0.75rem),36rem)] items-center gap-2 rounded-chip px-1.5 text-left text-callout leading-chat-sub hover:bg-fill-subtle focus-visible:bg-fill-subtle";

export const delegateGroup = "@container w-full min-w-0 max-w-2xl";
export const delegateLimit = 6;
export const stepDetail = "mt-0.5 mb-1 ml-3 border-border border-l pl-5";

const markTone = {
  neutral: "bg-fill-subtle text-fg-muted",
  accent: "bg-accent/10 text-accent",
  success: "bg-success/10 text-success",
  warning: "bg-warning/10 text-warning",
};

export function RowMark({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: keyof typeof markTone;
}) {
  return (
    <span
      aria-hidden
      className={cx("flex size-6 shrink-0 items-center justify-center rounded-chip", markTone[tone])}
    >
      {children}
    </span>
  );
}

export function RequestHeading({
  title,
  id,
  detail,
  children,
}: {
  title: ReactNode;
  id?: string;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <h2 id={id} className="m-0 min-w-0 flex-1 text-body font-semibold text-fg [overflow-wrap:anywhere]">
          {title}
        </h2>
        {children}
      </div>
      {detail && <div className="break-words text-callout text-fg-muted">{detail}</div>}
    </div>
  );
}

export const requestFooter = "flex w-full flex-wrap items-center justify-end gap-2";
export const requestField =
  "flex min-h-9 min-w-0 items-center gap-2 rounded-row bg-fill-subtle px-3 text-callout";

export function RowChevron({ open, end }: { open: boolean; end?: boolean }) {
  return (
    <ChevronRight
      size={14}
      aria-hidden
      className={cx(
        "shrink-0 text-fg-faint group-hover:text-fg-muted motion-safe:transition-transform duration-200 ease-snappy",
        end && "ml-auto",
        open && "rotate-90",
      )}
    />
  );
}

export function TranscriptPair({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-start gap-2 text-left">
      <RowMark>{icon}</RowMark>
      <span className="min-w-0">
        <span className="block font-medium text-callout text-fg leading-6 [overflow-wrap:anywhere]">
          {title}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-sub text-fg-muted leading-5">
          {children}
        </span>
      </span>
    </span>
  );
}
