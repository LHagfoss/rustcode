import type { ProjectGroup } from "../state/sidebarGroups";
import { Fold } from "./Fold";
import { newGroupThread } from "./FolderControls";
import { useGroupIcon } from "./GroupIcon";
import { ProjectHeader } from "./ProjectHeader";
import { cx } from "./primitives";
import { SIDEBAR_ROW_LIFTED } from "./sidebarRowStyle";
import { foldKey } from "./useProjectFolds";

export function SidebarFolder({
  inline,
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
  inline: boolean;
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
  const { color } = useGroupIcon(p.key);
  const tone =
    { Blue: "accent", Green: "success", Gold: "warning", Red: "danger", Gray: "text-muted" }[color] ??
    "accent";
  if (p.single) return <div data-project-id={p.key}>{children}</div>;
  return (
    <div
      style={
        inline
          ? ({
              "--group-color": `var(--rc-${tone})`,
              "--group-rail": "color-mix(in srgb,var(--group-color) 45%,transparent)",
              backgroundColor: dragging ? undefined : "color-mix(in srgb,var(--group-color) 6%,transparent)",
            } as React.CSSProperties)
          : undefined
      }
      key={p.key}
      data-project-id={p.parked ? undefined : p.key}
      data-thread-folder={section === "threads" ? "" : undefined}
      data-drop-label={p.label}
      className={cx(
        dragging && SIDEBAR_ROW_LIFTED,
        "relative mb-1 rounded-lg last:mb-0 data-[drop-into]:bg-surface data-[drop-into]:ring-1 data-[drop-into]:ring-inset data-[drop-into]:ring-accent/40",
      )}
    >
      <ProjectHeader
        inline={inline}
        label={p.label}
        group={p}
        onPickThreads={(ids) => {
          if (!projectOpen) toggle(foldKey(p));
          pick(ids);
        }}
        count={p.items.length}
        pullCount={pullCount}
        hidden={p.hidden}
        open={projectOpen}
        containsCurrent={current}
        onToggle={(event) => toggle(foldKey(p), event.shiftKey)}
        onNew={() => newGroupThread(p.key)}
        dragging={dragging}
      />
      <Fold open={projectOpen || keepOpen} className={inline ? undefined : "pt-1"}>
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
