import { lazy, StrictMode, Suspense, useLayoutEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { defaultTransport, isTauri } from "./acp/transport";
import "./index.css";
import { paintAppearance } from "./lib/appearance";
import { installCrashReporting } from "./lib/crashReport";
import { installFocusModality } from "./lib/focusModality";
import { captureInstallPrompt } from "./lib/installApp";
import { applyMaterial } from "./lib/material";
import { applyPlatform } from "./lib/platform";
import {
  currentWebSurface,
  MOBILE_MAX_WIDTH,
  registerPwaServiceWorker,
  subscribeWebSurface,
  writeWebSurfacePreference,
} from "./lib/pwa";
import { quietNativeChrome } from "./lib/quietNative";
import { shellCall } from "./lib/shell";
import { installReduceTransparency, setSystemReduceTransparency } from "./lib/transparency";
import { startFleetSync } from "./state/fleet";
import { startMachines } from "./state/machines";
import * as store from "./state/store";
import { toggleSidebar } from "./state/viewActions";
import { startWindowSync } from "./state/windowSync";
import { Recoverable } from "./ui/Recover";

// The OS look (fonts, glass, motion; docs/design.md › Platforms), before the first render.
const platform = applyPlatform();

// Glass goes solid when the user, the system or a web view that cannot blur asks (lib/transparency.ts).
// The kept switch is read here, not in App's effect, so the first frame is already solid for someone
// who asked for that; the system's answer follows below, once the shell has it.
installReduceTransparency();

// The kept theme and mode before the first render, so a start does not flash the system's look.
paintAppearance();

// The window's material shows through the sidebar where there is one (macOS; lib/material.ts).
applyMaterial(platform);

// Surfaces are opaque (docs/design.md); the few frosted ones go solid under Reduce transparency.
if (isTauri() && platform === "mac") {
  void shellCall<boolean>("reduce_transparency")
    .then(setSystemReduceTransparency)
    .catch(() => undefined);
}

// Focus rings only while the keyboard moves focus: on from a Tab, off at the next click.
installFocusModality();

installCrashReporting();

// No native title tooltips or Writing Tools: the app has its own tooltips (lib/quietNative.ts).
quietNativeChrome();

registerPwaServiceWorker();
captureInstallPrompt();

const root = document.getElementById("root");
if (!root) throw new Error("No #root element");

// `?catalog` in a dev build: the shared controls on one page, without an engine (ui/Catalog.tsx).
const catalog = import.meta.env.DEV && new URLSearchParams(window.location.search).has("catalog");

const MobileApp = lazy(() => import("./mobile/MobileApp").then((m) => ({ default: m.MobileApp })));

function RootShell() {
  const surface = useSyncExternalStore(subscribeWebSurface, currentWebSurface, () => "desktop");
  const narrowDesktop = useSyncExternalStore(
    subscribeWebSurface,
    () => currentWebSurface() === "desktop" && window.innerWidth <= MOBILE_MAX_WIDTH,
    () => false,
  );
  useLayoutEffect(() => {
    if (!isTauri() && narrowDesktop && !store.useApp.getState().sidebarHidden) toggleSidebar();
  }, [narrowDesktop]);
  if (surface === "mobile") {
    return (
      <Suspense fallback={<div className="h-full w-full bg-bg" />}>
        <MobileApp />
      </Suspense>
    );
  }
  if (isTauri()) return <App />;
  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 justify-end bg-bg px-3">
        <button
          type="button"
          className="min-h-9 rounded-full px-2 text-callout text-accent hover:bg-fill"
          onClick={() => {
            store.useApp.setState({ settings: null });
            writeWebSurfacePreference("mobile");
          }}
        >
          Return to mobile
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <App />
      </div>
    </div>
  );
}

if (catalog) {
  void import("./ui/Catalog").then(({ Catalog }) => createRoot(root).render(<Catalog />));
} else {
  if (isTauri())
    void import("./lib/freeze").then(({ watchFreezes }) =>
      watchFreezes(
        () => {
          const { selectedId, threads } = store.useApp.getState();
          const thread = selectedId ? threads[selectedId] : undefined;
          const running = !!thread?.turn;
          return { running, streaming: running && thread?.items.at(-1)?.kind === "assistant" };
        },
        (incident) => {
          void shellCall("record_freeze", { incident }).catch(() => undefined);
        },
      ),
    );
  createRoot(root).render(
    <StrictMode>
      <Recoverable>
        <RootShell />
      </Recoverable>
    </StrictMode>,
  );
}

// Dev builds expose the store and its actions, so an agent can drive and inspect the UI
// (`window.__rustcode.useApp.getState()`), as DebugDriver does for the SwiftUI app.
// `?transport=perf` exposes them in a production build too, for `bun run perf`.
if (import.meta.env.DEV || new URLSearchParams(window.location.search).get("transport") === "perf")
  Object.assign(window, { __rustcode: store });

function restoreWebThread() {
  const key = "rustcode.webThread";
  try {
    let restore = sessionStorage.getItem(key);
    store.useApp.subscribe((state, previous) => {
      if (state.selectedId !== previous.selectedId) {
        restore = null;
        try {
          if (state.selectedId) sessionStorage.setItem(key, state.selectedId);
          else sessionStorage.removeItem(key);
        } catch {
          return;
        }
      } else if (
        restore &&
        state.sessions !== previous.sessions &&
        state.sessions.some((s) => s.id === restore)
      ) {
        const id = restore;
        restore = null;
        store.selectThread(id);
      }
    });
  } catch {
    return;
  }
}

if (!catalog) {
  startWindowSync();
  if (!isTauri()) restoreWebThread();
  void defaultTransport().then(async (transport) => {
    await store.connect(transport);
    // The other computers this app is paired with (Settings › Machines): their own supervisors.
    await startMachines();
    // Names, versions and last-seen times of every computer the pairings reach (state/fleet.ts).
    startFleetSync();
    void import("./state/folderSync").then(
      ({ startFolderSync }) => startFolderSync(),
      () => store.toast("Could not load folder sync. Reload to try again.", "error"),
    );
  });
}

// `?queuePreview` in a dev browser with the mock: a thread's queue, for screenshots (state/queuePreview.ts).
if (import.meta.env.DEV) void import("./state/queuePreview").then((m) => m.installQueuePreview());

// `?snoozed=working` in a dev browser with the mock: a thread that works while it sleeps
// (state/snoozePreview.ts).
if (import.meta.env.DEV) void import("./state/snoozePreview").then((m) => m.installSnoozePreview());

// A draft written in the last moment before the window closes still reaches app storage.
window.addEventListener("beforeunload", () => store.flushDrafts());

// ⌘⌥F: the frame-rate overlay (docs/desktop.md › Native frame rate). Dev builds only.
if (import.meta.env.DEV) void import("./lib/perfOverlay").then((m) => m.installPerfOverlay());
