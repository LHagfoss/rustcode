import { useApp } from "../state/store";
import { matchWindowTheme } from "./material";
import { syncThemeColor } from "./pwa";
import { applyTheme, cachedTheme, resolveTheme } from "./themes";
import { paintTransparency, setUserReduceTransparency } from "./transparency";

/**
 * Paints the whole appearance on :root from the store: the theme's tokens, `data-theme` for the
 * mode, the font, text size and chat width, and the transparency. `main.tsx` calls it before the
 * first render, so the app starts in the kept theme instead of the system's default; `App` calls
 * it again whenever one of them changes.
 */
export function paintAppearance(): void {
  const s = useApp.getState();
  const root = document.documentElement;
  const systemDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true;
  const mode = s.theme === "system" ? (systemDark ? "dark" : "light") : s.theme;
  applyTheme(resolveTheme(s.themes, s.themeActive, mode, s.themes ? undefined : cachedTheme()));
  root.dataset.theme = mode;
  syncThemeColor();
  matchWindowTheme(s.theme === "system" ? null : mode);
  root.dataset.font = s.font;
  root.dataset.textSize = s.textSize;
  root.dataset.chatWidth = s.chatWidth;
  setUserReduceTransparency(s.reduceTransparency);
  paintTransparency(s.transparency, s.windowTransparency);
}
