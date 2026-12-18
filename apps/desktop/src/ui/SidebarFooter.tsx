import type { ReactNode } from "react";
import { openSettings, setPanel, showPanel, useApp } from "../state/store";
import { ChartColumn, CircleDot, GitPullRequest, X } from "./icons";
import { SettingsGear, useSettingsControl } from "./MainHeader";
import { Tooltip } from "./primitives";
import { SidebarUpdateButton } from "./SidebarUpdateButton";

const BUTTON =
  "rc-icon-action flex h-8 items-center rounded-md bg-fill-subtle text-fg-muted hover:bg-fill hover:text-fg";

function FooterButton({
  label,
  tooltip = label,
  onClick,
  expanded,
  children,
}: {
  label: string;
  tooltip?: string;
  onClick: () => void;
  expanded?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip label={tooltip} side="top">
      <button
        type="button"
        aria-label={label}
        aria-expanded={expanded}
        onClick={onClick}
        className={`${BUTTON} w-8 justify-center data-[open=true]:text-fg`}
        data-open={expanded || undefined}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * The sidebar's foot, T3 Code's: Settings, Pull requests, Issues and Statistics as icons
 * on the left (the first of them an X that closes Settings while it is open), and the
 * circular update button on the right.
 */
export function SidebarFooter() {
  const settings = useSettingsControl();
  const pulls = useApp((s) => !!s.agent?.pullRequests);
  function togglePanel(panel: "pulls" | "issues") {
    if (!settings.open) return setPanel(panel);
    openSettings(null);
    showPanel(panel);
  }
  return (
    <div className="flex shrink-0 items-center gap-1.5 px-3 pt-1 pb-2">
      <FooterButton
        label={settings.open ? "Close Settings" : "Settings"}
        tooltip={settings.tooltip}
        onClick={settings.toggle}
        expanded={settings.open}
      >
        {settings.open ? <X size={18} /> : <SettingsGear size={18} attention={settings.attention} />}
      </FooterButton>
      {pulls && (
        <FooterButton label="Pull requests" onClick={() => togglePanel("pulls")}>
          <GitPullRequest size={18} />
        </FooterButton>
      )}
      {pulls && (
        <FooterButton label="Issues" onClick={() => togglePanel("issues")}>
          <CircleDot size={18} />
        </FooterButton>
      )}
      <FooterButton label="Statistics" onClick={() => openSettings("statistics")}>
        <ChartColumn size={18} />
      </FooterButton>
      <div className="ml-auto flex min-w-0 items-center gap-1">
        <SidebarUpdateButton />
      </div>
    </div>
  );
}
