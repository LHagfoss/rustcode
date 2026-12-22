import { refreshMachineThreads } from "../state/machines";
import { setSwitcher, toggleSidebar, useShortcutHint } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { PanelLeft, Search, SquarePen } from "./icons";
import { ChromeButton, ClusterButton } from "./primitives";
import { TitlebarRow } from "./Titlebar";

export function SidebarTitlebar({
  mac,
  hidden,
  toolbar,
}: {
  mac: boolean;
  hidden: boolean;
  toolbar: boolean;
}) {
  const toggleKey = useShortcutHint("toggle-sidebar");
  const label = hidden ? "Pin sidebar open" : "Hide sidebar";
  const searchKey = useShortcutHint("command-palette");
  const toggle = (
    <ClusterButton size="lg" label={label} tooltip={`${label} (${toggleKey})`} onClick={toggleSidebar}>
      <PanelLeft size={18} />
    </ClusterButton>
  );
  return (
    <TitlebarRow className="mt-2 mb-1 @min-[260px]:gap-1 pr-3">
      {!mac && toggle}
      <div
        data-tauri-drag-region
        className="min-w-0 flex-1 truncate font-semibold text-callout leading-tight"
      >
        RustCode
      </div>
      {toolbar && (
        <ClusterButton
          size="lg"
          label="Search threads"
          tooltip={searchKey ? `Search (${searchKey})` : "Search"}
          aria-haspopup="dialog"
          onClick={() => {
            setSwitcher(true);
            refreshMachineThreads();
          }}
        >
          <Search size={16} />
        </ClusterButton>
      )}
      {mac && toggle}
    </TitlebarRow>
  );
}

export function ThreadsHeading({ create = true }: { create?: boolean }) {
  const newKey = useShortcutHint("new-thread");
  return (
    <div
      data-drag-part
      className="flex min-h-8 items-center justify-between pl-2 font-medium text-fg-muted text-sub"
    >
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
