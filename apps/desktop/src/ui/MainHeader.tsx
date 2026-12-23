// The main column's header, shared by the chat, Settings and the other
// views, so switching between them keeps the bar where it is: the sidebar's
// toggle (and Settings) when the sidebar is hidden (clear of the traffic lights), the
// view's title and its own controls. It floats in glass over its view (the
// view leaves HEADER_HEIGHT at its top), so content scrolls under it.
//
// It is the sidebar's title row's twin (ui/Titlebar.tsx): one height on one
// line, and on Windows it leaves the window's own controls their room at the
// window's right edge (ui/WindowControls.tsx).

import type { ReactNode } from "react";
import { appPlatform } from "../lib/platform";
import { useSettingsAttention } from "../state/settingsAttention";
import { openSettings, type SettingsSection, toggleSidebar, useApp, useShortcutHint } from "../state/store";
import { infoCollapsed, isDockedPanel } from "../state/viewActions";
import { Settings as Gear, PanelLeft, X } from "./icons";
import { useCardOverHeader } from "./PanelToggle";
import { ClusterButton, cx } from "./primitives";
import { TITLEBAR_HEIGHT, useLightsInset } from "./Titlebar";
import { onTitleRowDoubleClick, windowControlsCardInset } from "./WindowControls";

/**
 * The Settings control's state, for the sidebar's foot and the cluster that stands in for a hidden
 * sidebar. A paired machine that is not connected, or a warning from the RustCode server, puts a
 * dot on the gear, which then opens the page that says which (state/settingsAttention.ts).
 */
export function useSettingsControl() {
  const open = useApp((s) => s.settings !== null);
  const key = useShortcutHint("settings");
  const attention = useSettingsAttention();
  const first = Object.keys(attention)[0] as SettingsSection | undefined;
  const reasons = Object.values(attention).join(" · ");
  return {
    open,
    attention: first !== undefined,
    tooltip: open ? "Close Settings (Esc)" : `Settings (${key})${reasons ? ` · ${reasons}` : ""}`,
    toggle: () => openSettings(open ? null : (first ?? "general")),
  };
}

export function SettingsGear({ size, attention }: { size: number; attention: boolean }) {
  return (
    <span className="relative flex">
      <Gear size={size} />
      {attention && (
        <span
          aria-hidden
          data-testid="machines-away-dot"
          className="-top-0.5 -right-0.5 absolute size-1.5 rounded-full bg-warning"
        />
      )}
    </span>
  );
}

function SettingsButton() {
  const { open, attention, tooltip, toggle } = useSettingsControl();
  return (
    <ClusterButton
      size="lg"
      label={open ? "Close Settings" : "Settings"}
      tooltip={tooltip}
      aria-expanded={open}
      onClick={toggle}
    >
      {open ? <X size={18} /> : <SettingsGear size={18} attention={attention} />}
    </ClusterButton>
  );
}

/** The header's height: a view under it starts its content this far down. */
export const HEADER_HEIGHT = TITLEBAR_HEIGHT;

export function SidebarCluster() {
  const toggleKey = useShortcutHint("toggle-sidebar");
  return (
    <div className="rc-cluster-in flex shrink-0 items-center gap-1">
      <ClusterButton
        size="lg"
        label="Show sidebar"
        tooltip={`Show sidebar (${toggleKey})`}
        onClick={toggleSidebar}
      >
        <PanelLeft size={18} />
      </ClusterButton>
      <SettingsButton />
    </div>
  );
}

/** A header for views that replace the chat: clear of the traffic lights and the window's controls. */
export function ViewHeader({ title, children }: { title?: ReactNode; children?: ReactNode }) {
  const sidebarHidden = useApp((s) => s.sidebarHidden);
  const lightsInset = useLightsInset();
  const controlsInset = windowControlsCardInset(appPlatform());
  const maximizes = appPlatform() === "windows";
  return (
    <header
      data-tauri-drag-region
      onDoubleClick={maximizes ? onTitleRowDoubleClick : undefined}
      className={cx("rc-header-inset flex shrink-0 items-center gap-2 pr-4", !sidebarHidden && "pl-4")}
      style={{
        height: HEADER_HEIGHT,
        ...(sidebarHidden ? { paddingLeft: lightsInset } : null),
        ...(controlsInset ? { paddingRight: controlsInset } : null),
      }}
    >
      {sidebarHidden && <SidebarCluster />}
      {title == null ? (
        <div className="flex-1 self-stretch" data-tauri-drag-region />
      ) : (
        <h1 className="min-w-0 flex-1 truncate font-semibold text-body" data-tauri-drag-region>
          {title}
        </h1>
      )}
      {children}
    </header>
  );
}

export function MainHeader({
  title,
  right,
  className,
  lights,
}: {
  title: ReactNode;
  right?: ReactNode;
  className?: string;
  /** Leave the traffic lights' room even with the sidebar shown (Settings covers the sidebar). */
  lights?: boolean;
}) {
  const sidebarHidden = useApp((s) => s.sidebarHidden);
  const lightsInset = useLightsInset();
  const cardOverHeader = useCardOverHeader();
  const dockedPanelOpen = useApp(
    (s) => !infoCollapsed(s, !cardOverHeader) && isDockedPanel(s.panel, s.detailsDocked, !cardOverHeader),
  );
  const controlsInset = dockedPanelOpen && cardOverHeader ? 0 : windowControlsCardInset(appPlatform());
  const underLights = lights || sidebarHidden;
  // A double-click on the title row maximizes on Windows, which has no native title bar to do
  // it; macOS gets it from the window's own title bar, and Linux has native decorations.
  const maximizes = appPlatform() === "windows";
  return (
    <header
      data-tauri-drag-region
      onDoubleClick={maximizes ? onTitleRowDoubleClick : undefined}
      className={cx(
        // Glass over the content, which scrolls under it (docs/design.md, Header).
        "rc-header-glass rc-header-inset absolute inset-x-0 top-0 z-20 flex items-center gap-2 pr-2",
        !underLights && "pl-2",
        className,
      )}
      style={{
        height: HEADER_HEIGHT,
        ...(underLights ? { paddingLeft: lightsInset } : null),
        ...(controlsInset ? { paddingRight: controlsInset } : null),
      }}
    >
      {sidebarHidden && !lights && <SidebarCluster />}
      <div className="flex min-w-0 flex-1 items-center gap-1.5" data-tauri-drag-region>
        {title}
      </div>
      {right && (
        // Each group stands in its own track, like the sidebar's toolbar cluster: the icon buttons
        // keep their pill, and the groups (and the pills beside them) are 6px apart.
        <div className="flex shrink-0 items-center gap-1.5">{right}</div>
      )}
    </header>
  );
}
