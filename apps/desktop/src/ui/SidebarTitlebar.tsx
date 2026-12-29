import { refreshMachineThreads } from "../state/machines";
import type { ProjectGroup } from "../state/sidebarGroups";
import { PREF, usePref } from "../state/sidebarPrefs";
import { setSwitcher, toggleSidebar, useApp, useShortcutHint } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { PanelLeft, Search, SquarePen } from "./icons";
import { workingPill } from "./ProjectHeader";
import { ChromeButton, ClusterButton } from "./primitives";
import { FilterMenu, SortMenu } from "./SidebarToolbar";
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
      {mac && toggle}
    </TitlebarRow>
  );
}

export function ThreadsHeading({
  create = true,
  mixed,
  group,
}: {
  group: Pick<ProjectGroup, "items" | "hidden">;
  create?: boolean;
  mixed?: boolean;
}) {
  const total = group.items.length;
  const [toolbar] = usePref(PREF.toolbar, true);
  const [onlyProject] = usePref(PREF.onlyProject, false);
  const hasProject = useApp((s) => !!s.projectCwd);
  const newKey = useShortcutHint("new-thread");
  return (
    <div data-drag-part className={mixed ? "mt-2 border-border border-t pt-1" : undefined}>
      <div className="flex min-h-8 flex-wrap items-center pl-2 font-medium text-fg-muted text-sub">
        Threads
        {create && (
          <div className="ml-2 flex items-center gap-1">
            {toolbar && (
              <>
                <SortMenu />
                <FilterMenu filtering={onlyProject && hasProject} />
              </>
            )}
            <ChromeButton
              label="New thread"
              tooltip={newKey ? `New thread (${newKey})` : undefined}
              onClick={() => startNewThreadFromContext()}
            >
              <SquarePen size={16} />
            </ChromeButton>
          </div>
        )}
        {total > 0 && (
          <div className="ml-auto flex items-center gap-1.5 pr-7">
            {workingPill(group.hidden?.working)}
            <span className="font-normal tabular-nums">{total}</span>
          </div>
        )}
      </div>
    </div>
  );
}
