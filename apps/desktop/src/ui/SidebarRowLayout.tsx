import { type ReactNode, useEffect, useState } from "react";
import type { PullRequest } from "../acp/rustcode";
import { appPlatform } from "../lib/platform";
import {
  machineGlyph,
  machineName,
  machineTint,
  platformIcon,
  selfName,
  useLocalIdentity,
  useMachines,
} from "../state/machines";
import { pullState } from "../state/pulls";
import { type RowStatus, type RowStatusKind, type RowVariant, workingLabel } from "../state/sidebarRows";
import {
  AlarmClock,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CloudUpload,
  Eye,
  GitMerge,
  GitPullRequestArrow,
  GitPullRequestClosed,
  GitPullRequestDraft,
  MessageCircleQuestion,
  ShieldQuestion,
} from "./icons";
import { DeviceGlyphIcon } from "./MachineGlyph";
import { ProjectMark } from "./ProjectMark";
import { cx, Skeleton, Tooltip } from "./primitives";
import type { IconProject } from "./projectIcons";
import { nestInset, ROW_BUTTON, ROW_PAD, railX, SIDEBAR_RAIL, SIDEBAR_TEXT_X } from "./sidebarRowStyle";

const TITLE_OFFSET = 24;
const rowHeight = (variant: RowVariant) =>
  ROW_PAD * 2 + (variant === "card" ? TITLE_OFFSET + 38 : variant === "folder" ? 38 : 20);

/** The room a row's hover buttons need: Unpin when pinned, then Wake or Unsettle alone, or Snooze and Settle. */
export function rowActionRoom({ pinned, canSnooze }: { pinned: boolean; canSnooze: boolean }): string {
  if (!canSnooze) return pinned ? "min-w-12" : "min-w-8";
  return pinned ? "min-w-18" : "min-w-12";
}

/**
 * Where a row's hover buttons sit: over the end of its first line, whose marks and status fade out
 * under them. The title yields space to the buttons on hover.
 */
export function RowActions({ children }: { children: ReactNode }) {
  return (
    <div
      data-row-actions
      className="absolute right-1 z-1 flex h-6 animate-[rc-fade_120ms_ease-out] items-center rounded-md border border-border bg-surface-2 shadow-1"
      style={{ top: ROW_PAD - 2 }}
    >
      {children}
    </div>
  );
}

/** Where the rename field sits: over the title, so the row keeps its height while you type. */
export function renamePlace({ variant, depth = 0 }: { variant: RowVariant; depth?: number }) {
  return { top: ROW_PAD - 2 + (variant === "card" ? TITLE_OFFSET : 0), left: nestInset(depth) + 2, right: 4 };
}

/** A running turn's clock, ticking on its own so the row does not re-render every second. */
export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{workingLabel(now - since)}</>;
}

/** The tone a row's status takes, by what it says: the page's own tone tokens, never a new one. */
export const STATUS_TINT: Record<RowStatusKind, string> = {
  needs: "text-status-needs",
  working: "text-status-working",
  waiting: "text-fg-muted",
  failed: "text-danger",
  completed: "text-success",
  back: "text-warning",
  review: "text-accent",
};

function statusIcon(status: RowStatus) {
  switch (status.kind) {
    case "needs":
      return status.approval ? ShieldQuestion : MessageCircleQuestion;
    case "working":
      return CircleDashed;
    case "waiting":
      return CircleDot;
    case "failed":
      return CircleAlert;
    case "completed":
      return CircleCheck;
    case "back":
      return AlarmClock;
    case "review":
      return Eye;
  }
}

/** What a row's status says in a word. */
export function statusWord(status: RowStatus): string {
  if (status.kind === "needs") return status.approval ? "Approval" : "Input";
  if (status.kind === "back") return "Woke";
  return status.label;
}

