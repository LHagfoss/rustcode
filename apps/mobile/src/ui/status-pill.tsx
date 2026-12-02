/**
 * One compact status, drawn as a dot and a word: what the connection is doing,
 * or what a thread is doing. It replaces the loud blocks the screens used to
 * carry — the dot is the only thing that takes a tone, so a row of them stays
 * quiet until one of them matters (`docs/design.md`, "Calm").
 */
import { useMemo } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import type { Theme } from '@/theme/tokens';
import { useTheme } from '@/theme/use-theme';

export type StatusTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'bad';

export interface StatusPillProps {
  label: string;
  tone?: StatusTone;
  /** Shows a small spinner instead of the dot while something is in flight. */
  busy?: boolean;
}

export function StatusPill({ label, tone = 'neutral', busy = false }: StatusPillProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <View
      style={styles.pill}
      accessibilityRole="text"
      accessibilityLabel={label}>
      {busy ? (
        <ActivityIndicator size="small" color={toneColor(theme, tone)} style={styles.spinner} />
      ) : (
        <View style={[styles.dot, { backgroundColor: toneColor(theme, tone) }]} />
      )}
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

function toneColor(theme: Theme, tone: StatusTone): string {
  switch (tone) {
    case 'accent':
      return theme.colors.accent;
    case 'ok':
      return theme.colors.success;
    case 'warn':
      return theme.colors.warning;
    case 'bad':
      return theme.colors.danger;
    default:
      return theme.colors.textFaint;
  }
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    pill: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      alignSelf: 'flex-start',
      maxWidth: '100%',
      paddingHorizontal: spacing.three,
      paddingVertical: spacing.one,
      borderRadius: radii.full,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surface,
    },
    dot: { width: 7, height: 7, borderRadius: 3.5 },
    // A small spinner takes the dot's place without changing the pill's height.
    spinner: { width: 12, height: 12, transform: [{ scale: 0.6 }] },
    label: { ...typography.caption, color: colors.textMuted, flexShrink: 1 },
  });
}
