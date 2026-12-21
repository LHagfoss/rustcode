// Shared controls for project folders and sidebar row actions.
import { ContextMenu } from "radix-ui";
import { type HiddenCounts, hasHiddenStatus } from "../state/sidebarRows";
import {
  Check,
  ChevronDown,
  CircleDashed,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  GitPullRequest,
  Plus,
  ShieldQuestion,
} from "./icons";
import { ProjectMark } from "./ProjectMark";
import { ContextMenuSurface, cx, menuItem, Tooltip } from "./primitives";
import { RollingNumber } from "./RollingNumber";
import { SIDEBAR_MARK_COLUMN, SIDEBAR_ROW_RADIUS } from "./sidebarRowStyle";

/** A small icon button in a row's hover slot: 24px, so three of them take the 80px slot. */
export function RowAction({
  label,
  hint,
  onClick,
  children,
}: {
  label: string;
  /** The key that does the same thing, shown on the tooltip. */
  hint?: string;
  onClick: () => void;
  children: React.ReactNode;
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
        className="flex size-6 items-center justify-center rounded-sm text-fg-muted hover:bg-fill hover:text-fg"
      >
        {children}
      </button>
    </Tooltip>
  );
}

const STATUS_PILL =
  "inline-flex h-[18px] shrink-0 items-center gap-0.5 rounded-full px-1.5 font-semibold text-caption leading-none tabular-nums";

/** The status pills a folded group shows for active threads inside it. */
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
      {counts.working > 0 && (
        <span
          role="img"
          aria-label={`${counts.working} ${counts.working === 1 ? "thread is" : "threads are"} working`}
          className={cx(STATUS_PILL, "bg-accent/12 text-accent")}
        >
          <CircleDashed size={10} style={{ animation: "rc-spin 2.4s linear infinite" }} />
          {counts.working}
        </span>
      )}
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

/**
 * A project's folder: its mark and its name, status pills (or its total count when idle) only while
 * folded, the chevron at the end, and a new-thread button on hover just before the chevron, never
 * over it, so the chevron always folds. Its threads' titles start under its name.
 */
export function ProjectHeader({
  label,
  count,
  pullCount = 0,
  open,
  containsCurrent = false,
  hidden,
  onToggle,
  onNew,
  menu,
  hiddenHere = false,
  onHide,
  dragging = false,
}: {
  label: string;
  count: number;
  pullCount?: number;
  open: boolean;
  containsCurrent?: boolean;
  hidden?: HiddenCounts;
  onToggle: (event: React.MouseEvent) => void;
  onNew?: () => void;
  menu?: React.ReactNode;
  /** The folder is hidden on this computer and drawn only because "Show hidden" is on. */
  hiddenHere?: boolean;
  /** Hide the folder on this computer (true) or show it again (false), from its context menu. */
  onHide?: (hide: boolean) => void;
  /** Being dragged to another place: the shared hover fill lets it go. */
  dragging?: boolean;
}) {
  const header = (
    <div
      className={cx("group relative flex h-8 items-center", SIDEBAR_ROW_RADIUS)}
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
          "flex h-full min-w-0 flex-1 items-center gap-2 px-2 text-left font-semibold text-body text-fg",
          SIDEBAR_ROW_RADIUS,
        )}
      >
        <span className={SIDEBAR_MARK_COLUMN}>
          {onHide ? (
            <ProjectMark name={label} size={14} radius="rounded-inline" />
          ) : open ? (
            <FolderOpen size={18} className="text-accent" />
          ) : (
            <Folder size={18} className="text-fg-muted" />
          )}
        </span>
        <span className={cx("flex min-w-0 flex-1 items-center gap-1.5", open && onNew && "pr-6")}>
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
        {!open && (
          <span
            className={cx(
              "flex shrink-0 items-center gap-1.5",
              onNew && "group-hover:opacity-0 group-focus-within:opacity-0",
            )}
          >
            {hasHiddenStatus(hidden) ? (
              <HiddenStatusPills counts={hidden} />
            ) : (
              <RollingNumber value={count} className="font-normal text-fg-muted text-sub tabular-nums" />
            )}
          </span>
        )}
        <ChevronDown
          size={12}
          className={cx(
            "shrink-0 text-fg-muted transition-transform duration-200 ease-snappy",
            !!menu && "group-hover:opacity-0 group-focus-within:opacity-0",
            !open && "-rotate-90",
          )}
        />
      </button>
      {onNew && (
        <span
          data-row-actions
          className={cx(
            "pointer-events-none absolute flex items-center opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
            menu ? "right-0" : "right-7",
          )}
        >
          <RowAction label={`New thread in ${onHide ? "project" : "group"} ${label}`} onClick={onNew}>
            <Plus size={14} />
          </RowAction>
          {menu}
        </span>
      )}
    </div>
  );
  if (!onHide) return header;
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div className={cx(hiddenHere && "opacity-60")}>{header}</div>
      </ContextMenu.Trigger>
      <ContextMenuSurface className="w-[240px]">
        <ContextMenu.Item className={menuItem} onSelect={() => onHide(!hiddenHere)}>
          {hiddenHere ? <Eye size={13} /> : <EyeOff size={13} />}
          {hiddenHere ? "Show on This Computer" : "Hide on This Computer"}
        </ContextMenu.Item>
      </ContextMenuSurface>
    </ContextMenu.Root>
  );
}
