import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { SessionSummary } from "../acp/types";
import { byProjectName, projectDrop, sidebarProjects } from "../state/sidebarGroups";
import { LOCAL_HOST } from "../state/threadKeys";
import { ProjectMark } from "./ProjectMark";
import { RowMachine } from "./SidebarRowLayout";

export function ProjectDropTargets({
  list,
  thread,
  items,
  sessions,
}: {
  list: React.RefObject<HTMLElement | null>;
  thread: SessionSummary;
  items: SessionSummary[];
  sessions: SessionSummary[];
}) {
  const [position, setPosition] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const rect = list.current?.getBoundingClientRect();
    if (rect) setPosition({ left: rect.right + 8, top: rect.top });
  }, [list]);
  if (!position) return null;
  const targets = byProjectName(sidebarProjects(items)).flatMap((group) => {
    const move = projectDrop(group, thread, sessions);
    if (move.kind === "none") return [];
    return (
      <div
        key={group.key}
        data-project-id={group.key}
        className="flex items-center gap-2 rounded-md px-2 py-2 text-body data-[drop-into]:bg-accent/10"
      >
        <ProjectMark name={group.label} size={16} radius="rounded-inline" />
        <span className="min-w-0 flex-1 truncate">{group.label}</span>
        {move.kind === "moveMachine" && (
          <span className="text-caption">
            <RowMachine hostId={move.host === LOCAL_HOST ? undefined : move.host} />
          </span>
        )}
      </div>
    );
  });
  if (!targets.length) return null;
  return createPortal(
    <div style={position} className="elevated fixed z-50 max-h-64 w-64 overflow-y-auto p-1 text-fg">
      <div className="px-2 py-1 text-caption text-fg-muted">Move to project</div>
      {targets}
    </div>,
    document.body,
  );
}
