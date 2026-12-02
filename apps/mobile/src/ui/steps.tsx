/**
 * Numbered steps, for the one screen that has to explain itself to someone who
 * has never used the Mac app: what to do there, in order. The number is drawn
 * in a quiet circle; the text carries the weight.
 */
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { Theme } from '@/theme/tokens';
import { useTheme } from '@/theme/use-theme';

export interface Step {
  /** What the circle says; one or two characters. */
  index: number | string;
  title: string;
  body: string;
}

export function Steps({ steps }: { steps: readonly Step[] }) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  return (
    <View style={styles.list}>
      {steps.map((step, position) => (
        <View key={`${step.index}-${step.title}`} style={styles.step}>
          <View style={styles.rail}>
            <View style={styles.circle}>
              <Text style={styles.number}>{step.index}</Text>
            </View>
            {position < steps.length - 1 ? <View style={styles.line} /> : null}
          </View>
          <View style={styles.text}>
            <Text style={styles.title}>{step.title}</Text>
            <Text style={styles.body}>{step.body}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

function createStyles(theme: Theme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    list: { gap: spacing.three },
    step: { flexDirection: 'row', gap: spacing.three },
    rail: { alignItems: 'center', gap: spacing.one },
    circle: {
      width: 24,
      height: 24,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surface3,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
    },
    number: { ...typography.caption, color: colors.text, fontWeight: '600' },
    line: { flex: 1, width: StyleSheet.hairlineWidth, backgroundColor: colors.borderStrong },
    text: { flex: 1, gap: spacing.half, paddingBottom: spacing.one },
    title: { ...typography.callout, color: colors.text, fontWeight: '600' },
    body: { ...typography.sub, color: colors.textMuted },
  });
}
