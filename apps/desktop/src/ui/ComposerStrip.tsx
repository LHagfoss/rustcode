import { FolderMenu, PermissionMenu, WorktreeToggle } from "./ComposerFooter";
import { MachineSelector } from "./MachineSelector";

/**
 * The line under a new thread's card: where it will run (the machine, the folder, a new worktree)
 * and, at the end, what it may do without asking. Labels give way with the width (the folder's
 * first), so a narrow window keeps every control and drops what it says. An open thread has no
 * strip: Thread info shows and changes the same things (ui/threadInfo/ThreadInfoBody.tsx).
 */
export function ComposerStrip({
  cwd,
  host,
  draft,
  compact,
}: {
  cwd: Parameters<typeof FolderMenu>[0]["cwd"];
  host: Parameters<typeof FolderMenu>[0]["host"];
  draft: string;
  compact?: boolean;
}) {
  return (
    <div className="rc-composer-dock">
      <div className="rc-composer-footer flex items-center gap-1 text-sub text-fg-muted">
        <div className="flex min-w-0 items-center gap-1">
          <MachineSelector />
          <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border-strong" />
          <FolderMenu cwd={cwd} host={host} />
          <WorktreeToggle draft={draft} compact={compact} />
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <PermissionMenu cwd={cwd} compact={compact} />
        </div>
      </div>
    </div>
  );
}