/** A status's icon in its tone. */
function RowStatusIcon({ status }: { status: RowStatus }) {
  const Icon = statusIcon(status);
  return (
    <Icon
      size={14}
      className={cx("shrink-0", STATUS_TINT[status.kind], status.kind === "back" && "rc-wake-ring")}
      style={status.kind === "working" ? { animation: "rc-spin 2.4s linear infinite" } : undefined}
    />
  );
}

/**
 * A row's status, in its time's place: an icon and a word in the state's tone, and the running
 * turn's clock. A `brief` one, on a row under another thread, keeps the room for its title: its word
 * shows only when the thread needs you.
 */
export function RowStatusLabel({
  status,
  startedAt,
  brief,
}: {
  status: RowStatus;
  startedAt?: number;
  brief?: boolean;
}) {
  const word = statusWord(status);
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium tabular",
        STATUS_TINT[status.kind],
      )}
    >
      <RowStatusIcon status={status} />
      <span className={cx(brief && status.kind !== "needs" && "sr-only")}>{word}</span>
      {status.kind === "working" && startedAt !== undefined && (
        <span aria-hidden className={cx(brief && "min-w-6 text-right font-normal text-fg-muted")}>
          <Elapsed since={startedAt} />
        </span>
      )}
    </span>
  );
}

/** The mark of what a pull request is: open, merged, closed, or still a draft. */
export function PullMark({ pull }: { pull: PullRequest }) {
  const state = pullState(pull);
  const Icon =
    state === "merged"
      ? GitMerge
      : state === "closed"
        ? GitPullRequestClosed
        : state === "draft"
          ? GitPullRequestDraft
          : GitPullRequestArrow;
  return (
    <span
      role="img"
      aria-label={`Pull request #${pull.number}: ${state}`}
      className={cx(
        "inline-flex shrink-0 items-center gap-1 font-medium text-caption tabular",
        state === "merged"
          ? "text-accent"
          : state === "closed"
            ? "text-danger"
            : state === "draft"
              ? "text-fg-muted"
              : "text-success",
      )}
    >
      <Icon size={12} />
      <span>#{pull.number}</span>
    </span>
  );
}

export function RowMachine({
  hostId,
  unsynced,
  iconOnly = !hostId,
}: {
  hostId?: string;
  unsynced?: boolean;
  iconOnly?: boolean;
}) {
  const host = useMachines((s) => s.machines.find((m) => m.id === hostId));
  const local = useLocalIdentity();
  const platform = appPlatform();
  if (hostId && !host) {
    return (
      <span className="flex min-w-0 items-center gap-1">
        <Skeleton className="size-3 shrink-0 rounded-xs" />
        {!iconOnly && <Skeleton className="h-2.5 w-16 rounded-xs" />}
        <span className="sr-only">Loading machine</span>
      </span>
    );
  }
  const name = host ? machineName(host) : (local.displayName ?? selfName());
  const glyph = host
    ? machineGlyph(host)
    : (local.icon ?? platformIcon(platform === "mac" ? "macos" : platform));
  return (
    <span className={cx("flex min-w-0 items-center gap-1", iconOnly ? "shrink-0" : "max-w-[35%] shrink-0")}>
      <DeviceGlyphIcon glyph={glyph} tint={host ? machineTint(host) : local.tint} size={14} />
      <span className={iconOnly ? "sr-only" : "min-w-0 truncate"}>{name}</span>
      {unsynced && <CloudUpload size={12} className="shrink-0" aria-label="Waiting to sync" />}
    </span>
  );
}

const STATUS_SLOT =
  "flex min-w-8 shrink-0 items-center justify-end gap-1 whitespace-nowrap text-sub text-fg-muted tabular";

