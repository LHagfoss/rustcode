// design-lint: allow-file (the built-in themes' token values, mirrored from index.css)
// Themes (docs/themes.md, docs/design.md): the engine lists them
// (`_rustcode/themes`), and the app writes the active one's tokens onto
// :root as `--rc-*` variables, so a change applies live without
// re-rendering React. Without the engine methods the built-in themes below
// (the values in index.css) are all there is.

import { arr, type Json, obj, str } from "../acp/jsonrpc";
import { readStorage, writeStorage } from "./storage";

export const ThemeMethod = {
  list: "_rustcode/themes",
  set: "_rustcode/themes/set",
  create: "_rustcode/themes/new",
  changed: "_rustcode/themes/changed",
} as const;

/** The semantic tokens, as theme files and the engine spell them. */
export const TOKENS = [
  "bg",
  "sidebar",
  "surface",
  "surface_2",
  "surface_3",
  "border",
  "border_strong",
  "text",
  "text_muted",
  "text_faint",
  "accent",
  "accent_text",
  "danger",
  "success",
  "warning",
  "focus",
  "selection",
  "code_bg",
  "scrollbar",
] as const;

export const ROLES = [
  "message",
  "message_text",
  "composer_hue",
  "composer_border",
  "composer_footer_bg",
  "send",
  "send_text",
  "sidebar_hover",
  "sidebar_selected",
  "sidebar_text",
  "sidebar_muted",
  "header_bg",
  "glass_bg",
  "glass_bg_strong",
  "separator",
  "fill_subtle",
  "fill",
  "fill_strong",
  "knob",
  "knob_fg",
  "code_inline",
  "diff_add",
  "diff_del",
  "diff_add_word",
  "diff_del_word",
  "chart_violet",
  "effort_peak",
] as const;
export type Role = (typeof ROLES)[number];
export type Token = (typeof TOKENS)[number];
export type ThemeMode = "dark" | "light";
export type Radius = "sharp" | "default" | "round";

export interface Theme {
  name: string;
  description: string;
  source: "builtin" | "user" | "project";
  path?: string;
  mode: ThemeMode;
  tokens: Record<Token, string> & Partial<Record<Role, string>>;
  radius: Radius;
}

export interface ThemesSnapshot {
  active: string;
  themes: Theme[];
}

/** `surface_2` → `--rc-surface-2`. */
export function cssName(token: Token | Role): string {
  return `--rc-${token.replace(/_/g, "-")}`;
}

const DARK: Record<Token, string> = {
  bg: "#0a0a0a",
  sidebar: "#000000",
  surface: "#111111",
  surface_2: "#171717",
  surface_3: "#262626",
  border: "#ffffff14",
  border_strong: "#ffffff1f",
  text: "#f5f5f5",
  text_muted: "#a3a3a3",
  text_faint: "#8f8f8f",
  accent: "#60a5fa",
  accent_text: "#0a0a0a",
  danger: "#f87171",
  success: "#34d399",
  warning: "#fbbf24",
  focus: "#60a5fa",
  selection: "#60a5fa40",
  code_bg: "#111111",
  scrollbar: "#ffffff26",
};

const LIGHT: Record<Token, string> = {
  bg: "#ffffff",
  sidebar: "#fafafa",
  surface: "#f4f4f5",
  surface_2: "#ffffff",
  surface_3: "#e4e4e7",
  border: "#0000000f",
  border_strong: "#0000001a",
  text: "#18181b",
  text_muted: "#52525b",
  text_faint: "#63636b",
  accent: "#1b4ed8",
  accent_text: "#ffffff",
  danger: "#b91c1c",
  success: "#065f46",
  warning: "#92400e",
  focus: "#1b4ed8",
  selection: "#1b4ed833",
  code_bg: "#fafafa",
  scrollbar: "#00000026",
};

const OLED: Record<Token, string> = {
  ...DARK,
  bg: "#000000",
  sidebar: "#090909",
  surface: "#141414",
  surface_2: "#1c1c1c",
  surface_3: "#252525",
  border: "#ffffff0a",
  border_strong: "#ffffff17",
  text: "#f2f1ee",
  text_muted: "#b6b5b0",
  text_faint: "#8e8d89",
  accent: "#93a3e8",
  accent_text: "#0b0b0c",
  danger: "#f26d6d",
  success: "#4ec27a",
  warning: "#e5a54b",
  focus: "#93a3e8",
  selection: "#93a3e84d",
  code_bg: "#101012",
};

