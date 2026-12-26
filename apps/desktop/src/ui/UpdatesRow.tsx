import { memo } from "react";
import { type UpdateRun, updateRunLabel } from "../state/updateRuns";
import { Layers } from "./icons";
import { cx } from "./primitives";
import { activityButton, RowChevron, RowMark } from "./TranscriptParts";

export const UpdatesRow = memo(function UpdatesRow({
  run,
  onToggle,
}: {
  run: UpdateRun;
  onToggle: (key: string) => void;
}) {
  const { label, detail } = updateRunLabel(run);
  return (
    <button
      type="button"
      aria-expanded={run.open}
      onClick={() => onToggle(run.key)}
      className={cx(activityButton, "text-fg-muted hover:text-fg")}
    >
      <RowMark>
        <Layers size={16} />
      </RowMark>
      <span className="shrink-0">
        <span className="sr-only">{run.open ? "Hide " : "Show "}</span>
        {label}
      </span>
      {detail && <span className="min-w-0 truncate text-caption tabular">· {detail}</span>}
      <RowChevron open={run.open} />
    </button>
  );
});
