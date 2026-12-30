import { Dialog, Tooltip } from "radix-ui";
import { lazy, Suspense, useEffect, useState } from "react";
import { blocksSettingsEscape } from "./lib/appEscape";
import { paintAppearance } from "./lib/appearance";
import { focusedDraftField } from "./lib/composerField";
import {
  CRASH_REPORT_NOTICE_ID,
  crashReportNoticeSeen,
  crashReportsConfigured,
  crashReportsEnabled,
  markCrashReportNoticeSeen,
  setCrashReportsEnabled,
  subscribeCrashReportConfigured,
  syncCrashReporting,
} from "./lib/crashReport";
import { rememberFocus } from "./lib/focusAreas";
import { KEYBOARD_NAV } from "./lib/focusModality";
import { installFocusReturn } from "./lib/focusReturn";
import { isImeEvent } from "./lib/ime";
import { restoreZoom } from "./lib/zoom";
import { startDeepLinks } from "./state/deepLinks";
import { sessionsListed } from "./state/engine";
import { useNewProjectDialog } from "./state/newProject";
import { forgetOutside, OUTSIDE_POLL_MS, refreshOutside, useOutside } from "./state/outside";
import { useScopeMachines } from "./state/settingsScope";
import { runShortcut } from "./state/shortcuts";
import {
  closeConfirm,
  dismissToast,
  openSettings,
  setOnboarding,
  setSwitcher,
  setView,
  shortcutFor,
  toast,
  useApp,
} from "./state/store";
import { installThreadHistory, navigateThreadHistory } from "./state/threadHistory";
import { startUpdateChecks, useUpdates } from "./state/updates";
import { whenPrimaryWindow } from "./state/windowRole";
import { useChatRecapWatch } from "./ui/ChatRecap";
import { ChatView } from "./ui/ChatView";
import { useIconEditor } from "./ui/projectIcons";

const ConnectRequests = lazy(() =>
  import("./ui/ConnectRequests").then((m) => ({ default: m.ConnectRequests })),
);

import { useLightboxOpen } from "./ui/lightboxState";

const Lightbox = lazy(() => import("./ui/Lightbox").then((m) => ({ default: m.Lightbox })));

const GrantDialog = lazy(() => import("./ui/Links").then((m) => ({ default: m.GrantDialog })));

import { useLoopBadges } from "./ui/LoopBadge";
import { PANEL_SLOT_ID } from "./ui/panelSlot";
import { cx, Pill } from "./ui/primitives";
import { Sidebar, useSidebarWidth } from "./ui/Sidebar";
import { Toaster } from "./ui/Toaster";
import { WindowControls } from "./ui/WindowControls";

function preload(module: Promise<unknown>) {
  void module.catch((error) => console.warn("Background preload failed", error));
}

let loadedSettings: typeof import("./ui/Settings").SettingsPage | undefined;
const loadSettings = async () => {
  const { SettingsPage } = await import("./ui/Settings");
  loadedSettings = SettingsPage;
  return { default: SettingsPage };
};
let loadedCommandPalette: typeof import("./ui/CommandPalette").CommandPalette | undefined;
export const loadCommandPalette = async () => {
  const { CommandPalette } = await import("./ui/CommandPalette");
  loadedCommandPalette = CommandPalette;
  return { default: CommandPalette };
};

const LazySettingsPage = lazy(loadSettings);
const LazyCommandPalette = lazy(loadCommandPalette);
const Onboarding = lazy(() => import("./ui/Onboarding").then((m) => ({ default: m.Onboarding })));
const Dashboard = lazy(() => import("./ui/Dashboard").then((m) => ({ default: m.Dashboard })));
const Loops = lazy(() => import("./ui/Loops").then((m) => ({ default: m.Loops })));
const MachinesView = lazy(() => import("./ui/MachinesView").then((m) => ({ default: m.MachinesView })));
const Review = lazy(() => import("./ui/Review").then((m) => ({ default: m.Review })));
const Compare = lazy(() => import("./ui/Compare"));
const ProjectIconEditor = lazy(() => import("./ui/ProjectIconEditor"));
const NewProjectDialogHost = lazy(() =>
  import("./ui/NewProjectDialog").then((m) => ({ default: m.NewProjectDialogHost })),
);
const ReleasePanel = lazy(() => import("./ui/WhatsNewCard").then((m) => ({ default: m.ReleasePanel })));
const OutsideApprovals = lazy(() =>
  import("./ui/OutsideApprovals").then((m) => ({ default: m.OutsideApprovals })),
);

