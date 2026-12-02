/**
 * The surface primitives: a card for a group of rows, the row itself, a
 * section label above a group, and a small status badge. A card separates by a
 * step in surface, not by a border; the hairline is only for the edge of a
 * raised thing (`docs/design.md`, "Borders").
 */
import { type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme/use-theme';

export function Card({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      style={{
        backgroundColor: theme.colors.surface,
        borderRadius: theme.radii.lg,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        padding: theme.spacing.three,
        gap: theme.spacing.two,
      }}>
      {children}
    </View>
  );
}

/** A label on the left, its value on the right; one line, value may shrink. */
export function Row({ label, value }: { label: string; value: string }) {
  const theme = useTheme();
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: theme.colors.textMuted }]}>{label}</Text>
      <Text
        style={[styles.rowValue, { color: theme.colors.text }]}
        numberOfLines={1}
        ellipsizeMode="middle">
        {value}
      </Text>
    </View>
  );
}

export function SectionLabel({ children }: { children: ReactNode }) {
  const theme = useTheme();
  return (
    <Text
      style={[
        styles.section,
        {
          ...theme.typography.sub,
          color: theme.colors.textMuted,
          marginTop: theme.spacing.two,
        },
      ]}>
      {children}
    </Text>
  );
}

export type BadgeTone = 'neutral' | 'ok' | 'warn' | 'bad';

/** A quiet status pill; the tone colours its edge, never its fill. */
export function Badge({ label, tone = 'neutral' }: { label: string; tone?: BadgeTone }) {
  const theme = useTheme();
  const edge =
    tone === 'ok'
      ? theme.colors.success
      : tone === 'warn'
        ? theme.colors.warning
        : tone === 'bad'
          ? theme.colors.danger
          : theme.colors.borderStrong;
  return (
    <View
      style={[
        styles.badge,
        {
          backgroundColor: theme.colors.surface3,
          borderColor: edge,
          borderRadius: theme.radii.full,
          paddingHorizontal: theme.spacing.two,
        },
      ]}>
      <Text style={[styles.badgeLabel, { color: theme.colors.textMuted }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 4,
  },
  rowLabel: { fontSize: 13 },
  rowValue: { fontSize: 13, flexShrink: 1, textAlign: 'right' },
  section: { textTransform: 'uppercase', letterSpacing: 0.4 },
  badge: {
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 2,
    alignSelf: 'flex-start',
  },
  badgeLabel: { fontSize: 11, fontWeight: '500' },
});
