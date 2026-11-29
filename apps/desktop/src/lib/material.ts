// The window's own material behind the sidebar (index.css `data-material`): macOS's `sidebar`
// vibrancy from `tauri.conf.json`, or Windows 11's Mica, which the shell applies when it builds the
// window (src-tauri/src/webview.rs) and the page shows only once the shell says it took (Windows 10
// has none). A browser (the mock) has no window behind the page and Linux windows are opaque, so
// neither gets the attribute and the sidebar stays solid there.
import { isTauri } from "../acp/transport";
import type { Platform } from "./platform";
import { shellCall } from "./shell";

export type Material = "vibrancy" | "mica" | "none";

/** The material known before the shell answers: macOS's vibrancy in the app's own window, else none. */
export function materialFor(platform: Platform, tauri: boolean): Material {
  return tauri && platform === "mac" ? "vibrancy" : "none";
}

/** What the Windows shell answered (`window_material`); anything else is none. */
export function materialFrom(answer: unknown): Material {
  return answer === "mica" ? "mica" : "none";
}

/** Whether the window shows a material through the sidebar (Settings › Appearance › Transparency). */
export function hasMaterial(): boolean {
  return typeof document !== "undefined" && document.documentElement.dataset.material !== undefined;
}

let windowMode: "light" | "dark" | null = null;

function setMaterial(material: Material) {
  if (material === "none") return;
  document.documentElement.dataset.material = material;
  void shellCall("window_theme", { mode: windowMode }).catch(() => undefined);
}

/** Sets `data-material` on <html>: before the first render on macOS, once the shell answers on Windows. */
export function applyMaterial(platform: Platform): Material {
  const material = materialFor(platform, isTauri());
  if (material !== "none") document.documentElement.dataset.material = material;
  else if (isTauri() && platform === "windows")
    void shellCall<string>("window_material")
      .then((answer) => setMaterial(materialFrom(answer)))
      .catch(() => undefined);
  return material;
}

/**
 * Gives the window the app's light or dark mode (`null` follows the system), so the material is
 * drawn in the tone the sidebar is tinted with. Only where there is a material; a material that
 * arrives later takes the last mode asked for.
 */
export function matchWindowTheme(mode: "light" | "dark" | null) {
  windowMode = mode;
  if (!hasMaterial()) return;
  void shellCall("window_theme", { mode }).catch(() => undefined);
}
