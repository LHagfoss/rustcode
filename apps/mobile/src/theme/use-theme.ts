/** The phone always uses the desktop dark palette, including native sheets. */
import { DARK_THEME, type Theme } from './tokens';

export function useTheme(): Theme {
  return DARK_THEME;
}

export { themeFor } from './tokens';
export type { Theme };
