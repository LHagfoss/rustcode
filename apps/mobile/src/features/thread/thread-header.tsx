/**
 * The thread's title in the native navigation bar: which thread, which project,
 * and nothing else unless it has to be said. Back and the changes button are
 * the bar's own glass items, drawn by the system.
 *
 * A running turn says so in the transcript, and a finished one in its own line,
 * so the title keeps no permanent status pill: only what needs the reader — an
 * approval, a failure, a closed thread — is drawn as one word here.
 */
import { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { StatusPill } from '@/ui';
import type { HeaderStatus } from './view-model';

export interface ThreadTitleProps {
  title: string;
  project: string;
  status: HeaderStatus;
}

export function ThreadTitle({ title, project, status }: ThreadTitleProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  // What asks the reader for something is worth a word; what works, waits or
  // finished is already in the transcript below.
  const worthSaying = status.tone === 'warn' || status.tone === 'bad';

  return (
    <View style={styles.text} accessibilityRole="header">
      <Text style={styles.title} numberOfLines={1}>
        {title || 'Untitled thread'}
      </Text>
      {project || worthSaying ? (
        <View style={styles.meta}>
          {project ? (
            <Text style={styles.project} numberOfLines={1}>
              {project}
            </Text>
          ) : null}
          {worthSaying ? <StatusPill label={status.label} tone={status.tone} /> : null}
        </View>
      ) : null}
    </View>
  );
}

function createStyles(theme: Theme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    text: { alignItems: 'center', maxWidth: 240 },
    title: { ...typography.body, color: colors.text, fontWeight: '600' },
    meta: { flexDirection: 'row', alignItems: 'center', gap: spacing.one },
    project: { ...typography.caption, color: colors.textMuted, flexShrink: 1 },
  });
}
