import type { ThreadState } from "../state/thread";
import { FolderMenu, OrphanThreadMachineChip, PermissionMenu, WorktreeToggle } from "./ComposerFooter";
import { GitBranch } from "./icons";
import { MachineSelector } from "./MachineSelector";
import { Tooltip } from "./primitives";
import type { useFooterReveal } from "./useFooterReveal";

/**
 * The line under the card: where this thread works (its machine, its folder, its worktree or
 * branch) and, at the end, what it may do without asking. Labels give way with the width (the
 * folder's first), so a narrow window keeps every control and drops what it says.
 */
export function ComposerStrip({
  thread,
  cwd,
  host,
  draft,
  compact,
  zone,
}: {
  thread?: ThreadState;
  cwd: Parameters<typeof FolderMenu>[0]["cwd"];
  host: Parameters<typeof FolderMenu>[0]["host"];
  draft: string;
  compact?: boolean;
  zone: ReturnType<typeof useFooterReveal>["zone"];
}) {
  return (
    <div className="rc-composer-dock" {...zone}>
      <div className="rc-composer-footer flex items-center gap-4 text-caption text-fg-muted">
        <div className="flex min-w-0 items-center gap-1">
          <MachineSelector thread={thread} />
          {thread && <OrphanThreadMachineChip host={host} />}
          <FolderMenu thread={thread} cwd={cwd} host={host} />
          {!thread && <WorktreeToggle draft={draft} compact={compact} />}
          {thread?.worktree && (
            <Tooltip side="bottom" label={thread.worktree.path}>
              <span className="flex h-7 max-w-[220px] shrink-0 items-center gap-1.5 rounded-full px-2 text-fg-muted @max-xl/composer:hidden">
                <GitBranch size={14} className="shrink-0" />
                <span className="truncate">{thread.worktree.branch}</span>
              </span>
            </Tooltip>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <PermissionMenu threadId={thread?.id} cwd={thread ? undefined : cwd} compact={compact} />
        </div>
      </div>
    </div>
  );
}
