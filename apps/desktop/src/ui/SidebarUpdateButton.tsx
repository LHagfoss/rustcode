import { ContextMenu as RadixContextMenu } from "radix-ui";
import { openExternal } from "../lib/native";
import type { UpdateChannel, UpdateInfo } from "../lib/updater";
import { toast, useApp } from "../state/store";
import {
  busyThreads,
  installNow,
  installNowLabel,
  installProgress,
  isPrerelease,
  offersUpdate,
  requestUpdate,
  skipBeta,
  type UpdateInstall,
  updateHint,
  useUpdates,
  waitingReason,
} from "../state/updates";
import { Download, RotateCw } from "./icons";
import { ContextMenuSurface, cx, menuItem, Tooltip } from "./primitives";

const RING_RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export type SidebarUpdatePhase = "available" | "waiting" | "installing" | "failed";

export interface SidebarUpdateView {
  phase: SidebarUpdatePhase;
  label: string;
  tooltip: string;
  disabled: boolean;
  beta: boolean;
  fraction: number | undefined;
}

/** Pure state projection for {@link SidebarUpdateButton}, shared with tests. */
export function resolveUpdateButtonView({
  info,
  channel,
  install,
  busy,
  resume,
}: {
  info: UpdateInfo | null;
  channel: UpdateChannel;
  install: UpdateInstall;
  busy: string | null;
  resume: boolean;
}): SidebarUpdateView | null {
  const hasOffer = !!info?.latest && !info.development && offersUpdate(info, channel);

  const beta = !!info?.latest && isPrerelease(info.latest);

  if (install.phase === "installing") {
    const { fraction, step } = installProgress(install.progress);
    return {
      phase: "installing",
      label: `Updating to ${info?.latest}…`,
      tooltip: `Updating to ${info?.latest}… · ${step}`,
      disabled: true,
      beta,
      fraction,
    };
  }

  if (hasOffer && install.phase === "failed") {
    return {
      phase: "failed",
      label: `Retry update to ${info.latest}`,
      tooltip: `Retry update to ${info.latest} · ${install.error}`,
      disabled: false,
      beta,
      fraction: undefined,
    };
  }

  if (hasOffer && install.phase === "waiting") {
    return {
      phase: "waiting",
      label: `Update to ${info.latest} (${busy})`,
      tooltip: `Update to ${info.latest} · ${busy}, then reopens · Click to ${installNowLabel(resume).toLowerCase()}`,
      disabled: false,
      beta,
      fraction: undefined,
    };
  }

  if (hasOffer) {
    return {
      phase: "available",
      label: `Update to ${info.latest}`,
      tooltip: `Update to ${info.latest} · ${beta ? "Beta · " : ""}${updateHint(info)}`,
      disabled: false,
      beta,
      fraction: undefined,
    };
  }

  return null;
}

/**
 * Circular downloading progress ring around the download icon, matching T3 Code's
 * `DesktopUpdateDownloadingIcon`.
 */
function DownloadingIcon({ fraction }: { fraction: number | undefined }) {
  const clamped = fraction === undefined ? 0.3 : Math.min(1, Math.max(0, fraction));
  const dashOffset = RING_CIRCUMFERENCE * (1 - clamped);
  return (
    <span className="relative grid size-8 place-items-center">
      <svg
        aria-hidden
        viewBox="0 0 32 32"
        className={cx(
          "pointer-events-none absolute inset-0 size-full -rotate-90",
          fraction === undefined && "animate-spin motion-reduce:animate-none",
        )}
      >
        <circle cx="16" cy="16" r={RING_RADIUS} fill="none" className="stroke-current/22" strokeWidth="1.5" />
        <circle
          cx="16"
          cy="16"
          r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          className="transition-[stroke-dashoffset] duration-300 ease-out motion-reduce:transition-none"
        />
      </svg>
      <Download size={16} />
    </span>
  );
}

export function SidebarUpdateButton() {
  const info = useUpdates((s) => s.info);
  const channel = useUpdates((s) => s.channel);
  const install = useUpdates((s) => s.install);
  const waiting = install.phase === "waiting";
  const busy = useApp((s) => (waiting ? waitingReason(busyThreads(s.threads)) : null));
  const resume = useApp((s) => s.resumeAfterRestart);

  const view = resolveUpdateButtonView({
    info,
    channel,
    install,
    busy,
    resume,
  });
  if (!view) return null;

  const reportError = (error: string | null) => {
    if (!error) return;
    toast(`The update did not install: ${error}`, "error", {
      action: { label: "Release page", run: () => info?.page && openExternal(info.page) },
    });
  };

  const handleClick = () => {
    if (view.disabled) return;
    void (view.phase === "waiting" ? installNow() : requestUpdate()).then(reportError);
  };

  const handleSkipBeta = () => {
    const version = skipBeta();
    if (version) toast(`Skipped ${version}. The next beta shows here.`);
  };

  const surface =
    view.phase === "failed"
      ? "bg-warning/14 text-warning hover:bg-warning/22"
      : "bg-accent/14 text-accent hover:bg-accent/22";

  const icon =
    view.phase === "installing" ? (
      <DownloadingIcon fraction={view.fraction} />
    ) : view.phase === "failed" ? (
      <RotateCw size={16} />
    ) : (
      <Download size={16} />
    );

  const wrapped = (
    <Tooltip label={view.tooltip} side="top">
      <button
        type="button"
        aria-label={view.label}
        disabled={view.disabled}
        onClick={handleClick}
        className={cx(
          "flex min-h-10 w-full items-center gap-2 rounded-lg px-3 text-sub font-medium disabled:opacity-70",
          surface,
        )}
      >
        {icon}
        <span className="truncate">{view.label}</span>
      </button>
    </Tooltip>
  );

  if (view.beta && (view.phase === "available" || view.phase === "waiting" || view.phase === "failed")) {
    return (
      <div className="shrink-0 px-3 pt-1 pb-3">
        <RadixContextMenu.Root>
          <RadixContextMenu.Trigger asChild>{wrapped}</RadixContextMenu.Trigger>
          <ContextMenuSurface>
            <RadixContextMenu.Item className={menuItem} onSelect={handleSkipBeta}>
              Skip this beta
            </RadixContextMenu.Item>
          </ContextMenuSurface>
        </RadixContextMenu.Root>
      </div>
    );
  }

  return <div className="shrink-0 px-3 pt-1 pb-3">{wrapped}</div>;
}
