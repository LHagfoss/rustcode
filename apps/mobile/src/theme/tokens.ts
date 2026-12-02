/**
 * The desktop app's design tokens, as a typed theme.
 *
 * Copied from the RustCode desktop app so the phone reads as the same product:
 * every colour is a `--rc-*` variable in
 * `apps/desktop/src/index.css` (themes in `apps/desktop/src/lib/themes.ts`),
 * and the type scale and radii are the same steps. The desktop derives some
 * colours with `color-mix`; those are resolved here to the flat value the mix
 * produces, because React Native has no `color-mix` (`fillSubtle`, `fill`,
 * `fillStrong`, `message`, `scrim`). `knob` and `knobFg` are the desktop's two
 * fixed literals, the same in every theme.
 *
 * Radius: the default theme's scale (`--rc-radius-*`), not the compact or
 * larger variants.
 */

export type ThemeMode = 'light' | 'dark';

export interface ThemeColors {
  /** App background. */
  bg: string;
  /** Sidebar and list chrome. */
  sidebar: string;
  /** A raised panel. */
  surface: string;
  /** A panel on a panel: composer, cards. */
  surface2: string;
  /** A pressed or selected fill, drawn from the text colour so it stays neutral. */
  surface3: string;
  /** Resting fill of quiet controls (search field); `text` at 4.5%. */
  fillSubtle: string;
  /** Hover, pressed and chips; `text` at 8%. */
  fill: string;
  /** Pressed, an "on" icon button; `text` at 13%. */
  fillStrong: string;
  /** A sent message's bubble: `text` at 8.5% over `bg`. */
  message: string;
  border: string;
  borderStrong: string;
  text: string;
  textMuted: string;
  textFaint: string;
  accent: string;
  onAccent: string;
  danger: string;
  success: string;
  warning: string;
  focus: string;
  selection: string;
  codeBg: string;
  scrollbar: string;
  shadow: string;
  /** The part of an active control that moves or is picked; the same in every theme. */
  knob: string;
  /** The label drawn on `knob`; the same in every theme. */
  knobFg: string;
  /** A sheet's backdrop: `bg` at 52%, so the sheet reads over a dimmed page. */
  scrim: string;
}

/** The radii steps, in points. */
export interface ThemeRadii {
  xs: number;
  sm: number;
  md: number;
  lg: number;
  xl: number;
  xxl: number;
  xxxl: number;
  full: number;
  /**
   * The composer's box: one step rounder than a menu, so its corners read soft
   * over the text sliding under it (`--rc-composer-radius`).
   */
  composer: number;
}

/** The macOS text styles, one point up, as the desktop uses them. */
export interface ThemeTypography {
  caption: { fontSize: number; lineHeight: number };
  sub: { fontSize: number; lineHeight: number };
  callout: { fontSize: number; lineHeight: number };
  body: { fontSize: number; lineHeight: number };
  title3: { fontSize: number; lineHeight: number };
  title2: { fontSize: number; lineHeight: number };
  title: { fontSize: number; lineHeight: number };
}

/** The spacing steps the desktop uses (Tailwind's 1/2/3/4/6/8 at 4pt). */
export interface ThemeSpacing {
  half: number;
  one: number;
  two: number;
  three: number;
  four: number;
  five: number;
  six: number;
  eight: number;
}

export interface ThemeFonts {
  sans: string;
  mono: string;
  rounded: string;
}

export interface Theme {
  mode: ThemeMode;
  colors: ThemeColors;
  radii: ThemeRadii;
  typography: ThemeTypography;
  spacing: ThemeSpacing;
  fonts: ThemeFonts;
}

const LIGHT_COLORS: ThemeColors = {
  bg: '#ffffff',
  sidebar: '#f7f7f8',
  surface: '#eaeaea',
  surface2: '#ffffff',
  surface3: '#e4e4e6',
  fillSubtle: '#f5f5f5',
  fill: '#ececec',
  fillStrong: '#e1e1e1',
  message: '#ebebeb',
  border: '#0000000a',
  borderStrong: '#0000001f',
  text: '#171717',
  textMuted: '#5c5c5c',
  textFaint: '#9a9a9a',
  accent: '#2f6fe4',
  onAccent: '#ffffff',
  danger: '#d93d3d',
  success: '#1f9d55',
  warning: '#b7791f',
  focus: '#2f6fe4',
  selection: '#2f6fe433',
  codeBg: '#f6f6f7',
  scrollbar: '#00000026',
  shadow: '#0000001a',
  knob: '#ffffff',
  knobFg: '#171717',
  scrim: '#ffffff85',
};

const DARK_COLORS: ThemeColors = {
  bg: '#0b0b0c',
  sidebar: '#151517',
  surface: '#1d1d20',
  surface2: '#242428',
  surface3: '#2a2a2e',
  fillSubtle: '#151516',
  fill: '#1d1d1e',
  fillStrong: '#282829',
  message: '#1e1e1f',
  border: '#ffffff0a',
  borderStrong: '#ffffff1c',
  text: '#ededed',
  textMuted: '#a1a1a1',
  textFaint: '#6b6b6b',
  accent: '#93a3e8',
  onAccent: '#0b0b0c',
  danger: '#f26d6d',
  success: '#4ec27a',
  warning: '#e5a54b',
  focus: '#93a3e8',
  selection: '#93a3e84d',
  codeBg: '#111113',
  scrollbar: '#ffffff26',
  shadow: '#00000040',
  knob: '#ffffff',
  knobFg: '#171717',
  scrim: '#0b0b0c85',
};

const RADII: ThemeRadii = {
  xs: 6,
  sm: 8,
  md: 10,
  lg: 12,
  xl: 16,
  xxl: 20,
  xxxl: 26,
  full: 9999,
  composer: 20,
};

const TYPOGRAPHY: ThemeTypography = {
  caption: { fontSize: 11, lineHeight: 14 },
  sub: { fontSize: 12, lineHeight: 15 },
  callout: { fontSize: 13, lineHeight: 17 },
  body: { fontSize: 14, lineHeight: 19 },
  title3: { fontSize: 16, lineHeight: 21 },
  title2: { fontSize: 18, lineHeight: 23 },
  title: { fontSize: 23, lineHeight: 29 },
};

const SPACING: ThemeSpacing = {
  half: 2,
  one: 4,
  two: 8,
  three: 12,
  four: 16,
  five: 24,
  six: 32,
  eight: 48,
};

const FONTS: ThemeFonts = {
  // The desktop's stack, resolved by the platform: SF Pro on iOS.
  sans: 'System',
  mono: 'Menlo',
  rounded: 'System',
};

export const LIGHT_THEME: Theme = {
  mode: 'light',
  colors: LIGHT_COLORS,
  radii: RADII,
  typography: TYPOGRAPHY,
  spacing: SPACING,
  fonts: FONTS,
};

export const DARK_THEME: Theme = {
  mode: 'dark',
  colors: DARK_COLORS,
  radii: RADII,
  typography: TYPOGRAPHY,
  spacing: SPACING,
  fonts: FONTS,
};

/** The theme for a colour scheme; anything but `dark` is the light theme. */
export function themeFor(scheme: string | null | undefined): Theme {
  return scheme === 'dark' ? DARK_THEME : LIGHT_THEME;
}

export const themes: Record<ThemeMode, Theme> = {
  light: LIGHT_THEME,
  dark: DARK_THEME,
};
