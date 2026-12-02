/**
 * One tool call, collapsed to the one line that says what it was doing: a mark
 * in its state's tone, a verb, and the one thing it did it to. Everything the
 * call printed is one tap away, in the code surface the desktop gives it.
 *
 * The desktop's tool rows are this quiet (`ui/Rows.tsx` `ToolRow`): no card, no
 * lines, one line of text under the prose, and the mark is the only thing that
 * takes a colour.
 */
import { useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import type { ToolRow } from './view-model';
import { Tap } from '@/ui';

export function ToolActivityRow({ tool }: { tool: ToolRow }) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [open, setOpen] = useState(false);

  const running = tool.state === 'running' || tool.state === 'preparing';
  const failed = tool.state === 'failed';
  const markColor = running
    ? theme.colors.textMuted
    : failed
      ? theme.colors.danger
      : tool.state === 'succeeded'
        ? theme.colors.success
        : theme.colors.textFaint;

  return (
    <View>
      <Tap
        onPress={() => setOpen((value) => !value)}
        pressedScale={0.99}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${tool.name}${tool.target ? `: ${tool.target}` : ''}. ${
          open ? 'Hide the output' : 'Show the output'
        }`}
        style={({ pressed }) => [styles.row, pressed && styles.pressed]}>
        <View style={styles.mark}>
          {running ? (
            <ActivityIndicator size={12} color={markColor} style={styles.spinner} />
          ) : (
            <View style={[styles.dot, { backgroundColor: markColor }]} />
          )}
        </View>

        <Text style={styles.verb} numberOfLines={1}>
          {tool.verb}
        </Text>

        {tool.target !== '' ? (
          <Text style={[styles.target, failed && styles.targetFailed]} numberOfLines={1}>
            {tool.target}
          </Text>
        ) : null}

        <Text style={styles.chevron}>{open ? '⌄' : '›'}</Text>
      </Tap>

      {open ? (
        <View style={styles.output}>
          <Text selectable style={styles.outputText}>
            {tool.detail.trim() === '' ? 'This call recorded no output.' : tool.detail}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      minHeight: 26,
      marginHorizontal: -spacing.one,
      paddingHorizontal: spacing.one,
      borderRadius: radii.sm,
    },
    pressed: { backgroundColor: colors.fillSubtle },
    mark: { width: 14, alignItems: 'center', justifyContent: 'center' },
    spinner: { width: 12, height: 12, transform: [{ scale: 0.6 }] },
    dot: { width: 5, height: 5, borderRadius: 2.5 },
    verb: { ...typography.callout, color: colors.text, flexShrink: 1 },
    target: { ...typography.callout, color: colors.textMuted, flexShrink: 2 },
    targetFailed: { color: colors.danger },
    chevron: { ...typography.caption, color: colors.textFaint, marginLeft: 'auto' },
    output: {
      backgroundColor: colors.codeBg,
      borderRadius: radii.md,
      padding: spacing.three,
      // Under the mark, as the desktop indents a call's detail.
      marginLeft: 22,
      marginTop: spacing.one,
      marginBottom: spacing.one,
    },
    outputText: {
      ...typography.sub,
      color: colors.textMuted,
      fontFamily: theme.fonts.mono,
    },
  });
}
