// Shared controls for project folders and sidebar row actions.

import { ContextMenu, DropdownMenu } from "radix-ui";
import { lazy, Suspense } from "react";
import type { ProjectGroup } from "../state/sidebarGroups";
import { type HiddenCounts, hasHiddenStatus } from "../state/sidebarRows";
import {
  Check,
  ChevronDown,
  CircleDashed,
  Ellipsis,
  Folder,
  FolderOpen,
  GitPullRequest,
  Plus,
  ShieldQuestion,
} from "./icons";
import { ContextMenuSurface, cx, MenuContent } from "./primitives";
import { RollingNumber } from "./RollingNumber";
import { RowButton } from "./SidebarRowLayout";
import { ROW_BUTTON, SIDEBAR_MARK_COLUMN, SIDEBAR_ROW_RADIUS } from "./sidebarRowStyle";

const FolderMenuItems = lazy(() => import("./FolderMenu"));

const STATUS_PILL =
  "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full px-1.5 font-semibold text-caption leading-none tabular-nums";

export function WorkingPill({ count }: { count: number }) {
  return count > 0 ? (
    <span
      role="img"
      aria-label={`${count} ${count === 1 ? "thread is" : "threads are"} working`}
      className={cx(STATUS_PILL, "bg-accent/12 text-accent")}
    >
      <CircleDashed size={10} style={{ animation: "rc-spin 2.4s linear infinite" }} />
      {count}
    </span>
  ) : null;
}

/** The status pills a group shows for active threads inside it. */
export function HiddenStatusPills({ counts }: { counts?: HiddenCounts }) {
  if (!hasHiddenStatus(counts)) return null;
  return (
    <span className="flex shrink-0 items-center gap-1">
      {counts.needs > 0 && (
        <span
          role="img"
          aria-label={`${counts.needs} ${counts.needs === 1 ? "thread needs" : "threads need"} you`}
          className={cx(STATUS_PILL, "bg-warning/14 text-warning")}
        >
          <ShieldQuestion size={10} />
          {counts.needs}
        </span>
      )}
      <WorkingPill count={counts.working} />
      {counts.finished > 0 && (
        <span
          role="img"
          aria-label={`${counts.finished} ${counts.finished === 1 ? "thread" : "threads"} finished`}
          className={cx(STATUS_PILL, "bg-success/12 text-success")}
        >
          <Check size={10} />
          {counts.finished}
        </span>
      )}
    </span>
  );
}

export function ProjectHeader({
  label,
  group,
  count,
  pullCount = 0,
  open,
  containsCurrent = false,
  hidden,
  onToggle,
  onNew,
  onPickThreads,
  dragging = false,
}: {
  label: string;
  group?: ProjectGroup;
  count: number;
  pullCount?: number;
  open: boolean;
  containsCurrent?: boolean;
  hidden?: HiddenCounts;
  onToggle: (event: React.MouseEvent) => void;
  onPickThreads?: (ids: string[]) => void;
  onNew?: () => void;
  /** Being dragged to another place: the shared hover fill lets it go. */
  dragging?: boolean;
}) {
  const remaining = count - (hidden ? hidden.needs + hidden.working + hidden.finished : 0);
  const header = (
    <div
      className={cx("group relative flex h-8 items-center", SIDEBAR_ROW_RADIUS)}
      data-drag-part
      data-glide-row={dragging ? undefined : ""}
      data-glide-current={!open && containsCurrent && !dragging ? "" : undefined}
    >
      <button
        type="button"
        onClick={onToggle}
        data-project-handle
        aria-expanded={open}
        aria-description={!open && containsCurrent ? "Contains the open thread" : undefined}
        className={cx(
          "flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left font-semibold text-body text-fg active:bg-fill-strong",
          SIDEBAR_ROW_RADIUS,
        )}
      >
        <span className={SIDEBAR_MARK_COLUMN}>
          {open ? (
            <FolderOpen size={18} className="text-accent" />
          ) : (
            <Folder size={18} className="text-fg-muted" />
          )}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <span dir="auto" className="min-w-0 truncate">
            {label}
          </span>
          {pullCount > 0 && (
            <span
              role="img"
              aria-label={`${pullCount} open pull ${pullCount === 1 ? "request" : "requests"}`}
              className="flex h-4 shrink-0 items-center gap-0.5 rounded-full bg-fill-subtle px-1 font-normal text-caption text-fg-muted tabular-nums"
            >
              <GitPullRequest size={12} />
              {pullCount}
            </span>
          )}
        </span>
        {(count > 0 || onNew) && (
          <span
            className={cx(
              "flex shrink-0 items-center gap-1.5",
              onNew && !dragging && "group-hover:opacity-0 group-has-[:focus-visible]:opacity-0",
              onNew &&
                !dragging &&
                (group
                  ? "group-hover:min-w-12 group-has-[:focus-visible]:min-w-12"
                  : "group-hover:min-w-6 group-has-[:focus-visible]:min-w-6"),
            )}
          >
            <HiddenStatusPills counts={hidden} />
            {remaining > 0 && (
              <RollingNumber value={remaining} className="font-normal text-fg-muted text-sub tabular-nums" />
            )}
          </span>
        )}
        <ChevronDown
          size={12}
          className={cx(
            "shrink-0 text-fg-muted transition-transform duration-200 ease-snappy",
            !open && "-rotate-90",
          )}
        />
      </button>
      {onNew && !dragging && (
        <span
          data-row-actions
          className={cx(
            "pointer-events-none absolute flex items-center opacity-0 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
            "right-7 gap-0.5",
          )}
        >
          <RowButton label={`New thread in folder ${label}`} onClick={onNew}>
            <Plus size={14} />
          </RowButton>
          {group && (
            <DropdownMenu.Root modal={false}>
              <DropdownMenu.Trigger asChild>
                <button type="button" aria-label={`Folder actions for ${label}`} className={ROW_BUTTON}>
                  <Ellipsis size={16} />
                </button>
              </DropdownMenu.Trigger>
              <MenuContent align="end">
                <Suspense fallback={null}>
                  <FolderMenuItems group={group} onPickThreads={onPickThreads} Menu={DropdownMenu} />
                </Suspense>
              </MenuContent>
            </DropdownMenu.Root>
          )}
        </span>
      )}
    </div>
  );
  if (!group) return header;
  return (
    <ContextMenu.Root modal={false}>
      <ContextMenu.Trigger asChild>{header}</ContextMenu.Trigger>
      <ContextMenuSurface>
        <Suspense fallback={null}>
          <FolderMenuItems group={group} onPickThreads={onPickThreads} Menu={ContextMenu} />
        </Suspense>
      </ContextMenuSurface>
    </ContextMenu.Root>
  );
}