export function RowLayout({
  variant,
  depth = 0,
  parent,
  compact,
  project,
  iconProject,
  dim,
  model,
  marks,
  title,
  status,
  branch,
  actionRoom,
  acting,
  meta,
  end,
}: {
  variant: RowVariant;
  /** How far under another thread it is nested. */
  depth?: number;
  /** Rows hang from it: their rail starts below its last line. */
  parent?: boolean;
  /** One line, whatever the variant. */
  compact?: boolean;
  project: string;
  iconProject?: IconProject;
  /** A row of a shelf: its project's mark is grey until hovered. */
  dim?: boolean;
  model?: ReactNode;
  /** Small marks after the title. */
  marks?: ReactNode;
  title: ReactNode;
  status: ReactNode;
  branch?: ReactNode;
  /** The room the first line's end keeps for the hover buttons. */
  actionRoom?: string;
  /** The hover buttons show, in place of the first line's end. */
  acting?: boolean;
  /** Where it runs, for the footer. */
  meta?: ReactNode;
  end?: ReactNode;
}) {
  const detailed = !compact && (variant === "card" || variant === "folder");

  return (
    <span
      className="relative flex w-full items-start gap-2 pr-2"
      style={{
        paddingBlock: ROW_PAD,
        paddingLeft: nestInset(depth) + (variant === "folder" ? SIDEBAR_TEXT_X : 8),
      }}
    >
      {parent && (
        <span
          aria-hidden
          className={cx(SIDEBAR_RAIL, "bottom-0")}
          style={{ left: railX(depth), top: rowHeight(compact ? "slim" : variant) - ROW_PAD }}
        />
      )}
      <span className="min-w-0 flex-1">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          {(variant === "card" || variant === "slim") && (
            <span
              className={cx(
                "flex h-5 shrink-0 items-center",
                dim && "opacity-50 grayscale group-hover:opacity-100 group-hover:grayscale-0",
              )}
            >
              <ProjectMark name={project} project={iconProject} size={16} radius="rounded-inline" />
            </span>
          )}
          {variant === "card" ? (
            <span dir="auto" className="min-w-0 truncate text-caption text-fg-muted">
              {project}
            </span>
          ) : (
            title
          )}
          {marks}
          <span
            className={cx(
              "ml-auto flex h-5 shrink-0 items-center justify-end gap-1.5 transition-opacity duration-120",
              acting && actionRoom,
              acting && "opacity-0",
            )}
          >
            {!detailed && end}
            <span className={STATUS_SLOT}>{status}</span>
          </span>
        </span>
        {variant === "card" && (
          <span className="mt-1 flex h-5 min-w-0 items-center gap-1.5 overflow-x-clip">{title}</span>
        )}
        {detailed && (
          <span className="mt-0.5 flex h-4 min-w-0 items-center gap-1.5 text-caption text-fg-muted">
            {meta}
            {branch}
            <span className="ml-auto flex min-w-0 max-w-[50%] items-center gap-1.5">
              {end}
              {model}
            </span>
          </span>
        )}
      </span>
    </span>
  );
}

/** A button in a row's hover slot. */
export function RowButton({
  label,
  hint,
  onClick,
  children,
}: {
  label: string;
  /** The key that does the same thing, shown on the tooltip. */
  hint?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip label={hint ? `${label} (${hint})` : label}>
      <button
        type="button"
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          onClick();
        }}
        className={ROW_BUTTON}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/** Where the thread list will be: placeholders at the same insets and heights as the rows. */
const SKELETON_ROWS = [72, 56, 84, 64, 48, 76, 60];
export function ThreadRowsSkeleton({ compact }: { compact: boolean }) {
  return (
    <div className="flex flex-col" role="status" aria-label="Loading threads">
      {SKELETON_ROWS.map((w, i) => (
        <div
          key={i}
          className="flex flex-col justify-center gap-2 px-2"
          style={{ height: rowHeight(compact ? "slim" : "card") }}
        >
          <div className="flex items-center gap-1.5">
            <Skeleton className="size-4 rounded-inline" />
            <Skeleton
              className={compact ? "h-3" : "h-2 w-14"}
              style={compact ? { width: `${w}%` } : undefined}
            />
          </div>
          {!compact && (
            <>
              <Skeleton className="h-3" style={{ width: `${w}%` }} />
              <Skeleton className="h-2" style={{ width: `${Math.round(w * 0.45)}%` }} />
            </>
          )}
        </div>
      ))}
    </div>
  );
}
