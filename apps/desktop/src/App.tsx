import { Dialog, Tooltip } from "radix-ui";
import { lazy, Suspense, useEffect, useState } from "react";
import { paintAppearance } from "./lib/appearance";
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
import { ConnectRequests } from "./ui/ConnectRequests";
import { Lightbox } from "./ui/Lightbox";
import { GrantDialog } from "./ui/Links";
import { useLoopBadges } from "./ui/LoopBadge";
import { PANEL_SLOT_ID } from "./ui/panelSlot";
import { cx, Pill } from "./ui/primitives";
import { Sidebar } from "./ui/Sidebar";
import { Toaster } from "./ui/Toaster";
import { WindowControls } from "./ui/WindowControls";

const loadSettings = () => import("./ui/Settings");
const loadCommandPalette = () => import("./ui/CommandPalette");

const SettingsPage = lazy(() => loadSettings().then((m) => ({ default: m.SettingsPage })));
const CommandPalette = lazy(() => loadCommandPalette().then((m) => ({ default: m.CommandPalette })));
const Onboarding = lazy(() => import("./ui/Onboarding").then((m) => ({ default: m.Onboarding })));
const Inbox = lazy(() => import("./ui/Inbox").then((m) => ({ default: m.Inbox })));
const Board = lazy(() => import("./ui/Board").then((m) => ({ default: m.Board })));
const Dashboard = lazy(() => import("./ui/Dashboard").then((m) => ({ default: m.Dashboard })));
const Loops = lazy(() => import("./ui/Loops").then((m) => ({ default: m.Loops })));
const MachinesView = lazy(() => import("./ui/MachinesView").then((m) => ({ default: m.MachinesView })));
const Review = lazy(() => import("./ui/Review").then((m) => ({ default: m.Review })));
const Compare = lazy(() => import("./ui/Compare").then((m) => ({ default: m.Compare })));
const NewProjectDialogHost = lazy(() =>
  import("./ui/NewProjectDialog").then((m) => ({ default: m.NewProjectDialogHost })),
);
const WhatsNewCard = lazy(() => import("./ui/WhatsNewCard").then((m) => ({ default: m.WhatsNewCard })));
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
        ((e.repeat && (command === "toggle-model-picker" || command === "toggle-panel")) ||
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
      } else if (e.key === "Escape" && s.settings && !s.onboardingOpen) {
        const target = e.target as HTMLElement | null;
        if (!target?.closest("input, textarea, [contenteditable=true]")) openSettings(null);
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
          className="elevated fixed top-1/2 left-1/2 z-50 w-[min(420px,calc(100vw-48px))] -translate-x-1/2 -translate-y-1/2 p-5 outline-none"
        >
          {confirm && (
            <>
              <Dialog.Title className="font-semibold text-body">{confirm.title}</Dialog.Title>
              <Dialog.Description className="mt-1.5 text-callout text-fg-muted">
                {confirm.message}
              </Dialog.Description>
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
      void import("./ui/IconMotion.css");
      void import("./ui/Transcript");
      void loadSettings();
      void loadCommandPalette();
    };
    if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(warm, { timeout: 1500 });
      return () => cancelIdleCallback(id);
    }
    const timer = window.setTimeout(warm, 1500);
    return () => window.clearTimeout(timer);
  }, []);
  const settings = useApp((s) => s.settings !== null);
  const switcherOpen = useApp((s) => s.switcherOpen);
  const onboarding = useApp((s) => s.onboardingOpen);
  const newProjectOpen = useNewProjectDialog((s) => s.request !== null);
  const whatsNewOpen = useUpdates((s) => s.whatsNew !== null);
  const [whatsNewLoaded, setWhatsNewLoaded] = useState(whatsNewOpen);
  if (whatsNewOpen && !whatsNewLoaded) setWhatsNewLoaded(true);
  const view = useApp((s) => s.view);
  return (
    // Every tip times itself and shares one open/close behaviour (lib/hover.ts); the provider is
    // what Radix's Tooltip and HoverCard require, and nothing here waits on it.
    <Tooltip.Provider>
      {/*
        One shell, never unmounted. Settings swaps the sidebar's list and the view,
        which stay mounted underneath, hidden and inert (docs/design.md › Settings),
        so closing it shows the thread exactly where it was (scroll, drafts, open
        rows) in one frame.
      */}
      <div className="relative h-full w-full overflow-hidden">
        {/*
          The window's own controls on Windows, at its top right over the main column's top row:
          they belong to the window, not to a view, so they stay with the sidebar hidden and
          whatever view is open (ui/WindowControls.tsx). macOS's traffic lights and Linux's
          native title bar draw themselves.
        */}
        <WindowControls />
        <div data-tauri-drag-region className="flex h-full w-full overflow-hidden">
          <Sidebar />
          <div className="rc-main-panel relative flex min-w-0 flex-1 overflow-hidden bg-main">
            {/*
              The view and the terminal under it. The chat view's right panel draws
              as a card of its own in the slot after this one (ui/RightPanel.tsx),
              so it is never beside the board, the review or the compare view.
            */}
            <div className={cx("flex min-w-0 flex-1 flex-col", settings && "invisible")} inert={settings}>
              <div key={view.kind} className="rc-in flex min-h-0 min-w-0 flex-1 flex-col">
                {view.kind === "chat" ? (
                  <ChatView />
                ) : (
                  <Suspense fallback={<div className="flex-1" />}>
                    {view.kind === "inbox" && <Inbox />}
                    {view.kind === "board" && <Board />}
                    {view.kind === "loops" && <Loops />}
                    {view.kind === "machines" && <MachinesView />}
                    {view.kind === "dashboard" && <Dashboard />}
                    {view.kind === "review" && <Review key={view.threadId} threadId={view.threadId} />}
                    {view.kind === "compare" && <Compare fanOut={view.fanOut} />}
                  </Suspense>
                )}
              </div>
            </div>
            {settings && (
              <div className="rc-in absolute inset-0 flex">
                <Suspense fallback={<div className="flex-1" />}>
                  <SettingsPage />
                </Suspense>
              </div>
            )}
            <Toaster contained>
              {whatsNewLoaded && (
                <Suspense fallback={null}>
                  <WhatsNewCard />
                </Suspense>
              )}
            </Toaster>
          </div>
          <div id={PANEL_SLOT_ID} className={cx("z-1 flex min-h-0 shrink-0", settings && "hidden")} />
        </div>
      </div>
      {switcherOpen && (
        <Suspense fallback={null}>
          <CommandPalette />
        </Suspense>
      )}
      <Suspense fallback={null}>{onboarding && <Onboarding onClose={() => setOnboarding(false)} />}</Suspense>
      <ConfirmDialog />
      <GrantDialog />
      {newProjectOpen && (
        <Suspense fallback={null}>
          <NewProjectDialogHost />
        </Suspense>
      )}
      <ConnectRequests />
      <OutsideApprovalsHost />
      <Lightbox />
    </Tooltip.Provider>
  );
}
