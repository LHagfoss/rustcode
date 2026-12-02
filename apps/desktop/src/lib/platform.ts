// The desktop OS the app runs on, as `data-platform` on <html>, so index.css can fit text, glass
// and motion to each web view (docs/design.md › Platforms): WebKit on macOS, WebView2 on Windows,
// WebKitGTK on Linux. The app reads the web view's user agent: there is no OS plugin, and each
// web view names its OS there. A browser (the mock, `dev:web`) is designed against the macOS
// look, so it gets `mac` whatever it runs on.

export type Platform = "mac" | "windows" | "linux";

/** The platform for a user agent; `tauri` is whether the page runs in the app's own web view. */
export function platformFor(userAgent: string, tauri: boolean): Platform {
  if (!tauri) return "mac";
  if (/Windows/i.test(userAgent)) return "windows";
  if (/Linux|X11|FreeBSD/i.test(userAgent) && !/Android/i.test(userAgent)) return "linux";
  return "mac";
}

/** The platform already read for a window: its user agent does not change, and every shortcut label asks. */
let read: { window: Window; platform: Platform } | undefined;

/** This page's platform. */
export function currentPlatform(): Platform {
  if (typeof window === "undefined") return "mac";
  if (read?.window !== window)
    read = { window, platform: platformFor(navigator.userAgent, "__TAURI_INTERNALS__" in window) };
  return read.platform;
}

/**
 * The platform the page was set up as: `data-platform` on <html> (applyPlatform), which a
 * browser's macOS look does not override, so the shell's own chrome follows it.
 */
export function appPlatform(): Platform {
  const set = typeof document === "undefined" ? undefined : document.documentElement.dataset.platform;
  if (set === "mac" || set === "windows" || set === "linux") return set;
  return currentPlatform();
}

/**
 * A dev or mock build's `?platform=mac|windows|linux`: the mock window and CI's UI screenshots
 * have no web view of their own, so this is how the shell's Windows chrome is looked at.
 * Nothing, in a built app or for an unknown name.
 */
export function platformOverride(search: string, dev: boolean): Platform | null {
  if (!dev) return null;
  const name = new URLSearchParams(search).get("platform");
  return name === "mac" || name === "windows" || name === "linux" ? name : null;
}

/** Whether this build takes `?platform=`: a dev server or the mock, never the app itself. */
function takesOverride(): boolean {
  return import.meta.env.DEV || import.meta.env.VITE_TRANSPORT === "mock";
}

/** The platform the page starts as: the override when one is asked for, else the web view's own. */
export function initialPlatform(): Platform {
  if (typeof window === "undefined") return "mac";
  return platformOverride(window.location.search, takesOverride()) ?? currentPlatform();
}

/** Sets `data-platform` on <html>; call before the first render, so nothing paints in the wrong look. */
export function applyPlatform(): Platform {
  const platform = initialPlatform();
  document.documentElement.dataset.platform = platform;
  return platform;
}

/** Whether the platform paints the decorative blurs (the banner's) and the window material: macOS alone. The in-app glass is everywhere (lib/transparency.ts). */
export function paintsBlur(platform: Platform = appPlatform()): boolean {
  return platform === "mac";
}

/** The system file browser name in actions. */
export function fileManagerName(platform: Platform = currentPlatform()): string {
  return platform === "mac" ? "Finder" : platform === "windows" ? "Explorer" : "file manager";
}

/** The system destination for recoverable deletion. */
export function trashName(platform: Platform = currentPlatform()): string {
  return platform === "windows" ? "Recycle Bin" : "Trash";
}

/** The platform primary shortcut modifier. */
export function primaryModifier(
  event: { metaKey: boolean; ctrlKey: boolean },
  platform: Platform = currentPlatform(),
): boolean {
  return platform === "mac" ? event.metaKey : event.ctrlKey;
}

/** A wheel gesture that zooms a picture: Ctrl-wheel pinches on macOS. */
export function zoomGestureModifier(
  event: { metaKey: boolean; ctrlKey: boolean },
  platform: Platform = currentPlatform(),
): boolean {
  return primaryModifier(event, platform) || (platform === "mac" && event.ctrlKey);
}
