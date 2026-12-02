/**
 * The theme copies the desktop's `--rc-*` variables, so a step of the surface
 * scale that drifts shows the phone in a different product's colours. These
 * spot-check the steps the screens use most.
 */
import { describe, expect, it } from 'vitest';

import { DARK_THEME, LIGHT_THEME, themeFor } from '@/theme/tokens';

describe('theme tokens', () => {
  it('keeps the desktop surface scale, including the dark third step', () => {
    // apps/desktop/src/index.css: the dark theme's surfaces step from
    // #1d1d20 to #2a2a2e, and the light theme's from #eaeaea to #e4e4e6.
    expect(DARK_THEME.colors.surface3).toBe('#2a2a2e');
    expect(DARK_THEME.colors.surface2).toBe('#242428');
    expect(DARK_THEME.colors.surface).toBe('#1d1d20');
    expect(DARK_THEME.colors.sidebar).toBe('#151517');
    expect(LIGHT_THEME.colors.surface3).toBe('#e4e4e6');
    expect(LIGHT_THEME.colors.surface).toBe('#eaeaea');
  });

  it('uses the desktop accent in each mode', () => {
    // The accent marks state; on the dark theme it is the soft #93a3e8.
    expect(DARK_THEME.colors.accent).toBe('#93a3e8');
    expect(DARK_THEME.colors.onAccent).toBe('#0b0b0c');
    expect(LIGHT_THEME.colors.accent).toBe('#2f6fe4');
  });

  it('keeps the derived fills and the fixed knob', () => {
    // fill-strong: `text` at 13%, a step past fill (8%) and fill-subtle (4.5%).
    expect(LIGHT_THEME.colors.fillStrong).toBe('#e1e1e1');
    expect(LIGHT_THEME.colors.fill).toBe('#ececec');
    expect(DARK_THEME.colors.fillStrong).toBe('#282829');
    // The knob is a fixed white in every theme, so a theme cannot tint it.
    expect(LIGHT_THEME.colors.knob).toBe('#ffffff');
    expect(DARK_THEME.colors.knob).toBe('#ffffff');
    expect(DARK_THEME.colors.knobFg).toBe('#171717');
    expect(LIGHT_THEME.colors.scrim).toBe('#ffffff85');
    expect(DARK_THEME.colors.scrim).toBe('#0b0b0c85');
  });

  it('keeps the desktop radius scale, including the composer box', () => {
    expect(LIGHT_THEME.radii).toMatchObject({ xs: 6, sm: 8, md: 10, lg: 12, xl: 16, xxl: 20, xxxl: 26 });
    expect(LIGHT_THEME.radii.composer).toBe(20);
    expect(DARK_THEME.radii.composer).toBe(20);
  });

  it('picks the theme by colour scheme, defaulting to light', () => {
    expect(themeFor('dark')).toBe(DARK_THEME);
    expect(themeFor('light')).toBe(LIGHT_THEME);
    expect(themeFor(null)).toBe(LIGHT_THEME);
  });
});
