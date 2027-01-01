import { refreshMachineThreads } from "../state/machines";
import { PREF, usePref } from "../state/sidebarPrefs";
import { setSwitcher, toggleSidebar, useApp, useShortcutHint } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { PanelLeft, Plus, Search } from "./icons";
import { SettingsButton } from "./MainHeader";
import { ClusterButton, Tooltip } from "./primitives";
import { FilterMenu, TOOL_BUTTON } from "./SidebarToolbar";
import { TitlebarRow } from "./Titlebar";

export function SidebarTitlebar({ hidden, toolbar }: { hidden: boolean; toolbar: boolean }) {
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
      <div data-tauri-drag-region className="flex-1 self-stretch" />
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
      <SettingsButton />
      {toggle}
    </TitlebarRow>
  );
}

export function ThreadsHeading({
  controls,
  create = true,
  mixed,
}: {
  controls?: React.ReactNode;
  create?: boolean;
  mixed?: boolean;
}) {
  const [toolbar] = usePref(PREF.toolbar, true);
  const [onlyProject] = usePref(PREF.onlyProject, false);
  const hasProject = useApp((s) => !!s.projectCwd);
  const newKey = useShortcutHint("new-thread");
  return (
    <div data-drag-part className={mixed ? "mt-2 border-border border-t pt-1" : undefined}>
      <div className="group flex min-h-8 items-center pl-2 font-medium text-fg-muted text-sub">
        Threads
        <div className="ml-auto flex items-center gap-1">
          {create && (toolbar || controls) && (
            <FilterMenu sidebar toolbar={toolbar} controls={controls} filtering={onlyProject && hasProject} />
          )}
          {create && (
            <Tooltip label={newKey ? `New thread (${newKey})` : "New thread"}>
              <button
                type="button"
                aria-label="New thread"
                className={TOOL_BUTTON}
                onClick={() => startNewThreadFromContext()}
              >
                <Plus size={18} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
    </div>
  );
}
