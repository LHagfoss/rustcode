import { lazy, type ReactNode, Suspense } from "react";
import { APP_VERSION, openSettings, setPanel, useApp } from "../state/store";
import { useUpdates } from "../state/updates";
import { ChartColumn, CircleDot, GitPullRequest } from "./icons";
import { SettingsGear, useSettingsControl } from "./MainHeader";
import { Tooltip } from "./primitives";
import { SidebarUpdateButton } from "./SidebarUpdateButton";

const BUTTON = "rc-icon-action flex h-8 items-center rounded-md text-fg-muted hover:bg-fill hover:text-fg";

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

const WhatsNewCard = lazy(() => import("./WhatsNewCard").then((m) => ({ default: m.WhatsNewCard })));

export function SidebarFooter() {
  const release = useUpdates((s) => (s.whatsNew?.requested ? null : s.whatsNew));
  return (
    <>
      {release && (
        <Suspense fallback={null}>
          <WhatsNewCard release={release} />
        </Suspense>
      )}
      <FooterActions />
    </>
  );
}

function FooterActions() {
  const settings = useSettingsControl();
  const version = useUpdates((s) => s.info?.current ?? s.version ?? APP_VERSION);
  const pulls = useApp((s) => !!s.agent?.pullRequests);
  return (
    <div className="flex shrink-0 items-center gap-0.5 @min-[260px]:gap-1 px-3 pt-1 pb-2">
      <FooterButton
        label="Settings"
        tooltip={settings.tooltip}
        onClick={settings.toggle}
        expanded={settings.open}
      >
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
      <FooterButton label="Statistics" onClick={() => openSettings("statistics")}>
        <ChartColumn size={16} />
      </FooterButton>
      <div className="ml-auto flex min-w-0 items-center gap-1">
        <span className="truncate text-caption text-fg-muted tabular">v{version}</span>
        <SidebarUpdateButton />
      </div>
    </div>
  );
}
