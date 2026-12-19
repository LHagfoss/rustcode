import { toggleSidebar, useShortcutHint } from "../state/store";
import { PanelLeft } from "./icons";
import { ClusterButton, cx } from "./primitives";
import { TitlebarRow } from "./Titlebar";

export function SidebarTitlebar({
  mac,
  hidden,
  settingsOpen,
}: {
  mac: boolean;
  hidden: boolean;
  settingsOpen: boolean;
}) {
  const toggleKey = useShortcutHint("toggle-sidebar");
  const label = hidden ? "Pin sidebar open" : "Hide sidebar";
  return (
    <TitlebarRow className="mt-2 pr-3">
      <div className={mac ? "ml-auto shrink-0" : "contents"}>
        <ClusterButton size="lg" label={label} tooltip={`${label} (${toggleKey})`} onClick={toggleSidebar}>
          <PanelLeft size={18} />
        </ClusterButton>
      </div>
      {settingsOpen && (
        <span
          data-tauri-drag-region
          className={cx("truncate font-semibold text-title3", mac ? "order-first" : "ml-2")}
        >
          Settings
        </span>
      )}
      {!mac && <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" />}
    </TitlebarRow>
  );
}
