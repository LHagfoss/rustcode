import { FolderMenu, PermissionMenu, WorktreeToggle } from "./ComposerFooter";
import { MachineSelector } from "./MachineSelector";
import { ModelPicker } from "./ModelPicker";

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
    <div className="rc-composer-dock w-full">
      <div className="rc-composer-footer flex flex-wrap items-center gap-1 text-sub text-fg-muted">
        <div className="flex min-w-0 items-center gap-1">
          <MachineSelector />
          <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border-strong first:hidden" />
          <FolderMenu cwd={cwd} host={host} />
          <WorktreeToggle draft={draft} />
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1.5">
          <ModelPicker />
          <PermissionMenu cwd={cwd} compact={compact} />
        </div>
      </div>
    </div>
  );
}
