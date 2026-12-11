/**
 * Dashboard: the project at a glance, reached from the sidebar's Dashboard row. Four figures with
 * their trends lead, then a grid of cards (activity, threads, what needs you and what is running,
 * models, harnesses, rhythm, pull requests, today) that fills the page and drops to two columns
 * or one in a narrow window. Customize moves, resizes, adds and removes cards (WidgetGrid).
 */

import { useEffect } from "react";
import { APP_VERSION, useApp } from "../state/store";
import { useUpdates } from "../state/updates";
import { DashboardLayoutDialog } from "./DashboardLayoutDialog";
import { DashboardBody } from "./DashboardWidgets";
import { ViewHeader } from "./MainHeader";
import { LayoutGroup, MotionRoot } from "./motion";
import { CustomizeOverview, setWidgetsEditing, useWidgetsEditing } from "./WidgetGrid";

export function Dashboard() {
  const editing = useWidgetsEditing();
  const projectCwd = useApp((s) => s.projectCwd);
  const version = useUpdates((s) => s.info?.current ?? s.version ?? APP_VERSION);
  useEffect(() => () => setWidgetsEditing(false), []);
  return (
    <main className="flex min-h-0 flex-1 flex-col" aria-label="Dashboard" data-focus-area="main">
      <ViewHeader />
      <div className="flex min-h-0 flex-1 flex-col px-6 pt-2 pb-6">
        <div className="mx-auto flex min-h-0 w-full max-w-[1400px] flex-1 flex-col gap-3">
          <div className="flex shrink-0 flex-wrap items-end justify-between gap-x-4 gap-y-1">
            <div className="flex min-w-0 items-baseline gap-2">
              <h1 className="font-semibold text-title tracking-tight text-fg">Dashboard</h1>
              <span className="text-caption text-fg-muted tabular">v{version}</span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {editing && <DashboardLayoutDialog />}
              <CustomizeOverview />
            </div>
          </div>
          <MotionRoot layout>
            <LayoutGroup id="dashboard-cards">
              <DashboardBody project={projectCwd} />
            </LayoutGroup>
          </MotionRoot>
        </div>
      </div>
    </main>
  );
}
