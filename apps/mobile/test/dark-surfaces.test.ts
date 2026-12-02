import { describe, expect, it, vi } from 'vitest';
import config from '../app.json';
import { DARK_THEME } from '@/theme/tokens';
import { useTheme } from '@/theme/use-theme';

vi.mock('react-native', () => ({ useColorScheme: () => 'light' }));

describe('dark app surfaces', () => {
  it('keeps the app dark even on a light-system device', () => {
    expect(useTheme()).toBe(DARK_THEME);
    expect(config.expo.userInterfaceStyle).toBe('dark');
  });
  it('matches the native window and splash to the chat pane', () => {
    expect(config.expo).toHaveProperty('backgroundColor', DARK_THEME.colors.bg);
    const splash = config.expo.plugins.find((plugin) => Array.isArray(plugin) && plugin[0] === 'expo-splash-screen');
    expect(splash?.[1]).toHaveProperty('backgroundColor', DARK_THEME.colors.bg);
  });
});
