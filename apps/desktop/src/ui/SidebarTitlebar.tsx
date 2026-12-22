import { APP_VERSION, toggleSidebar, useShortcutHint } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { useUpdates } from "../state/updates";
import { PanelLeft, SquarePen } from "./icons";
import { ChromeButton, ClusterButton } from "./primitives";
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
    <div className="flex min-h-8 items-center justify-between pl-2 font-medium text-fg-muted text-sub">
      Threads
      {create && (
        <ChromeButton
          label="New thread"
          tooltip={newKey ? `New thread (${newKey})` : undefined}
          onClick={() => startNewThreadFromContext()}
        >
          <SquarePen size={16} />
        </ChromeButton>
      )}
    </div>
  );
}