/**
 * Paints the appearance on :root (lib/themes.ts) whenever the mode, the picked
 * theme, the engine's themes, the system appearance, the font or the chat width
 * change. It subscribes outside React, so a theme change re-renders nothing.
 */
function useTheme() {
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    paintAppearance();
    media.addEventListener("change", paintAppearance);
    const unsubscribe = useApp.subscribe((s, prev) => {
      if (
        s.theme !== prev.theme ||
        s.themeActive !== prev.themeActive ||
        s.themes !== prev.themes ||
        s.font !== prev.font ||
        s.textSize !== prev.textSize ||
        s.reduceTransparency !== prev.reduceTransparency ||
        s.windowTransparency !== prev.windowTransparency ||
        s.chatWidth !== prev.chatWidth
      )
        paintAppearance();
    });
    return () => {
      media.removeEventListener("change", paintAppearance);
      unsubscribe();
    };
  }, []);
}

function useFocusReturn() {
  useEffect(() => installFocusReturn(), []);
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isImeEvent(e)) return;
      // One table, one matcher (lib/keys.ts): Settings › Keyboard rebinds it and
      // this handler needs no change. A command the panel can change runs here;
      // the transcript matches "find in thread" itself.
      const command = shortcutFor(e);
      if (
        command &&
        ((e.repeat &&
          (command === "toggle-model-picker" || command === "toggle-panel" || command === "pin-thread")) ||
          (command === "settle-current-thread" && (e.repeat || focusedDraftField()?.value)) ||
          runShortcut(command))
      ) {
        e.preventDefault();
        return;
      }
      const s = useApp.getState();
      // A menu or dialog that closed on this Escape (Radix prevents its default) keeps the page.
      if (e.key === "Escape" && e.defaultPrevented) return;
      if (
        e.key === "Escape" &&
        !s.settings &&
        s.view.kind !== "chat" &&
        !s.switcherOpen &&
        !s.grant &&
        !s.confirm &&
        !(e.target as HTMLElement | null)?.closest("input, textarea, select, [contenteditable=true]")
      ) {
        setView({ kind: "chat" });
      } else if (
        e.key === "Escape" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        s.settings &&
        !s.onboardingOpen &&
        !s.switcherOpen &&
        !s.grant &&
        !s.confirm &&
        !blocksSettingsEscape(e.target)
      ) {
        e.preventDefault();
        openSettings(null);
        document.documentElement.setAttribute(KEYBOARD_NAV, "");
      }
    };
    const onMouse = (e: MouseEvent) => {
      if (e.button === 3 && navigateThreadHistory(-1)) e.preventDefault();
      else if (e.button === 4 && navigateThreadHistory(1)) e.preventDefault();
    };
    const stopHistory = installThreadHistory();
    window.addEventListener("keydown", onKey);
    window.addEventListener("mouseup", onMouse);
    // Each area's last focused control, so F6 returns to it (lib/focusAreas.ts).
    document.addEventListener("focusin", rememberFocus);
    return () => {
      stopHistory();
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mouseup", onMouse);
      document.removeEventListener("focusin", rememberFocus);
    };
  }, []);
}

