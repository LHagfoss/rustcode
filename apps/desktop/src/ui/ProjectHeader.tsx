// Shared controls for project folders and sidebar row actions.

import type { ProjectGroup } from "../state/sidebarGroups";
import { type HiddenCounts, hasHiddenStatus } from "../state/sidebarRows";
import { useFolders } from "../state/threadFolders";
import {
  Check,
  ChevronDown,
  CircleDashed,
  Folder,
  FolderOpen,
  GitPullRequest,
  Plus,
  ShieldQuestion,
} from "./icons";
import { ProjectIconMenu } from "./ProjectIconMenu";
import { ProjectMark } from "./ProjectMark";
import { cx } from "./primitives";
import { folderIconProject } from "./projectIcons";
import { RollingNumber } from "./RollingNumber";
import { RowButton } from "./SidebarRowLayout";
import { SIDEBAR_MARK_COLUMN, SIDEBAR_ROW_RADIUS } from "./sidebarRowStyle";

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
  group,
  count,
  pullCount = 0,
  open,
  containsCurrent = false,
  hidden,
  onToggle,
  onNew,
  menu,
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
  onNew?: () => void;
  menu?: React.ReactNode;
  /** Being dragged to another place: the shared hover fill lets it go. */
  dragging?: boolean;
}) {
  const cwd = useFolders().find((f) => f.key === group?.key)?.defaultCwd;
  const project = group && folderIconProject(cwd, group.items);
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
          <ProjectMark
            name={label}
            project={project}
            fallback={
              open ? (
                <FolderOpen size={18} className="text-accent" />
              ) : (
                <Folder size={18} className="text-fg-muted" />
              )
            }
          />
        </span>
        <span
          className={cx(
            "flex min-w-0 flex-1 items-center gap-1.5",
            open && onNew && (menu ? "pr-14" : "pr-8"),
          )}
        >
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
              onNew &&
                (menu
                  ? "group-hover:min-w-12 group-focus-within:min-w-12"
                  : "group-hover:min-w-6 group-focus-within:min-w-6"),
            )}
          >
            {hasHiddenStatus(hidden) ? (
              <HiddenStatusPills counts={hidden} />
            ) : count > 0 ? (
              <RollingNumber value={count} className="font-normal text-fg-muted text-sub tabular-nums" />
            ) : null}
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
      {onNew && (
        <span
          data-row-actions
          className={cx(
            "pointer-events-none absolute flex items-center opacity-0 group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100",
            "right-7 gap-0.5",
          )}
        >
          <RowButton label={`New thread in folder ${label}`} onClick={onNew}>
            <Plus size={14} />
          </RowButton>
          {menu}
        </span>
      )}
    </div>
  );
  return <ProjectIconMenu project={project}>{header}</ProjectIconMenu>;
}
