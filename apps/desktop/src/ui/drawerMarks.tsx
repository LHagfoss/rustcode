// What the composer's drawer rows share (ui/Composer.tsx, ui/machineMentions.tsx): the name's
// column, and the letters of it that what is typed matched.

import { Fragment } from "react";
import { matchSpans } from "../lib/folderList";

export const DRAWER_NAME = "min-w-0 max-w-[60%] shrink-0 truncate font-medium text-fg text-sub";

/**
 * `text` with the letters the query matched lit in the accent, no box behind them (after Sable's
 * suggest menu): a fill behind each run read as noise, and a heavier weight would widen the name
 * under the eye on every key.
 */
export function Marked({ text, query }: { text: string; query: string }) {
  return (
    <>
      {matchSpans(text, query).map((span, i) =>
        span.hit ? (
          <mark key={i} className="bg-transparent text-accent">
            {span.text}
          </mark>
        ) : (
          <Fragment key={i}>{span.text}</Fragment>
        ),
      )}
    </>
  );
}
