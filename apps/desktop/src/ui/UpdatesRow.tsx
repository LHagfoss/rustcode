import { memo } from "react";
import { type UpdateRun, updateRunLabel } from "../state/updateRuns";
import { ChevronRight } from "./icons";
import { cx, Pill } from "./primitives";

export const UpdatesRow = memo(function UpdatesRow({
  run,
  onToggle,
}: {
  run: UpdateRun;
  onToggle: (key: string) => void;
}) {
  const { label, detail } = updateRunLabel(run);
  return (
    <div className="flex py-1">
      <Pill
        size="sm"
        aria-expanded={run.open}
        onClick={() => onToggle(run.key)}
        className="min-w-0 max-w-full"
      >
        <span>
          {run.open ? "Hide" : "Show"} {label}
        </span>
        {detail && (
          <>
            <span aria-hidden className="text-fg-faint">
              ·
            </span>
            <span className="min-w-0 truncate tabular">{detail}</span>
          </>
        )}
        <ChevronRight
          size={12}
          aria-hidden
          className={cx("shrink-0 text-fg-faint transition-transform duration-200", run.open && "rotate-90")}
        />
      </Pill>
    </div>
  );
});
