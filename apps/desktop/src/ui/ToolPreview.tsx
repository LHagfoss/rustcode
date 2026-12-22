import { useMemo } from "react";
import { toolPreview } from "../lib/toolPreview";
import type { TranscriptItem } from "../state/thread";
import { cx } from "./primitives";
import { stepDetail } from "./TranscriptParts";

/** A finished call's first lines of output under its row (`lib/toolPreview.ts`). */
export function ToolPreview({
  item,
  kind,
  onOpen,
}: {
  item: Extract<TranscriptItem, { kind: "tool" }>;
  kind: string;
  onOpen: () => void;
}) {
  const preview = useMemo(() => toolPreview(item, kind), [item, kind]);
  if (!preview) return null;
  return (
    <div className={stepDetail}>
      <button type="button" onClick={onOpen} className="flex w-full min-w-0 flex-col text-left">
        <pre
          className={cx(
            "m-0 w-full min-w-0 overflow-hidden font-mono text-caption leading-[18px] whitespace-pre-wrap break-all",
            preview.failed ? "text-danger" : "text-fg-muted",
          )}
        >
          {preview.lines.join("\n")}
        </pre>
        {preview.more > 0 && (
          <span className="text-caption text-fg-faint hover:text-fg-muted">
            +{preview.more} {preview.more === 1 ? "line" : "lines"}
          </span>
        )}
      </button>
    </div>
  );
}
