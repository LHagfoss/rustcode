import { toggleSidebar, useShortcutHint } from "../state/store";
import { PanelLeft } from "./icons";
import { ClusterButton } from "./primitives";
import { TitlebarRow } from "./Titlebar";

export function SidebarTitlebar({ mac, hidden }: { mac: boolean; hidden: boolean }) {
  const toggleKey = useShortcutHint("toggle-sidebar");
  const label = hidden ? "Pin sidebar open" : "Hide sidebar";
  return (
    <TitlebarRow className="mt-2 mb-1 gap-1 px-2">
      <div className="shrink-0">
        <ClusterButton size="lg" label={label} tooltip={`${label} (${toggleKey})`} onClick={toggleSidebar}>
          <PanelLeft size={18} />
        </ClusterButton>
      </div>
      {!mac && (
        <span data-tauri-drag-region className="shrink-0 font-semibold text-callout">
          RustCode
        </span>
      )}
      <div id="thread-history" />
      <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />
    </TitlebarRow>
  );
}
