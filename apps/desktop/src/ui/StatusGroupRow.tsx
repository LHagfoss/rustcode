import type { StatusGroup } from "../state/fold";
import type { TranscriptItem } from "../state/thread";
import { HandoffRow } from "./HandoffRow";
import { Layers } from "./icons";
import { cx } from "./primitives";
import { NoticeRow, SwitchRow, WakeRow } from "./Rows";
import { activityButton, RowChevron, RowMark, stepDetail } from "./TranscriptParts";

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
  if (group.items[0]?.kind === "user") {
    const messages = group.items.flatMap((item) => (item.kind === "user" ? [item.text] : []));
    return <WakeRow text={messages} flat cwd={cwd} expanded={group.open} onToggle={onToggle} />;
  }
  return (
    <>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={group.open}
        className={cx(activityButton, "text-fg-muted hover:text-fg")}
      >
        <RowMark>
          <Layers size={16} />
        </RowMark>
        <span className="truncate">{group.count} status updates</span>
        <RowChevron open={group.open} />
      </button>
      {group.open && (
        <div className={cx(stepDetail, "flex min-w-0 flex-col gap-1")}>
          {group.items.map((item) => (
            <div key={item.id} className="flex min-w-0 items-center gap-2 py-1 text-callout text-fg-muted">
              <StatusGroupItem item={item} cwd={cwd} compact />
            </div>
          ))}
        </div>
      )}
    </>
  );
}
