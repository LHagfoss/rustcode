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
import {
  nestInset,
  railX,
  rowPad,
  SIDEBAR_MARK_COLUMN,
  SIDEBAR_NEST_STEP,
  SIDEBAR_RAIL,
  SIDEBAR_TEXT_X,
} from "./sidebarRowStyle";

/** A detailed row of two lines: the title's, then where it runs. */
export const ROW_HEIGHT = 50;

/** The room a row's hover buttons need: Unpin when pinned, then Wake or Unsettle alone, or Snooze and Settle. */
export function rowActionRoom({ pinned, canSnooze }: { pinned: boolean; canSnooze: boolean }): string {
  if (!canSnooze) return pinned ? "min-w-12" : "min-w-7";
  return pinned ? "min-w-18" : "min-w-12";
}

/**
 * Where a row's hover buttons sit: over the end of its first line, whose marks and status fade out
 * under them. That end always has their room, so nothing in the row moves as they come and go.
 */
export function RowActions({ compact, children }: { compact?: boolean; children: ReactNode }) {
  return (
    <div
      data-row-actions
      className="absolute right-1 z-1 flex h-6 animate-[rc-fade_120ms_ease-out] items-center"
      style={{ top: rowPad(compact) - 2 }}
    >
      {children}
    </div>
  );
}

/** Where the rename field sits: over the title, so the row keeps its height while you type. */
export function renamePlace({ compact, depth = 0 }: { compact?: boolean; depth?: number }) {
  return { top: rowPad(compact) - 2, left: SIDEBAR_TEXT_X - 6 + depth * SIDEBAR_NEST_STEP, right: 4 };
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

/** A status's icon in its tone: in its label, or in the mark column of a row under its project's header. */
export function RowStatusIcon({ status }: { status: RowStatus }) {
  const Icon = statusIcon(status);
  return (
    <Icon
      size={14}
      className={cx("shrink-0", STATUS_TINT[status.kind], status.kind === "back" && "rc-wake-ring")}
    />
  );
}

/**
 * A row's status, in its time's place: an icon and a word in the state's tone, and the running
 * turn's clock. A `brief` one, on a row under another thread, keeps the room for its title: its word
 * shows only when the thread needs you. One whose mark column already has the icon shows the word alone.
 */
export function RowStatusLabel({
  status,
  startedAt,
  brief,
  wordOnly,
}: {
  status: RowStatus;
  startedAt?: number;
  brief?: boolean;
  wordOnly?: boolean;
}) {
  const word = statusWord(status);
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium tabular",
        STATUS_TINT[status.kind],
      )}
    >
      {!wordOnly && <RowStatusIcon status={status} />}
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
        "flex shrink-0 items-center gap-1 tabular",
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
      {pull.number}
    </span>
  );
}

export function RowMachine({ hostId, unsynced }: { hostId?: string; unsynced?: boolean }) {
  const host = useMachines((s) => s.machines.find((m) => m.id === hostId));
  const local = useLocalIdentity();
  const platform = appPlatform();
  if (hostId && !host) {
    return (
      <span className="flex min-w-0 items-center gap-1">
        <Skeleton className="size-3 shrink-0 rounded-xs" />
        <Skeleton className="h-2.5 w-16 rounded-xs" />
        <span className="sr-only">Loading machine</span>
      </span>
    );
  }
  const name = host ? machineName(host) : (local.displayName ?? selfName());
  const glyph = host
    ? machineGlyph(host)
    : (local.icon ?? platformIcon(platform === "mac" ? "macos" : platform));
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <DeviceGlyphIcon glyph={glyph} tint={host ? machineTint(host) : local.tint} size={14} />
      <span className="min-w-0 truncate">{name}</span>
      {unsynced && <CloudUpload size={12} className="shrink-0" aria-label="Waiting to sync" />}
    </span>
  );
}

const STATUS_SLOT =
  "flex min-w-7 shrink-0 items-center justify-end gap-1 whitespace-nowrap text-sub text-fg-muted tabular";

/**
 * A thread row's lines. The first is its title, then its marks (`end`: its delegates, its pull
 * request and its harness) and its status. A second one, when there is something to say on it,
 * holds where it runs and takes the marks along. A `card` and a `slim` row have their project's
 * mark in the mark column; a `folder` row, whose header already has it, has its `lead` there
 * instead, and an `outline` row leads with its mark under the title of the thread
 * that started it, where a rail from that thread's own mark (`parent`) ties them together. Every title starts on the same edge.
 */
export function RowLayout({
  variant,
  depth = 0,
  parent,
  compact,
  project,
  dim,
  lead,
  marks,
  title,
  status,
  actionRoom,
  acting,
  meta,
  end,
}: {
  variant: RowVariant;
  /** How far under another thread it is nested. */
  depth?: number;
  /** Rows hang from it: their rail starts under its mark. */
  parent?: boolean;
  /** One line, whatever the variant. */
  compact?: boolean;
  project: string;
  /** A row of a shelf: its project's mark is grey until hovered. */
  dim?: boolean;
  /** What a `folder` or `outline` row has in the mark column. */
  lead?: ReactNode;
  /** Small marks before the title. */
  marks?: ReactNode;
  title: ReactNode;
  status: ReactNode;
  /** The room the first line's end keeps for the hover buttons. */
  actionRoom?: string;
  /** The hover buttons show, in place of the first line's end. */
  acting?: boolean;
  /** Where it runs, for the second line. */
  meta?: ReactNode;
  end?: ReactNode;
}) {
  const named = variant === "card";
  const nested = depth > 0;
  const second = !compact && variant !== "slim" && (named || !!meta);
  return (
    <span
      className="relative flex w-full items-start gap-2 px-2"
      style={{ paddingBlock: rowPad(compact), paddingLeft: nestInset(depth) + 8 }}
    >
      {parent && (
        <span
          aria-hidden
          className={cx(SIDEBAR_RAIL, "bottom-0")}
          style={{ left: railX(depth), top: rowPad(compact) + 20 }}
        />
      )}
      <span
        className={cx(
          nested ? "flex h-5 w-3.5 shrink-0 items-center justify-center" : SIDEBAR_MARK_COLUMN,
          "transition-opacity duration-150",
          dim &&
            "opacity-50 grayscale group-focus-within:opacity-100 group-focus-within:grayscale-0 group-hover:opacity-100 group-hover:grayscale-0",
        )}
      >
        {(named || variant === "slim") && <ProjectMark name={project} size={14} radius="rounded-inline" />}
        {(variant === "folder" || variant === "outline") && lead}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          {marks}
          {title}
          <span
            className={cx(
              "ml-auto flex shrink-0 items-center justify-end gap-1.5 transition-opacity duration-120",
              actionRoom,
              acting && "opacity-0",
            )}
          >
            {!second && end}
            <span className={STATUS_SLOT}>{status}</span>
          </span>
        </span>
        {second && (
          <span className="mt-0.5 flex h-4 min-w-0 items-center gap-1.5 text-fg-muted text-sub">
            {named && <span className="min-w-0 truncate">{project}</span>}
            {named && meta && <span aria-hidden>·</span>}
            {meta}
            <span className="ml-auto flex shrink-0 items-center gap-1.5">{end}</span>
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

export const ROW_BUTTON =
  "flex size-6 items-center justify-center rounded-xs text-fg-muted hover:bg-fill hover:text-fg active:bg-fill-strong data-[state=open]:bg-fill data-[state=open]:text-fg";
