import type { StatusGroup } from "../state/fold";
import type { TranscriptItem } from "../state/thread";
import { HandoffRow } from "./HandoffRow";
import { ChevronDown, ChevronRight } from "./icons";
import { cx } from "./primitives";
import { NoticeRow, SwitchRow } from "./Rows";

function StatusGroupItem({ item, cwd, compact }: { item: TranscriptItem; cwd?: string; compact?: boolean }) {
  if (item.kind === "handoff") return <HandoffRow item={item} compact={compact} />;
  if (item.kind === "switch") return <SwitchRow item={item} compact={compact} />;
  if (item.kind === "notice") return <NoticeRow item={item} cwd={cwd} compact={compact} />;
  return null;
}

export function StatusGroupRow({
  group,
  onToggle,
  cwd,
}: {
  group: StatusGroup;
  onToggle: () => void;
  cwd?: string;
}) {
  const header = (
    <div className="flex min-w-0 items-center gap-3 py-1 text-caption text-fg-muted">
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={group.open}
        className="flex min-w-0 items-center gap-1 rounded-xs hover:text-fg"
      >
        {group.open ? (
          <ChevronDown size={12} className="shrink-0 text-fg-faint" aria-hidden />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-fg-faint" aria-hidden />
        )}
        <span className="truncate">{group.count} status updates</span>
      </button>
      <span aria-hidden className="h-px min-w-4 flex-1 bg-border" />
    </div>
  );
  if (!group.open) return header;

  return (
    <>
      {header}
      <div className="mx-auto mt-1.5 w-full max-w-[560px] overflow-hidden rounded-lg border border-border bg-fill-subtle">
        {group.items.map((item, i) => (
          <div
            key={item.id}
            className={cx(
              "flex min-w-0 items-center gap-2 px-3 py-1.5 text-caption text-fg-muted",
              i > 0 && "border-border border-t",
            )}
          >
            <StatusGroupItem item={item} cwd={cwd} compact />
          </div>
        ))}
      </div>
    </>
  );
}
