/**
 * A thread's actions, as a native sheet sized to what it holds: a long press on
 * a home row opens it. Open, pin or unpin, settle or reopen, and start a new
 * thread in the same project.
 *
 * The host keeps a thread's pin and settled state, so the request goes to the
 * Mac even for a thread it only saved. The phone applies the mark at once and
 * takes it back if the Mac refuses (`ConnectionManager.setThreadPinned`), which
 * is why each action says what the row will become.
 */
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SymbolView, type SFSymbol } from 'expo-symbols';
import { useMemo, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { connection, useConnection } from '@/connection/app-connection';
import { mergeThreads, threadRow } from '@/features/thread-list/thread-list';
import { useNow } from '@/features/thread-list/use-now';
import { useOpenThread } from '@/features/thread-list/use-open-thread';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { NATIVE_GLASS, ProjectMark, SheetIconButton, Tap, haptic } from '@/ui';

export default function ThreadActionsSheet() {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(theme, insets.bottom), [theme, insets.bottom]);
  const router = useRouter();
  const open = useOpenThread();
  const { id } = useLocalSearchParams<{ id: string }>();

  const shared = useConnection((state) => state.threads.threads);
  const saved = useConnection((state) => state.savedThreads.threads);
  const marks = useConnection((state) => state.threadMarks);
  const capabilities = useConnection((state) => state.capabilities);
  const now = useNow();
  const row = useMemo(() => {
    const thread = mergeThreads(shared, saved).find((each) => each.threadId === id);
    return thread === undefined ? undefined : threadRow(thread, now, marks);
  }, [shared, saved, marks, id, now]);

  const [busy, setBusy] = useState<'pin' | 'settle' | undefined>();
  const [error, setError] = useState<string | undefined>();

  const canPin = capabilities.includes('thread_pin') && capabilities.includes('thread_unpin');
  const canSettle =
    capabilities.includes('thread_settle') && capabilities.includes('thread_unsettle');
  // `create_thread` is core in v1, with no capability flag: a ready connection takes it.
  const canCreate = useConnection((state) => state.phase) === 'ready';

  if (row === undefined) {
    return (
      <View style={styles.root}>
        <Text style={styles.muted}>This thread is no longer on the Mac.</Text>
      </View>
    );
  }

  const run = async (kind: 'pin' | 'settle') => {
    setBusy(kind);
    setError(undefined);
    try {
      if (kind === 'pin') await connection.setThreadPinned(row.thread.threadId, !row.pinned);
      else await connection.setThreadSettled(row.thread.threadId, !row.settled);
      haptic('success');
      router.back();
    } catch (failure) {
      haptic('error');
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <ProjectMark name={row.project === '' ? '?' : row.project} size={34} />
        <View style={styles.headerText}>
          <Text style={styles.title} numberOfLines={2}>
            {row.title}
          </Text>
          <Text style={styles.project} numberOfLines={1}>
            {row.project === '' ? 'No project' : row.project}
            {row.chip ? ` · ${row.chip.label}` : ''}
          </Text>
        </View>
        <SheetIconButton icon="xmark" label="Close" onPress={() => router.back()} />
      </View>

      <View style={styles.group}>
        <Action
          icon="arrow.up.forward.square"
          label="Open thread"
          onPress={() => {
            const threadId = row.thread.threadId;
            router.back();
            void open(threadId);
          }}
          disabled={busy !== undefined}
          styles={styles}
        />
        {canPin ? (
          <Action
            icon={row.pinned ? 'pin.slash' : 'pin'}
            label={row.pinned ? 'Unpin' : 'Pin to top'}
            busy={busy === 'pin'}
            disabled={busy !== undefined}
            onPress={() => void run('pin')}
            styles={styles}
          />
        ) : null}
        {canSettle ? (
          <Action
            icon={row.settled ? 'arrow.uturn.backward.circle' : 'checkmark.circle'}
            label={row.settled ? 'Move back to Recent' : 'Settle as done'}
            busy={busy === 'settle'}
            disabled={busy !== undefined}
            onPress={() => void run('settle')}
            styles={styles}
          />
        ) : null}
        {canCreate && row.projectPath !== '' ? (
          <Action
            icon="square.and.pencil"
            label={`New thread in ${row.project}`}
            disabled={busy !== undefined}
            onPress={() => {
              router.back();
              router.push({ pathname: '/new-thread', params: { path: row.projectPath } });
            }}
            styles={styles}
            last
          />
        ) : null}
      </View>

      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

function Action({
  icon,
  label,
  onPress,
  busy = false,
  disabled = false,
  last = false,
  styles,
}: {
  icon: SFSymbol;
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  last?: boolean;
  styles: ReturnType<typeof createStyles>;
}) {
  const theme = useTheme();
  return (
    <Tap
      onPress={onPress}
      disabled={disabled}
      pressedScale={0.98}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.action,
        !last && styles.divided,
        pressed && { backgroundColor: theme.colors.fill },
        disabled && !busy && styles.disabled,
      ]}>
      <View style={styles.actionIcon}>
        {busy ? (
          <ActivityIndicator size="small" color={theme.colors.textMuted} />
        ) : (
          <SymbolView name={icon} size={18} tintColor={theme.colors.text} style={styles.symbol} />
        )}
      </View>
      <Text style={styles.actionLabel} numberOfLines={1}>
        {label}
      </Text>
    </Tap>
  );
}

function createStyles(theme: Theme, bottomInset: number) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    root: {
      backgroundColor: NATIVE_GLASS ? 'transparent' : colors.surface,
      paddingHorizontal: spacing.four,
      paddingTop: spacing.five,
      paddingBottom: Math.max(bottomInset, spacing.four) + spacing.two,
      gap: spacing.four,
    },
    header: { flexDirection: 'row', alignItems: 'center', gap: spacing.three },
    headerText: { flex: 1, gap: spacing.half },
    title: { fontSize: 17, lineHeight: 22, fontWeight: '600', color: colors.text },
    project: { ...typography.callout, color: colors.textMuted },
    group: {
      borderRadius: radii.xxl,
      borderCurve: 'continuous',
      backgroundColor: colors.fill,
      overflow: 'hidden',
    },
    action: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.three,
      minHeight: 52,
      paddingHorizontal: spacing.four,
    },
    divided: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.borderStrong },
    disabled: { opacity: 0.45 },
    actionIcon: { width: 22, alignItems: 'center' },
    symbol: { width: 20, height: 20 },
    actionLabel: { fontSize: 16, lineHeight: 21, color: colors.text, flex: 1 },
    error: { ...typography.callout, color: colors.danger },
    muted: { ...typography.callout, color: colors.textMuted },
  });
}
