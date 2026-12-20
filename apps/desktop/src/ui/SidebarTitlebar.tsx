import { toggleSidebar, useShortcutHint } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { PanelLeft, SquarePen } from "./icons";
import { ClusterButton } from "./primitives";
import { TitlebarRow } from "./Titlebar";

export function SidebarTitlebar({ mac, hidden }: { mac: boolean; hidden: boolean }) {
  const toggleKey = useShortcutHint("toggle-sidebar");
  const newKey = useShortcutHint("new-thread");
  const label = hidden ? "Pin sidebar open" : "Hide sidebar";
  return (
    <TitlebarRow className="mt-2 mb-1 gap-1 pr-3">
      {!mac && (
        <div className="flex shrink-0 items-center gap-1.5">
          <ClusterButton size="lg" label={label} tooltip={`${label} (${toggleKey})`} onClick={toggleSidebar}>
            <PanelLeft size={18} />
          </ClusterButton>
          <span data-tauri-drag-region className="shrink-0 font-semibold text-callout">
            RustCode
          </span>
        </div>
      )}
      <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />
      <div className="flex shrink-0 items-center gap-1">
        {mac && (
          <ClusterButton size="lg" label={label} tooltip={`${label} (${toggleKey})`} onClick={toggleSidebar}>
            <PanelLeft size={18} />
          </ClusterButton>
        )}
        <ClusterButton
          size="lg"
          label="New thread"
          tooltip={`New thread (${newKey})`}
          onClick={() => startNewThreadFromContext()}
        >
          <SquarePen size={16} />
        </ClusterButton>
      </div>
    </TitlebarRow>
  );
}
