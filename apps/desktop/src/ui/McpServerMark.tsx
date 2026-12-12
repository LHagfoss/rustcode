import { mcpServerLabel } from "../state/mcpServerLabel";
import { ProjectMark } from "./ProjectMark";

/** The server an MCP call went to: its initials, tinted from its name like a project's mark. */
export function McpServerMark({ server, className }: { server: string; className?: string }) {
  return <ProjectMark name={mcpServerLabel(server)} size={14} className={className} />;
}

/** The server's name ahead of what the call did: `GitHub` then `Create issue`. */
export function McpServerName({ server }: { server: string }) {
  return (
    <span className="max-w-[16ch] shrink-0 truncate text-body text-fg-faint">{mcpServerLabel(server)}</span>
  );
}
