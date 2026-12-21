import { APP_VERSION, toggleSidebar, useShortcutHint } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { useUpdates } from "../state/updates";
import { PanelLeft, SquarePen } from "./icons";
import { ClusterButton, Tooltip } from "./primitives";
import { TitlebarRow } from "./Titlebar";

export function SidebarTitlebar({ mac, hidden }: { mac: boolean; hidden: boolean }) {
  const toggleKey = useShortcutHint("toggle-sidebar");
  const label = hidden ? "Pin sidebar open" : "Hide sidebar";
  const version = useUpdates((s) => s.info?.current ?? s.version ?? APP_VERSION);
  const toggle = (
    <ClusterButton size="lg" label={label} tooltip={`${label} (${toggleKey})`} onClick={toggleSidebar}>
      <PanelLeft size={18} />
    </ClusterButton>
  );
  return (
    <TitlebarRow className="mt-2 mb-1 gap-1.5 pr-3">
      {!mac && toggle}
      <div data-tauri-drag-region className="min-w-0 flex-1">
        <div data-tauri-drag-region className="truncate font-semibold text-callout leading-tight">
          RustCode
        </div>
        <div data-tauri-drag-region className="truncate text-caption text-fg-muted leading-tight tabular">
          v{version}
        </div>
      </div>
      {mac && toggle}
    </TitlebarRow>
  );
}

export function ThreadsHeading({ create = true }: { create?: boolean }) {
  const newKey = useShortcutHint("new-thread");
  return (
    <div className="flex min-h-8 items-center justify-between px-2 font-medium text-fg-muted text-sub">
      Threads
      {create && (
        <Tooltip label={`New thread (${newKey})`}>
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full px-2 py-1 text-accent hover:bg-fill"
            onClick={() => startNewThreadFromContext()}
          >
            <SquarePen size={14} />
            New thread
          </button>
        </Tooltip>
      )}
    </div>
  );
}
