import { projectName } from "../acp/types";
import { floatDetails, setPanel, useApp, worktreeOf } from "../state/store";
import { infoCollapsed } from "../state/viewActions";
import { ChevronDown, Folder, GitBranch } from "./icons";
import { Tooltip } from "./primitives";

export default function ThreadWorkspace({ id, cwd }: { id: string; cwd?: string }) {
  const branch = useApp((s) => worktreeOf(s, id)?.branch);
  const visible = useApp((s) => s.panel === "details" && !infoCollapsed(s));
  const label = branch || (cwd && projectName(cwd)) || "Workspace";
  const Icon = branch ? GitBranch : Folder;
  return (
    <Tooltip label={visible ? "Hide thread details" : "Show thread details"}>
      <button
        type="button"
        className="mr-auto flex h-7 min-w-0 max-w-[38%] items-center gap-1 rounded-full px-2 text-sub hover:bg-fill hover:text-fg"
        aria-label={`Thread workspace: ${label}`}
        aria-expanded={visible}
        onClick={() => (visible ? setPanel(null) : floatDetails())}
      >
        <Icon size={13} className="shrink-0" />
        <span className="truncate">{label}</span>
        <ChevronDown size={12} className="shrink-0" />
      </button>
    </Tooltip>
  );
}
