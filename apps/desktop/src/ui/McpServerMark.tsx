import { mcpServerLabel } from "../state/mcpServerLabel";
import { ChevronRight } from "./icons";
import { projectInitials } from "./ProjectMark";
import { cx } from "./primitives";

/** The server an MCP call went to: its initials on a quiet neutral tile, the size of a row icon. */
export function McpServerMark({ server, className }: { server: string; className?: string }) {
  const name = mcpServerLabel(server);
  return (
    <span
      aria-hidden
      title={name}
      className={cx(
        "flex size-4 shrink-0 items-center justify-center rounded-xs bg-fill-strong font-semibold text-[8px] text-fg-muted uppercase leading-none tracking-tight",
        className,
      )}
    >
      {projectInitials(name)}
    </span>
  );
}

/** The server's name ahead of what the call did: `GitHub › Create issue`. */
export function McpServerName({ server }: { server: string }) {
  return (
    <span className="flex max-w-[18ch] shrink-0 items-center gap-0.5 text-body text-fg-muted">
      <span className="min-w-0 truncate font-medium">{mcpServerLabel(server)}</span>
      <ChevronRight size={12} strokeWidth={2.25} aria-hidden className="shrink-0 text-fg-faint" />
    </span>
  );
}
