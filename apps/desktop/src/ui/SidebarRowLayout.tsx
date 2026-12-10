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

/** A card's height: 8px of padding, a 20px line, the 20px title, the 16px foot, and T3 Code's gaps. */
export const ROW_HEIGHT = 78;

/**
 * Where a row's hover buttons sit: over its status slot, on the row's first line. The slot keeps
 * their room while they show, so the title never runs under them.
 */
export const ROW_ACTIONS: Record<RowVariant, string> = {
  card: "top-2 right-1 h-5",
  folder: "top-1.5 right-1 h-6",
  outline: "top-1.5 right-1 h-6",
  slim: "top-1.5 right-1 h-6",
};

/** The room a row's hover buttons need: Unpin when pinned, then Wake or Unsettle alone, or Snooze and Settle. */
export function rowActionRoom({
  pinned,
  canSnooze,
  wordy,
}: {
  pinned: boolean;
  canSnooze: boolean;
  /** Settle shows its word. */
  wordy: boolean;
}): string {
  if (!canSnooze) return pinned ? "min-w-[52px]" : "min-w-8";
  if (wordy) return pinned ? "min-w-[112px]" : "min-w-[88px]";
  return pinned ? "min-w-[76px]" : "min-w-[52px]";
}

/** Where the rename field sits: over the title, so the row keeps its height while you type. */
export const ROW_RENAME: Record<RowVariant, string> = {
  card: "top-8 inset-x-1",
  folder: "top-1.5 left-8 right-1",
  outline: "top-1.5 left-2 right-1",
  slim: "top-1.5 left-8 right-1",
};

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
const STATUS_TINT: Record<RowStatusKind, string> = {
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

/**
 * A row's status, in its time's place: an icon and a word in the state's tone, and the running
 * turn's clock. A row under another thread keeps the room for its title and shows the icon alone.
 */
export function RowStatusLabel({
  status,
  startedAt,
  iconOnly,
}: {
  status: RowStatus;
  startedAt?: number;
  iconOnly?: boolean;
}) {
  const Icon = statusIcon(status);
  const word = statusWord(status);
  return (
    <span
      title={status.title ? `${word}: ${status.title}` : word}
      className={cx(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium tabular",
        STATUS_TINT[status.kind],
      )}
    >
      <Icon size={14} className={cx("shrink-0", status.kind === "back" && "rc-wake-ring")} />
      <span className={cx(iconOnly && "sr-only")}>{word}</span>
      {!iconOnly && status.kind === "working" && startedAt !== undefined && (
        <span aria-hidden>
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
      title={`#${pull.number} ${state} · ${pull.title}`}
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
  const title = unsynced ? `Runs on ${name}. Your change syncs when ${name} is back.` : `Runs on ${name}`;
  return (
    <span className="flex min-w-0 items-center gap-1.5" title={title}>
      <DeviceGlyphIcon glyph={glyph} tint={host ? machineTint(host) : local.tint} size={14} />
      <span className="min-w-0 truncate">{name}</span>
      {unsynced && <CloudUpload size={12} className="shrink-0" aria-label="Waiting to sync" />}
    </span>
  );
}

const STATUS_SLOT =
  "relative ml-auto flex min-w-8 shrink-0 items-center justify-end gap-1 whitespace-nowrap text-sub text-fg-muted tabular";

/**
 * A thread row's lines, laid out as T3 Code's sidebar does (MIT, `SidebarThreadRow.tsx`):
 * a `card` is its project, its title and its foot; a `folder` row sits under a project's header
 * with its text on the header's; an `outline` row hangs under the thread that started it; and a
 * `slim` row is one line, for the shelves and the compact density.
 */
export function RowLayout({
  variant,
  compact,
  project,
  dim,
  marks,
  title,
  status,
  actionRoom,
  foot,
}: {
  variant: RowVariant;
  /** One line, whatever the variant. */
  compact?: boolean;
  project: string;
  /** A slim row of a shelf: its project's mark is grey until hovered. */
  dim?: boolean;
  /** Small marks before the title, or beside the project on a card. */
  marks?: ReactNode;
  title: ReactNode;
  status: ReactNode;
  /** The room the hover buttons take in the status slot, while they show. */
  actionRoom?: string;
  foot?: ReactNode;
}) {
  const slot = <span className={cx(STATUS_SLOT, actionRoom && `${actionRoom} *:invisible`)}>{status}</span>;
  const footLine = foot && !compact && (
    <span className="mt-0.5 flex h-4 min-w-0 items-center gap-1.5 text-sub text-fg-muted">{foot}</span>
  );
  if (variant === "card") {
    return (
      <span className="flex h-[78px] w-full flex-col px-2 py-2">
        <span className="flex h-5 min-w-0 items-center gap-1.5">
          <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip">
            <ProjectMark name={project} size={14} radius="rounded-inline" />
            <span className="min-w-0 truncate text-fg-muted text-sub">{project}</span>
            {marks}
          </span>
          {slot}
        </span>
        <span className="mt-1 flex h-5 min-w-0 items-center">{title}</span>
        {footLine}
      </span>
    );
  }
  if (variant === "slim") {
    return (
      <span className="flex h-9 w-full items-center gap-2 px-2">
        <span
          className={cx(
            "flex size-5 shrink-0 items-center justify-center transition-opacity duration-150",
            dim &&
              "opacity-40 grayscale group-focus-within:opacity-100 group-focus-within:grayscale-0 group-hover:opacity-100 group-hover:grayscale-0",
          )}
        >
          <ProjectMark name={project} size={14} radius="rounded-inline" />
        </span>
        {marks}
        {title}
        {slot}
      </span>
    );
  }
  return (
    <span
      className={cx(
        "flex w-full flex-col justify-center pr-2",
        footLine ? "h-[54px]" : "h-9",
        variant === "outline" ? "pl-3" : "pl-9",
      )}
    >
      <span className="flex h-6 min-w-0 items-center gap-2">
        {marks}
        {title}
        {slot}
      </span>
      {footLine}
    </span>
  );
}

/** A button in a row's hover slot: an icon, and a word on a card's Settle. */
export function RowButton({
  label,
  hint,
  text,
  onClick,
  children,
}: {
  label: string;
  /** The key that does the same thing, shown on the tooltip. */
  hint?: string;
  text?: string;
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
        {text}
      </button>
    </Tooltip>
  );
}

export const ROW_BUTTON =
  "inline-flex h-full min-w-6 items-center justify-center gap-1 rounded-sm px-1 text-sub text-fg-muted hover:text-fg data-[state=open]:text-fg";
