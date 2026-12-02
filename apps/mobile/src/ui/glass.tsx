/**
 * A Liquid Glass surface: the native iOS 26 material where the system has it,
 * and the desktop's raised surface with a hairline everywhere else (older iOS,
 * Android, the web). Floating chrome — the composer, the connection pill, the
 * compose button — sits on this so it reads as one layer over the content.
 */
import { GlassView, isGlassEffectAPIAvailable } from 'expo-glass-effect';
import type { ReactNode } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';

import { useTheme } from '@/theme/use-theme';

/** Whether this device draws the native material; decided once per launch. */
export const NATIVE_GLASS = Platform.OS === 'ios' && isGlassEffectAPIAvailable();

export interface GlassSurfaceProps {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** `clear` lets more of the content through; `regular` is the system default. */
  variant?: 'regular' | 'clear';
  /** Reacts to touch the way a native glass control does. */
  interactive?: boolean;
  /** Draws a soft shadow under the surface, as floating chrome does. */
  floating?: boolean;
}

export function GlassSurface({
  children,
  style,
  variant = 'regular',
  interactive = false,
  floating = false,
}: GlassSurfaceProps) {
  const theme = useTheme();
  const shadow: ViewStyle = floating
    ? {
        shadowColor: '#000000',
        shadowOpacity: theme.mode === 'dark' ? 0.3 : 0.1,
        shadowRadius: 24,
        shadowOffset: { width: 0, height: 10 },
        elevation: 10,
      }
    : {};

  if (NATIVE_GLASS) {
    return (
      <GlassView
        glassEffectStyle={variant}
        isInteractive={interactive}
        colorScheme={theme.mode}
        style={[shadow, style]}>
        {children}
      </GlassView>
    );
  }

  return (
    <View
      style={[
        {
          backgroundColor: theme.colors.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: theme.colors.border,
        },
        shadow,
        style,
      ]}>
      {children}
    </View>
  );
}
