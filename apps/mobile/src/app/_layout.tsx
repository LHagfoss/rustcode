import '@/remote/expo-random';
import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import * as SystemUI from 'expo-system-ui';
import { StatusBar } from 'expo-status-bar';
import { Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { useBootstrapConnection } from '@/connection/app-connection';
import { DARK_THEME } from '@/theme/tokens';
import { useTheme } from '@/theme/use-theme';
import { NATIVE_GLASS } from '@/ui';

// Set the native root before navigation mounts; config covers the launch window.
void SystemUI.setBackgroundColorAsync(DARK_THEME.colors.bg).catch(() => undefined);

/**
 * A native iOS sheet (`formSheet`) with the detents it may rest at. On iOS 26
 * the system draws it as Liquid Glass when the screen leaves its own fill
 * clear; elsewhere it takes the raised surface.
 */
function sheet(detents: number[] | 'fitToContents', initial = 0) {
  return {
    presentation: 'formSheet' as const,
    headerShown: false,
    sheetAllowedDetents: detents,
    sheetInitialDetentIndex: initial,
    sheetGrabberVisible: true,
    sheetExpandsWhenScrolledToEdge: true,
    contentStyle: {
      backgroundColor: NATIVE_GLASS ? 'transparent' : DARK_THEME.colors.surface,
    },
  };
}

const navigationTheme = {
  ...DarkTheme,
  colors: {
    ...DarkTheme.colors,
    background: DARK_THEME.colors.bg,
    card: DARK_THEME.colors.surface,
    text: DARK_THEME.colors.text,
    border: DARK_THEME.colors.border,
    primary: DARK_THEME.colors.accent,
    notification: DARK_THEME.colors.accent,
  },
};

export default function RootLayout() {
  const theme = useTheme();
  // Loads the saved hosts and connects to the last one used, whichever screen
  // opened first.
  useBootstrapConnection();
  return (
    <SafeAreaProvider style={{ flex: 1, backgroundColor: theme.colors.bg }}>
      <ThemeProvider value={navigationTheme}>
        <StatusBar style="light" />
        <Stack
          screenOptions={{
            // Native navigation bars: on iOS 26 they are Liquid Glass, and the
            // content scrolls under them with the system's edge fade.
            headerShown: true,
            headerTransparent: Platform.OS === 'ios',
            headerShadowVisible: false,
            headerLargeTitleShadowVisible: false,
            headerBackButtonDisplayMode: 'minimal',
            headerTintColor: theme.colors.text,
            headerTitleStyle: { color: theme.colors.text },
            headerLargeTitleStyle: { color: theme.colors.text },
            headerStyle: Platform.OS === 'ios' ? undefined : { backgroundColor: theme.colors.bg },
            contentStyle: { backgroundColor: theme.colors.bg },
          }}>
          <Stack.Screen name="new-thread" options={sheet([0.75, 1])} />
          <Stack.Screen name="settings" options={sheet([0.7, 1])} />
          <Stack.Screen name="hosts" options={sheet([0.6, 1])} />
          <Stack.Screen name="stats" options={sheet([0.7, 1])} />
          <Stack.Screen name="thread-actions" options={sheet('fitToContents')} />
          <Stack.Screen name="changes/[id]" options={sheet([0.6, 1])} />
        </Stack>
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
