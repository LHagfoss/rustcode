import { useInboxItems } from "../state/inboxRead";
import { filteredNeedsCount } from "../state/sidebarGroups";
import { setView, useApp } from "../state/store";
import { Hand } from "./icons";
import { cx, Tooltip } from "./primitives";
import { SIDEBAR_MARK_COLUMN, SIDEBAR_ROW_RADIUS } from "./sidebarRowStyle";

/**
 * The sidebar's destination row: "Needs you", with the count, near the top of the list.
 * Kept separate from `Inbox.tsx` so the full inbox view can lazy-load out of the startup bundle.
 */
export function NeedsYouRow({ threadIds }: { threadIds: ReadonlySet<string> }) {
  const items = useInboxItems();
  const here = useApp((s) => s.view.kind === "inbox");
  const count = filteredNeedsCount(items, threadIds);
  if (!count) return null;
  return (
    <div className="shrink-0 px-3 pb-0.5">
      <Tooltip label="Threads in the current filter that need you. Open the inbox for all projects.">
        <button
          type="button"
          onClick={() => setView({ kind: "inbox" })}
          aria-current={here ? "page" : undefined}
          data-glide-row=""
          data-glide-current={here ? "" : undefined}
          className={cx(
            "relative flex h-8 w-full items-center gap-2 px-2 text-left text-body hover:text-fg",
            SIDEBAR_ROW_RADIUS,
            here ? "text-fg" : "text-fg-muted",
          )}
        >
          <span className={SIDEBAR_MARK_COLUMN}>
            <Hand size={14} className="shrink-0 text-warning" fill="currentColor" fillOpacity={0.2} />
          </span>
          <span className="min-w-0 flex-1 truncate font-medium">Needs you</span>
          <span
            key={count}
            className="rc-count-roll shrink-0 rounded-full bg-warning/14 px-1.5 font-medium text-caption text-warning tabular"
          >
            {count > 99 ? "99+" : count}
          </span>
        </button>
      </Tooltip>
    </div>
  );
}