/** The app's own themes: the values index.css paints before any theme is applied. */
export const BUILTIN_THEMES: Theme[] = [
  {
    name: "rustcode",
    description: "RustCode dark",
    source: "builtin",
    mode: "dark",
    tokens: DARK,
    radius: "default",
  },
  {
    name: "nightly-black",
    description: "Pure black panes with raised messages and blue controls",
    source: "builtin",
    mode: "dark",
    radius: "default",
    tokens: {
      bg: "#000000",
      sidebar: "#000000",
      surface: "#111111",
      surface_2: "#141414",
      surface_3: "#1e1e1e",
      border: "#141414",
      border_strong: "#242424",
      text: "#f5f5f5",
      text_muted: "#a3a3a3",
      text_faint: "#8f8f8f",
      accent: "#51a2ff",
      accent_text: "#000000",
      danger: "#ff6467",
      success: "#00d492",
      warning: "#ffb900",
      focus: "#51a2ff",
      selection: "#343a47",
      code_bg: "#111111",
      scrollbar: "#222222",
      message: "#1e1e1e",
      message_text: "#f5f5f5",
      composer_hue: "#070707",
      composer_border: "#191919",
      send: "#346bf1",
      send_text: "#ffffff",
      sidebar_hover: "#141414",
      sidebar_selected: "#121212",
      sidebar_text: "#f1f3f7",
      sidebar_muted: "#a3a3a3",
      separator: "#141414",
      glass_bg_strong: "#111111",
    },
  },
  {
    name: "oled",
    description: "OLED black",
    source: "builtin",
    mode: "dark",
    tokens: OLED,
    radius: "default",
  },
  {
    name: "light",
    description: "RustCode light",
    source: "builtin",
    mode: "light",
    tokens: LIGHT,
    radius: "default",
  },
];

const COLOR = /^#[0-9a-fA-F]{3,8}$/;

export function parseTheme(value: Json | undefined): Theme | undefined {
  const o = obj(value);
  const name = str(o?.name);
  if (!o || !name) return undefined;
  const mode: ThemeMode = str(o.mode) === "light" ? "light" : "dark";
  const raw = obj(o.tokens) ?? {};
  const fallback = mode === "light" ? LIGHT : DARK;
  const tokens = {} as Theme["tokens"];
  for (const t of TOKENS) {
    const v = str(raw[t]);
    tokens[t] = v && COLOR.test(v) ? v : fallback[t];
  }
  for (const role of ROLES) {
    const value = str(raw[role]);
    if (value && COLOR.test(value)) tokens[role] = value;
  }
  const radius = str(o.radius);
  const source = str(o.source);
  return {
    name,
    description: str(o.description) ?? name,
    source: source === "user" || source === "project" ? source : "builtin",
    path: str(o.path),
    mode,
    tokens,
    radius: radius === "sharp" || radius === "round" ? radius : "default",
  };
}

export function parseThemes(value: Json): ThemesSnapshot {
  const root = obj(value);
  const themes = arr(root?.themes)
    .map(parseTheme)
    .filter((t): t is Theme => !!t);
  return { active: str(root?.active) ?? themes[0]?.name ?? "rustcode", themes };
}

/**
 * The theme to paint in `mode`: the active one when it is that mode, else a built-in of it. Before
 * the engine lists its themes, `cached` (the last one applied) stands in for the active one.
 */
export function resolveTheme(
  snapshot: ThemesSnapshot | null,
  active: string,
  mode: ThemeMode,
  cached?: Theme,
): Theme {
  if (!snapshot && cached?.name === active && cached.mode === mode) return cached;
  const themes = snapshot?.themes.length ? snapshot.themes : BUILTIN_THEMES;
  const chosen = themes.find((t) => t.name === active);
  if (chosen?.mode === mode) return chosen;
  return (
    themes.find(
      (t) => t.source === "builtin" && t.mode === mode && BUILTIN_THEMES.some((b) => b.name === t.name),
    ) ?? BUILTIN_THEMES.find((t) => t.mode === mode)!
  );
}

const CACHE = "rustcode.themeTokens";
const appliedThemes = new WeakMap<HTMLElement, Theme>();

/** Returns the theme last applied to `root` by `applyTheme`. */
export function appliedTheme(root: HTMLElement = document.documentElement): Theme | undefined {
  return appliedThemes.get(root);
}

/**
 * Paints `theme` on :root: tokens as inline variables (they win over
 * index.css), `data-theme` for the mode and `data-radius` for the scale.
 * React does not re-render; everything reads the variables.
 */
export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement, persist = true): void {
  const builtin = BUILTIN_THEMES.find((b) => b.name === theme.name && b.source === theme.source);
  for (const t of TOKENS) {
    // A built-in theme is index.css itself: no inline values to go stale.
    if (
      builtin &&
      (builtin.name === "rustcode" || builtin.name === "light") &&
      builtin.tokens[t] === theme.tokens[t]
    )
      root.style.removeProperty(cssName(t));
    else root.style.setProperty(cssName(t), theme.tokens[t]);
  }
  for (const role of ROLES) {
    const value = theme.tokens[role];
    if (value) root.style.setProperty(cssName(role), value);
    else root.style.removeProperty(cssName(role));
  }
  root.dataset.themeName = theme.name;
  root.dataset.radius = theme.radius;
  appliedThemes.set(root, theme);
  // Not kept in a private window: the next start paints the default first.
  if (persist) writeStorage(CACHE, JSON.stringify(theme));
}

/** The last theme applied, kept for the next start: it stands in until the engine lists its themes. */
export function cachedTheme(): Theme | undefined {
  try {
    const raw = readStorage(CACHE);
    return raw ? parseTheme(JSON.parse(raw) as Json) : undefined;
  } catch {
    return undefined;
  }
}
