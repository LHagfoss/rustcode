import { useState } from "react";
import { refreshMachineThreads } from "../state/machines";
import type { ProjectGroup } from "../state/sidebarGroups";
import { PREF, usePref } from "../state/sidebarPrefs";
import { setSwitcher, toggleSidebar, useApp, useShortcutHint } from "../state/store";
import { startNewThreadFromContext } from "../state/threadOpen";
import { PanelLeft, Search, SquarePen } from "./icons";
import { SettingsButton } from "./MainHeader";
import { workingPill } from "./ProjectHeader";
import { ClusterButton, cx, Tooltip } from "./primitives";
import { FilterMenu, SortMenu, TOOL_BUTTON } from "./SidebarToolbar";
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
  group,
}: {
  group: Pick<ProjectGroup, "items" | "hidden">;
  controls?: React.ReactNode;
  create?: boolean;
  mixed?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const showActions = menuOpen || globalThis.matchMedia?.("(hover: none)").matches;
  const counts = group.items.length > 0 && (
    <span className="flex items-center gap-1.5">
      {workingPill(group.hidden?.working)}
      <span className="font-normal tabular-nums">{group.items.length}</span>
    </span>
  );
  const [toolbar] = usePref(PREF.toolbar, true);
  const [onlyProject] = usePref(PREF.onlyProject, false);
  const hasProject = useApp((s) => !!s.projectCwd);
  const newKey = useShortcutHint("new-thread");
  return (
    <div data-drag-part className={mixed ? "mt-2 border-border border-t pt-1" : undefined}>
      <div className="group flex min-h-8 items-center pl-2 font-medium text-fg-muted text-sub">
        Threads
        <div className="ml-auto flex items-center gap-1">
          <div className="relative">
            {create && toolbar ? (
              <>
                <div
                  className={cx(
                    "flex items-center gap-1 transition-opacity",
                    !showActions &&
                      "opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100",
                  )}
                >
                  <SortMenu onOpenChange={setMenuOpen} />
                  <FilterMenu onOpenChange={setMenuOpen} filtering={onlyProject && hasProject} />
                </div>
                <div
                  className={cx(
                    "pointer-events-none absolute inset-0 flex items-center justify-end transition-opacity group-hover:opacity-0 group-has-[:focus-visible]:opacity-0",
                    showActions && "opacity-0",
                  )}
                >
                  {counts}
                </div>
              </>
            ) : (
              counts
            )}
          </div>
          {controls}
          {create && (
            <Tooltip label={newKey ? `New thread (${newKey})` : "New thread"}>
              <button
                type="button"
                aria-label="New thread"
                className={TOOL_BUTTON}
                onClick={() => startNewThreadFromContext()}
              >
                <SquarePen size={16} />
              </button>
            </Tooltip>
          )}
        </div>
      </div>
    </div>
  );
}
