import type { ReactNode } from "react";
import { openSettings, setPanel, useApp, useShortcutHint } from "../state/store";
import { ChartColumn, ChevronLeft, CircleDot, Gauge, GitPullRequest } from "./icons";
import { SettingsGear, useSettingsControl } from "./MainHeader";
import { Tooltip } from "./primitives";
import { SidebarUpdateButton } from "./SidebarUpdateButton";
import { SIDEBAR_MARK_COLUMN } from "./sidebarRowStyle";

const BUTTON = "flex h-8 items-center rounded-md text-fg-muted hover:bg-fill-subtle hover:text-fg";

function FooterButton({
  label,
  tooltip = label,
  onClick,
  children,
}: {
  label: string;
  tooltip?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip label={tooltip} side="top">
      <button type="button" aria-label={label} onClick={onClick} className={`${BUTTON} w-8 justify-center`}>
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * The sidebar's foot, T3 Code's: Settings, Pull requests, Issues, Usage and Statistics as icons
 * under the thread list, one Back row in their place while Settings is open, and the circular
 * update button on the right.
 */
export function SidebarFooter() {
  const settings = useSettingsControl();
  const usageKey = useShortcutHint("usage");
  const pulls = useApp((s) => !!s.agent?.pullRequests);
  return (
    <div className="flex shrink-0 items-center gap-0.5 px-3 pt-1 pb-2">
      {settings.open ? (
        <button
          type="button"
          onClick={settings.toggle}
          className={`${BUTTON} min-w-0 flex-1 gap-2 px-2 text-left font-medium text-body`}
        >
          <span className={SIDEBAR_MARK_COLUMN}>
            <ChevronLeft size={16} />
          </span>
          Back
        </button>
      ) : (
        <>
          <FooterButton label="Settings" tooltip={settings.tooltip} onClick={settings.toggle}>
            <SettingsGear size={16} attention={settings.attention} />
          </FooterButton>
          {pulls && (
            <FooterButton label="Pull requests" onClick={() => setPanel("pulls")}>
              <GitPullRequest size={16} />
            </FooterButton>
          )}
          {pulls && (
            <FooterButton label="Issues" onClick={() => setPanel("issues")}>
              <CircleDot size={16} />
            </FooterButton>
          )}
          <FooterButton
            label="Usage"
            tooltip={usageKey ? `Usage (${usageKey})` : "Usage"}
            onClick={() => openSettings("usage")}
          >
            <Gauge size={16} />
          </FooterButton>
          <FooterButton label="Statistics" onClick={() => openSettings("statistics")}>
            <ChartColumn size={16} />
          </FooterButton>
        </>
      )}
      <SidebarUpdateButton />
    </div>
  );
}