function ConfirmDialog() {
  const confirm = useApp((s) => s.confirm);
  return (
    <Dialog.Root open={!!confirm} onOpenChange={(open) => !open && closeConfirm()}>
      <Dialog.Portal>
        <Dialog.Overlay className="rc-overlay fixed inset-0 z-50 bg-bg/60" />
        <Dialog.Content
          role="alertdialog"
          style={
            confirm?.preview
              ? { width: "min(760px, calc(100vw - 48px))", maxHeight: "90vh", overflowY: "auto" }
              : undefined
          }
          className="elevated fixed top-1/2 left-1/2 z-50 w-[min(420px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 p-5 outline-none"
        >
          {confirm && (
            <>
              <Dialog.Title className="font-semibold text-body">{confirm.title}</Dialog.Title>
              <Dialog.Description className="mt-1.5 text-callout text-fg-muted">
                {confirm.message}
              </Dialog.Description>
              {confirm.preview}
              <div className="mt-4 flex justify-end gap-2">
                <Dialog.Close asChild>
                  <Pill>Cancel</Pill>
                </Dialog.Close>
                {confirm.alt && (
                  <Pill
                    danger
                    onClick={() => {
                      closeConfirm();
                      confirm.alt?.run();
                    }}
                  >
                    {confirm.alt.action}
                  </Pill>
                )}
                <Pill
                  prominent
                  autoFocus
                  className={confirm.destructive ? "!bg-danger" : undefined}
                  onClick={() => {
                    closeConfirm();
                    confirm.run();
                  }}
                >
                  {confirm.action}
                </Pill>
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * Syncs crash reporting status with the shell and shows a one-time notice when
 * automatic crash reporting is active in a build with a configured DSN.
 */
function useCrashReportNotice() {
  const ready = useApp((s) => s.engine.phase === "ready");
  const onboarding = useApp((s) => s.onboardingOpen);
  const [configured, setConfigured] = useState(crashReportsConfigured);

  useEffect(() => subscribeCrashReportConfigured(() => setConfigured(crashReportsConfigured())), []);

  useEffect(() => {
    if (!ready) return;
    void syncCrashReporting();
  }, [ready]);

  useEffect(() => {
    if (!ready || !configured || onboarding) return;
    if (!crashReportsEnabled() || crashReportNoticeSeen()) return;
    toast("Anonymous crash reports are on (stack traces, app version, OS — never prompts or code).", "info", {
      id: CRASH_REPORT_NOTICE_ID,
      persist: true,
      action: {
        label: "Turn off",
        run: () => {
          setCrashReportsEnabled(false);
          dismissToast(CRASH_REPORT_NOTICE_ID);
          toast("Crash reports turned off.", "info");
        },
      },
    });
    let shown = true;
    return useApp.subscribe((state) => {
      const present = state.toasts.some((t) => t.id === CRASH_REPORT_NOTICE_ID && !t.leaving);
      if (shown && !present) {
        shown = false;
        markCrashReportNoticeSeen();
      }
    });
  }, [ready, configured, onboarding]);
}

function OutsideApprovalsHost() {
  const engine = useApp((s) => s.engine.phase);
  const machines = useScopeMachines();
  const byHost = useOutside((s) => s.byHost);
  const hosts = machines
    .filter((m) => m.online)
    .map((m) => m.host)
    .join("\u0000");
  const waiting = Object.values(byHost).some((s) => s.pending.length > 0 || s.signIns.length > 0);

  useEffect(() => {
    if (engine !== "ready") return;
    const list = hosts.split("\u0000");
    for (const host of Object.keys(useOutside.getState().byHost)) {
      if (!list.includes(host)) forgetOutside(host);
    }
    const ask = () => {
      for (const host of list) void refreshOutside(host);
    };
    ask();
    const timer = setInterval(ask, waiting ? OUTSIDE_POLL_MS : 30_000);
    return () => clearInterval(timer);
  }, [engine, hosts, waiting]);

  if (!waiting) return null;
  return (
    <Suspense fallback={null}>
      <OutsideApprovals />
    </Suspense>
  );
}

export function App() {
  useEffect(() => startDeepLinks(), []);
  useTheme();
  useFocusReturn();
  useShortcuts();
  useChatRecapWatch();
  useCrashReportNotice();
  useEffect(() => restoreZoom(), []);
  useEffect(() => whenPrimaryWindow(startUpdateChecks), []);
  // The sidebar's Loop badges: which threads loops ran in (issue 3937).
  useLoopBadges(useApp((s) => sessionsListed(s.engine)));
  useEffect(() => {
    const warm = () => {
      preload(loadCommandPalette());
      preload(loadSettings());
      preload(import("./ui/IconMotion.css"));
      preload(import("./ui/Transcript"));
    };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(warm, { timeout: 1500 });
      return () => cancelIdleCallback(id);
    }
    const timer = window.setTimeout(warm, 500);
    return () => window.clearTimeout(timer);
  }, []);
  const sidebarWidth = useSidebarWidth();
  const settings = useApp((s) => s.settings !== null);
  const SettingsPage = loadedSettings ?? LazySettingsPage;

  const onboarding = useApp((s) => s.onboardingOpen);
  const editingIcon = useIconEditor((s) => !!s.edit);
  const newProjectOpen = useNewProjectDialog((s) => s.request !== null);
  const release = useUpdates((s) => (s.whatsNew?.requested ? s.whatsNew : null));
  const view = useApp((s) => s.view);
  const granting = useApp((s) => !!s.grant);
  const notices = <Toaster contained={!settings} />;
  return (
    // Every tip times itself and shares one open/close behaviour (lib/hover.ts); the provider is
    // what Radix's Tooltip and HoverCard require, and nothing here waits on it.
    <Tooltip.Provider>
      <div className="relative h-full w-full overflow-hidden">
        {/*
          The window's own controls on Windows, at its top right over the main column's top row:
          they belong to the window, not to a view, so they stay with the sidebar hidden and
          whatever view is open (ui/WindowControls.tsx). macOS's traffic lights and Linux's
          native title bar draw themselves.
        */}
        <WindowControls />
        <div
          data-tauri-drag-region
          inert={settings}
          className={cx(
            "flex h-full w-full overflow-hidden",
            settings && "invisible",
            settings && "[content-visibility:hidden]",
          )}
        >
          <Sidebar sidebarWidth={sidebarWidth} />
          <div className="rc-main-panel relative flex min-w-0 flex-1 overflow-hidden bg-main">
            {/*
              The view and the terminal under it. The chat view's right panel draws
              as a card of its own in the slot after this one (ui/RightPanel.tsx),
              so it is never beside the board, the review or the compare view.
            */}
            <div className="flex min-w-0 flex-1 flex-col">
              <div key={view.kind} className="rc-in flex min-h-0 min-w-0 flex-1 flex-col">
                {view.kind === "chat" ? (
                  <ChatView />
                ) : (
                  <Suspense fallback={<div className="flex-1" />}>
                    {view.kind === "loops" && <Loops />}
                    {view.kind === "machines" && <MachinesView />}
                    {view.kind === "dashboard" && <Dashboard />}
                    {view.kind === "review" && <Review key={view.threadId} threadId={view.threadId} />}
                    {view.kind === "compare" && <Compare fanOut={view.fanOut} />}
                  </Suspense>
                )}
              </div>
            </div>
            {!settings && notices}
            {!settings && release && (
              <Suspense fallback={null}>
                <ReleasePanel release={release} />
              </Suspense>
            )}
          </div>
          <div
            id={PANEL_SLOT_ID}
            className={cx("z-1 flex min-h-0 shrink-0", (settings || release) && "hidden")}
          />
        </div>
      </div>
      {settings && (
        <Suspense fallback={null}>
          <SettingsPage sidebarWidth={sidebarWidth[0]} />
        </Suspense>
      )}
      {settings && notices}
      {settings && release && (
        <Suspense fallback={null}>
          <ReleasePanel release={release} overlay />
        </Suspense>
      )}
      <PaletteHost />
      <Suspense fallback={null}>{onboarding && <Onboarding onClose={() => setOnboarding(false)} />}</Suspense>
      <ConfirmDialog />
      {editingIcon && (
        <Suspense fallback={null}>
          <ProjectIconEditor />
        </Suspense>
      )}
      {granting && (
        <Suspense fallback={null}>
          <GrantDialog />
        </Suspense>
      )}
      {newProjectOpen && (
        <Suspense fallback={null}>
          <NewProjectDialogHost />
        </Suspense>
      )}
      <Suspense fallback={null}>
        <ConnectRequests />
      </Suspense>
      <OutsideApprovalsHost />
      <LightboxHost />
    </Tooltip.Provider>
  );
}

function LightboxHost() {
  const open = useLightboxOpen();
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <Lightbox />
    </Suspense>
  );
}

function PaletteHost() {
  const open = useApp((s) => s.switcherOpen);
  return open ? <PaletteLoader /> : null;
}

export function PaletteLoader() {
  const CommandPalette = loadedCommandPalette ?? LazyCommandPalette;
  const [toggleScope, setToggleScope] = useState(false);
  const [query, setQuery] = useState("");
  return (
    <Suspense
      fallback={
        <input
          autoFocus
          aria-label="Search threads and actions"
          placeholder="Search threads, projects, and commands…"
          className="fixed top-1/2 left-1/2 z-50 w-[min(640px,90vw)] -translate-x-1/2 -translate-y-1/2 rounded-xl bg-surface p-4 text-body elevated"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setSwitcher(false);
            if (e.key === "Tab") {
              e.preventDefault();
              if (!e.shiftKey) setToggleScope((v) => !v);
            }
          }}
        />
      }
    >
      <CommandPalette initialQuery={query} toggleScope={toggleScope} />
    </Suspense>
  );
}
