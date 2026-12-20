import { toggleSidebar, useShortcutHint } from "../state/store";
import { PanelLeft } from "./icons";
import { ClusterButton } from "./primitives";
import { TitlebarRow } from "./Titlebar";

export function SidebarTitlebar({ mac, hidden }: { mac: boolean; hidden: boolean }) {
  const toggleKey = useShortcutHint("toggle-sidebar");
  const label = hidden ? "Pin sidebar open" : "Hide sidebar";
  return (
    <TitlebarRow className="mt-2 mb-3 gap-1 pr-3">
      <div className={mac ? "ml-auto shrink-0" : "contents"}>
        <ClusterButton size="lg" label={label} tooltip={`${label} (${toggleKey})`} onClick={toggleSidebar}>
          <PanelLeft size={18} />
        </ClusterButton>
      </div>
      <div id="thread-history" />
      {!mac && <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />}
    </TitlebarRow>
  );
}
