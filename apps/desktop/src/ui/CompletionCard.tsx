import { useState } from "react";
import type { TurnCompletion } from "../state/thread";
import { Fold } from "./Fold";
import { ChevronRight, CircleX, FileDiff, FileText } from "./icons";
import { cx, Tooltip } from "./primitives";
import { compactRow } from "./TranscriptParts";

const CHECK_TIP_LIMIT = 5;

function CompletionDiffCount({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="flex shrink-0 items-center gap-1 font-mono text-caption tabular">
      {added > 0 && <span className="text-success">+{added}</span>}
      {removed > 0 && <span className="text-danger">-{removed}</span>}
    </span>
  );
}

export function CompletionChip({
  completion,
  open,
  onToggle,
}: {
  completion: TurnCompletion;
  open: boolean;
  onToggle: () => void;
}) {
  const failed = completion.checks.filter((c) => c.outcome === "failed");
  if (!completion.files.length && !failed.length) return null;
  return (
    <div className="inline-flex h-[20px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-fill-subtle px-2 text-caption text-fg-muted hover:bg-fill">
      {completion.files.length ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggle}
          className="-mx-2 flex h-full items-center gap-1 rounded-full px-2 font-medium text-fg-muted hover:text-fg"
        >
          <FileDiff size={12} className="shrink-0" />
          <span>
            {completion.files.length} file{completion.files.length === 1 ? "" : "s"} changed
          </span>
          <CompletionDiffCount added={completion.added} removed={completion.removed} />
          <ChevronRight
            size={12}
            className={cx("text-fg-faint transition-transform duration-200 ease-snappy", open && "rotate-90")}
          />
        </button>
      ) : null}
      {completion.files.length > 0 && failed.length > 0 && (
        <span aria-hidden className="text-fg-faint">
          ·
        </span>
      )}
      {failed.length > 0 ? (
        <Tooltip
          label={
            <span className="flex flex-col gap-0.5">
              <span className="font-medium">Failed on its last run</span>
              {failed.slice(0, CHECK_TIP_LIMIT).map((c) => (
                <span key={c.command} className="truncate font-mono text-caption text-fg-muted">
                  {c.command}
                </span>
              ))}
              {failed.length > CHECK_TIP_LIMIT && (
                <span className="text-caption text-fg-faint">+{failed.length - CHECK_TIP_LIMIT} more</span>
              )}
            </span>
          }
        >
          <span className="flex items-center gap-1 font-medium text-caption text-danger">
            <CircleX size={12} />
            {failed.length === 1 ? "1 check failed" : `${failed.length} checks failed`}
          </span>
        </Tooltip>
      ) : null}
    </div>
  );
}

export function CompletionFiles({ completion, open }: { completion: TurnCompletion; open: boolean }) {
  if (!completion.files.length) return null;
  return (
    <Fold open={open}>
      <div className={cx(compactRow, "mt-1.5 rounded-block bg-surface px-3 py-2")}>
        {completion.files.map((f) => (
          <div key={f.path} className="flex h-[22px] items-center gap-2 text-caption">
            <FileText size={12} className="shrink-0 text-fg-muted" />
            <span className="min-w-0 flex-1 truncate text-left font-mono" dir="rtl">
              <bdi>{f.path}</bdi>
            </span>
            <CompletionDiffCount added={f.added} removed={f.removed} />
          </div>
        ))}
      </div>
    </Fold>
  );
}

/** What a finished turn changed and which checks it ran, completing the engine's checkpoint chip. */
export function CompletionCard({ completion }: { completion: TurnCompletion }) {
  const [open, setOpen] = useState(false);
  const failed = completion.checks.filter((c) => c.outcome === "failed");
  if (!completion.files.length && !failed.length) return null;
  return (
    <div className="mb-1 text-callout">
      <CompletionChip completion={completion} open={open} onToggle={() => setOpen(!open)} />
      <CompletionFiles completion={completion} open={open} />
    </div>
  );
}
