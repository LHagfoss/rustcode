/**
 * The one button. A capsule, as iOS 26 draws its controls: the primary action
 * inverted (white on dark, black on light, as the desktop's active controls),
 * a quiet secondary on the neutral fill, a destructive one tinted with the
 * danger colour, and a ghost that is only its label. No shadows, no gradients.
 *
 * It is built on `Tap`, so it springs down while pressed and plays a haptic
 * when the press lands: a firmer one for the primary action, a warning for a
 * destructive one.
 */
import { SymbolView, type SFSymbol } from 'expo-symbols';
import { type ReactNode, useMemo } from 'react';
import { ActivityIndicator, type StyleProp, StyleSheet, Text, type ViewStyle } from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import type { HapticKind } from './haptics';
import { Tap } from './tap';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';
export type ButtonSize = 'large' | 'regular' | 'small';

export interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  /** Shows a spinner in place of the label and ignores presses. */
  loading?: boolean;
  /** Stretch to the parent's width; the form default. */
  fullWidth?: boolean;
  /** An SF Symbol before the label, tinted like it. */
  symbol?: SFSymbol;
  icon?: ReactNode;
  /** Overrides the variant's own haptic. */
  haptic?: HapticKind | false;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

export function Button({
  label,
  onPress,
  variant = 'primary',
  size = 'regular',
  disabled = false,
  loading = false,
  fullWidth = true,
  symbol,
  icon,
  haptic,
  accessibilityLabel,
  style,
}: ButtonProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const palette = paletteFor(theme, variant);
  const inactive = disabled || loading;
  const feel: HapticKind | false =
    haptic ?? (variant === 'primary' ? 'impact' : variant === 'danger' ? 'warning' : 'selection');
  const symbolSize = size === 'small' ? 13 : 15;

  return (
    <Tap
      onPress={onPress}
      disabled={inactive}
      haptic={feel}
      pressedScale={size === 'small' ? 0.94 : 0.97}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy: loading }}
      style={({ pressed }) => [
        styles.base,
        size === 'large' && styles.large,
        size === 'small' && styles.small,
        { backgroundColor: pressed && !inactive ? palette.pressed : palette.background },
        fullWidth && styles.fullWidth,
        inactive && styles.inactive,
        style,
      ]}>
      {loading ? (
        <ActivityIndicator size="small" color={palette.label} />
      ) : (
        <>
          {symbol ? (
            <SymbolView
              name={symbol}
              size={symbolSize}
              tintColor={palette.label}
              weight="semibold"
              style={{ width: symbolSize + 2, height: symbolSize + 2 }}
            />
          ) : null}
          {icon}
          <Text
            numberOfLines={1}
            style={[
              styles.label,
              size === 'large' && styles.largeLabel,
              size === 'small' && styles.smallLabel,
              { color: palette.label },
            ]}>
            {label}
          </Text>
        </>
      )}
    </Tap>
  );
}

function paletteFor(theme: Theme, variant: ButtonVariant) {
  const { colors } = theme;
  switch (variant) {
    case 'secondary':
      return { background: colors.fill, pressed: colors.fillStrong, label: colors.text };
    case 'danger':
      return { background: `${colors.danger}1f`, pressed: `${colors.danger}33`, label: colors.danger };
    case 'ghost':
      return { background: 'transparent', pressed: colors.fill, label: colors.textMuted };
    case 'primary':
    default:
      return { background: colors.text, pressed: colors.textMuted, label: colors.bg };
  }
}

function createStyles(theme: Theme) {
  const { radii, spacing, typography } = theme;
  return StyleSheet.create({
    base: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.two,
      minHeight: 46,
      paddingHorizontal: spacing.five,
      paddingVertical: spacing.two,
      borderRadius: radii.full,
      borderCurve: 'continuous',
    },
    large: { minHeight: 54 },
    small: {
      minHeight: 34,
      paddingHorizontal: spacing.three + spacing.one,
      paddingVertical: spacing.one,
    },
    fullWidth: { alignSelf: 'stretch' },
    inactive: { opacity: 0.4 },
    label: { ...typography.title3, fontWeight: '600' },
    largeLabel: { fontSize: 17, lineHeight: 22 },
    smallLabel: { ...typography.callout, fontWeight: '600' },
  });
}
