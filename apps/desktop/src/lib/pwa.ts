import { isTauri } from "../acp/transport";

export type WebSurface = "mobile" | "desktop";

const SURFACE_STORAGE_KEY = "rustcode.webSurface";
export const MOBILE_MAX_WIDTH = 767;
const surfaceListeners = new Set<() => void>();

function notifySurfaceListeners(): void {
  for (const listener of surfaceListeners) listener();
}

export interface WebSurfaceInput {
  tauri: boolean;
  search: string;
  pathname: string;
  stored: string | null;
  viewportWidth: number;
}

function webSurfaceOverride(search: string, pathname: string): WebSurface | null {
  const query = new URLSearchParams(search).get("view");
  if (query === "mobile" || query === "desktop") return query;
  if (pathname === "/desk" || pathname.startsWith("/desk/")) return "desktop";
  if (pathname === "/m" || pathname.startsWith("/m/")) return "mobile";
  return null;
}

/** Decide whether a browser session renders the mobile PWA or the desktop web interface. */
export function resolveWebSurface(input: WebSurfaceInput): WebSurface {
  if (input.tauri) return "desktop";
  const override = webSurfaceOverride(input.search, input.pathname);
  if (override) return override;
  if (input.stored === "mobile" || input.stored === "desktop") return input.stored;
  return input.viewportWidth > 0 && input.viewportWidth <= MOBILE_MAX_WIDTH ? "mobile" : "desktop";
}

export function currentWebSurfaceSetting(): WebSurface | "auto" {
  return (
    webSurfaceOverride(window.location.search, window.location.pathname) ??
    readWebSurfacePreference() ??
    "auto"
  );
}

/** Read the stored mobile/desktop web preference, or null when automatic. */
export function readWebSurfacePreference(): WebSurface | null {
  try {
    const value = globalThis.localStorage?.getItem(SURFACE_STORAGE_KEY);
    return value === "mobile" || value === "desktop" ? value : null;
  } catch {
    return null;
  }
}

export function webSurfaceUrl(url: URL, surface: WebSurface | null): URL {
  const next = new URL(url);
  const prefix = next.pathname.match(/^\/(m|desk)(?=\/|$)/)?.[0];
  if (prefix) {
    const replacement = surface === "desktop" ? "/desk" : surface === "mobile" ? "/m" : "";
    next.pathname = replacement + next.pathname.slice(prefix.length) || "/";
  }
  if (surface) next.searchParams.set("view", surface);
  else next.searchParams.delete("view");
  return next;
}

export function writeWebSurfacePreference(surface: WebSurface | null): void {
  if (typeof window !== "undefined" && !isTauri()) {
    const url = webSurfaceUrl(new URL(window.location.href), surface);
    window.history.replaceState(window.history.state, "", url);
  }
  try {
    if (surface === null) globalThis.localStorage?.removeItem(SURFACE_STORAGE_KEY);
    else globalThis.localStorage?.setItem(SURFACE_STORAGE_KEY, surface);
  } catch {
    return;
  } finally {
    notifySurfaceListeners();
  }
}

/** Subscribe to surface preference or viewport breakpoint changes in browser builds. */
export function subscribeWebSurface(listener: () => void): () => void {
  surfaceListeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      surfaceListeners.delete(listener);
    };
  }
  const onChange = () => listener();
  window.addEventListener("resize", onChange);
  window.addEventListener("popstate", onChange);
  window.addEventListener("storage", onChange);
  return () => {
    surfaceListeners.delete(listener);
    window.removeEventListener("resize", onChange);
    window.removeEventListener("popstate", onChange);
    window.removeEventListener("storage", onChange);
  };
}

/** Resolve the active surface for the current window. */
export function currentWebSurface(): WebSurface {
  const width =
    typeof window !== "undefined" && typeof window.innerWidth === "number" ? window.innerWidth : 1280;
  return resolveWebSurface({
    tauri: isTauri(),
    search: typeof window !== "undefined" ? window.location.search : "",
    pathname: typeof window !== "undefined" ? window.location.pathname : "/",
    stored: readWebSurfacePreference(),
    viewportWidth: width,
  });
}

/** Whether the browser environment should register the PWA service worker. */
export function shouldRegisterServiceWorker(input: {
  tauri: boolean;
  dev: boolean;
  protocol: string;
  hostname: string;
  hasServiceWorker: boolean;
}): boolean {
  if (input.tauri || input.dev || !input.hasServiceWorker) return false;
  if (input.protocol === "https:") return true;
  return (
    input.protocol === "http:" &&
    (input.hostname === "localhost" || input.hostname === "127.0.0.1" || input.hostname === "[::1]")
  );
}

/** Register `/sw.js` in production web/hub builds so phones can install RustCode as a PWA. */
export function registerPwaServiceWorker(): void {
  if (typeof window === "undefined" || typeof navigator === "undefined") return;
  const ok = shouldRegisterServiceWorker({
    tauri: isTauri(),
    dev: import.meta.env.DEV,
    protocol: window.location.protocol,
    hostname: window.location.hostname,
    hasServiceWorker: "serviceWorker" in navigator,
  });
  if (!ok) return;
  const register = () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => undefined);
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

/** Keep the browser chrome and status bar tint matched to the active RustCode theme background. */
export function syncThemeColor(): void {
  if (typeof document === "undefined") return;
  const color = getComputedStyle(document.documentElement).getPropertyValue("--rc-bg").trim();
  if (!color) return;
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"][data-rc-dynamic]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.setAttribute("data-rc-dynamic", "true");
    document.head.appendChild(meta);
  }
  meta.content = color;
}
