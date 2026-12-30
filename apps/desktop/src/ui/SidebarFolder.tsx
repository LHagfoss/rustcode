import type { ProjectGroup } from "../state/sidebarGroups";
import { startNewThreadFromContext } from "../state/threadOpen";
import { Fold } from "./Fold";
import { ProjectHeader } from "./ProjectHeader";
import { cx } from "./primitives";
import { SIDEBAR_ROW_LIFTED } from "./sidebarRowStyle";

export function SidebarFolder({
  group: p,
  section,
  open: projectOpen,
  dragging,
  pullCount,
  current,
  toggle,
  pick,
  keepOpen,
  children,
}: {
  group: ProjectGroup;
  section: string;
  open: boolean;
  dragging: boolean;
  pullCount: number;
  current: boolean;
  toggle: (key: string, shift?: boolean) => void;
  pick: (ids: string[]) => void;
  keepOpen: boolean;
  children: React.ReactNode;
}) {
  return (
    <div
      key={p.key}
      data-project-id={p.key}
      data-thread-folder={section === "threads" ? "" : undefined}
      data-drop-label={p.label}
      className={cx(
        dragging && SIDEBAR_ROW_LIFTED,
        "relative mb-1 rounded-lg last:mb-0 data-[drop-into]:bg-surface data-[drop-into]:ring-1 data-[drop-into]:ring-inset data-[drop-into]:ring-accent/40",
      )}
    >
      <ProjectHeader
        label={p.label}
        group={p}
        onPickThreads={(ids) => {
          if (!projectOpen) toggle(`project:${p.key}`);
          pick(ids);
        }}
        count={p.items.length}
        pullCount={pullCount}
        hidden={p.hidden}
        open={projectOpen}
        containsCurrent={current}
        onToggle={(event) => toggle(`project:${p.key}`, event.shiftKey)}
        onNew={() => startNewThreadFromContext(p.key)}
        dragging={dragging}
      />
      <Fold open={projectOpen || keepOpen} className="pt-1">
        {p.items.length ? (
          children
        ) : (
          <div data-drag-part className="px-2 py-1 text-fg-muted text-sub">
            No threads yet
          </div>
        )}
      </Fold>
    </div>
  );
}
