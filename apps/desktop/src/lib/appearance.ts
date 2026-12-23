import { useApp } from "../state/store";
import { matchWindowTheme } from "./material";
import { syncThemeColor } from "./pwa";
import {
  appliedTheme,
  applyTheme,
  cachedTheme,
  resolveTheme,
  type Theme,
  type ThemeMode,
  type ThemesSnapshot,
} from "./themes";
import { paintTransparency, setUserReduceTransparency } from "./transparency";

interface PaintedTheme {
  root: HTMLElement;
  themes: ThemesSnapshot | null;
  themeActive: string;
  mode: ThemeMode;
  resolved: Theme;
}

let paintedTheme: PaintedTheme | null = null;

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
  const mode: ThemeMode = s.theme === "system" ? (systemDark ? "dark" : "light") : s.theme;
  const themeCurrent =
    paintedTheme !== null &&
    paintedTheme.root === root &&
    paintedTheme.themes === s.themes &&
    paintedTheme.themeActive === s.themeActive &&
    paintedTheme.mode === mode &&
    appliedTheme(root) === paintedTheme.resolved &&
    root.dataset.theme === mode;
  if (!themeCurrent) {
    const resolved = resolveTheme(s.themes, s.themeActive, mode, s.themes ? undefined : cachedTheme());
    applyTheme(resolved, root);
    root.dataset.theme = mode;
    syncThemeColor();
    paintedTheme = { root, themes: s.themes, themeActive: s.themeActive, mode, resolved };
  }
  matchWindowTheme(s.theme === "system" ? null : mode);
  if (root.dataset.font !== s.font) root.dataset.font = s.font;
  if (root.dataset.textSize !== s.textSize) root.dataset.textSize = s.textSize;
  if (root.dataset.chatWidth !== s.chatWidth) root.dataset.chatWidth = s.chatWidth;
  setUserReduceTransparency(s.reduceTransparency);
  paintTransparency(s.windowTransparency);
}
