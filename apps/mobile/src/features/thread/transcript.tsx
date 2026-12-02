/**
 * The transcript: an inverted list so it opens at the newest message and stays
 * there while an answer streams, with the older pages loaded from the cursor
 * the snapshot carried.
 *
 * A row adds no chrome of its own; the desktop's transcript is the content and
 * the spacing between rows is all that separates them.
 */
import { type ReactNode, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  StyleSheet,
  Text,
  View,
  type TextStyle,
} from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { MarkdownView } from './markdown-view';
import { followsNewest } from './scroll';
import { ToolActivityRow } from './tool-row';
import type { TranscriptRow } from './view-model';
import { Tap } from '@/ui';

export interface TranscriptListProps {
  /** Oldest first; the list inverts them itself. */
  rows: TranscriptRow[];
  hasOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder: () => void;
  /** Shown while the thread is not attached yet. */
  empty: ReactNode;
  /** Room under the newest row for the floating composer. */
  bottomInset?: number;
}

export function TranscriptList({
  rows,
  hasOlder,
  loadingOlder,
  onLoadOlder,
  empty,
  bottomInset = 0,
}: TranscriptListProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const list = useRef<FlatList<TranscriptRow>>(null);
  const following = useRef(true);
  const followNewest = useCallback(() => {
    if (following.current) list.current?.scrollToOffset({ offset: 0, animated: false });
  }, []);
  // An inverted list draws index 0 at the bottom, so the newest row comes first.
  const ordered = useMemo(() => rows.slice().reverse(), [rows]);
  // One stable item renderer: a text delta replaces one row, not every cell.
  const renderItem = useCallback(({ item }: { item: TranscriptRow }) => <Row row={item} />, []);

  return (
    <FlatList
      ref={list}
      style={styles.list}
      data={ordered}
      inverted
      // Keep older history steady when rows are inserted or the keyboard moves.
      maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 48 }}
      onScroll={(event) => { following.current = followsNewest(event.nativeEvent.contentOffset.y); }}
      scrollEventThrottle={16}
      onContentSizeChange={followNewest}
      onLayout={followNewest}
      keyExtractor={(row) => row.key}
      renderItem={renderItem}
      // Inverted, so the top padding is the room under the newest row.
      contentContainerStyle={[styles.content, { paddingTop: theme.spacing.three + bottomInset }]}
      scrollIndicatorInsets={{ top: bottomInset }}
      ItemSeparatorComponent={Separator}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      showsVerticalScrollIndicator={false}
      initialNumToRender={20}
      maxToRenderPerBatch={20}
      windowSize={11}
      onEndReached={hasOlder ? onLoadOlder : undefined}
      onEndReachedThreshold={0.4}
      ListEmptyComponent={<View style={styles.empty}>{empty}</View>}
      ListFooterComponent={
        <View style={styles.older}>
          {loadingOlder ? (
            <ActivityIndicator size="small" color={theme.colors.textMuted} />
          ) : hasOlder ? (
            <Text style={styles.olderLabel}>Scroll up for older messages</Text>
          ) : rows.length > 0 ? (
            <Text style={styles.olderLabel}>The start of the thread</Text>
          ) : null}
        </View>
      }
    />
  );
}

function Separator() {
  const theme = useTheme();
  return <View style={{ height: theme.spacing.three }} />;
}

/**
 * One transcript row. Memoized on its row: a streaming answer rebuilds one row
 * object per delta, and every other row keeps its identity, so it stays as it
 * was rather than re-rendering with the delta.
 */
const Row = memo(function Row({ row }: { row: TranscriptRow }) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  switch (row.kind) {
    case 'user':
      return (
        <View style={styles.userRow}>
          <View style={styles.userBlock}>
            <View style={styles.userBubble}>
              <Text selectable style={styles.userText}>
                {row.text}
              </Text>
            </View>
            {row.meta !== '' ? <Text style={styles.userMeta}>{row.meta}</Text> : null}
          </View>
        </View>
      );
    case 'delegate':
      return (
        <View style={styles.notice}>
          <Text style={[styles.noticeText, { fontWeight: '600' }]}>{row.title}</Text>
          <MarkdownView text={row.text.slice(row.text.indexOf('\n') < 0 ? row.text.length : row.text.indexOf('\n')).trim()} muted />
        </View>
      );
    case 'assistant':
      return <MarkdownView text={row.text} />;
    case 'reasoning':
      return <ReasoningRow row={row} styles={styles} theme={theme} />;
    case 'tool':
      return <ToolActivityRow tool={row.tool} />;
    case 'notice':
      return (
        <View style={styles.notice}>
          <Text style={styles.noticeText} selectable>
            {row.text}
          </Text>
        </View>
      );
    case 'status':
    default:
      return <StatusRowLine row={row} styles={styles} theme={theme} />;
  }
});

/**
 * A reply's reasoning, collapsed to one quiet line where it happened in the
 * turn: the desktop's `ThoughtRow`. A block the harness is still writing reads
 * `Thinking…` with a spinner; a finished one says how long it took when the
 * message carries that, and everything it thought is one tap away, muted.
 */
function ReasoningRow({
  row,
  styles,
  theme,
}: {
  row: Extract<TranscriptRow, { kind: 'reasoning' }>;
  styles: ReturnType<typeof createStyles>;
  theme: Theme;
}) {
  const [open, setOpen] = useState(false);
  const label = row.streaming
    ? 'Thinking…'
    : row.durationMs !== undefined && row.durationMs >= 1000
      ? `Thought for ${reasoningDuration(row.durationMs)}`
      : 'Thinking';

  return (
    <View>
      <Tap
        onPress={() => setOpen((value) => !value)}
        pressedScale={0.99}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${label}. ${open ? 'Hide the reasoning' : 'Show the reasoning'}`}
        // One quiet line is short by design, so the target reaches past it.
        hitSlop={{
          top: theme.spacing.three,
          bottom: theme.spacing.three,
          left: theme.spacing.one,
          right: theme.spacing.one,
        }}
        style={({ pressed }) => [styles.reasoningRow, pressed && styles.pressed]}>
        <View style={styles.reasoningMark}>
          {row.streaming ? (
            <ActivityIndicator size={12} color={theme.colors.textFaint} />
          ) : (
            <View style={[styles.reasoningDot, { backgroundColor: theme.colors.textFaint }]} />
          )}
        </View>

        <Text style={styles.reasoningLabel} numberOfLines={1}>
          {label}
        </Text>

        <Text style={styles.reasoningChevron}>{open ? '⌄' : '›'}</Text>
      </Tap>

      {open ? (
        <View style={styles.reasoningBody}>
          <MarkdownView text={row.text} muted />
        </View>
      ) : null}
    </View>
  );
}

/** A reasoning block's length, `4s` or `1m 20s`, rounded to whole seconds. */
function reasoningDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

function StatusRowLine({
  row,
  styles,
  theme,
}: {
  row: Extract<TranscriptRow, { kind: 'status' }>;
  styles: ReturnType<typeof createStyles>;
  theme: Theme;
}) {
  const now = useTicker(row.status === 'working');
  const working = row.status === 'working';
  const tone: TextStyle =
    row.status === 'failed'
      ? { color: theme.colors.danger }
      : row.status === 'working'
        ? { color: theme.colors.textMuted }
        : { color: theme.colors.warning };
  const elapsed = working ? elapsedLabel(row.startedAt, now) : undefined;
  const label = working ? (elapsed ? `Working for ${elapsed}` : 'Working…') : row.text;

  return (
    <View style={styles.status}>
      {working ? (
        <ActivityIndicator size={12} color={theme.colors.textMuted} />
      ) : (
        <View
          style={[
            styles.statusDot,
            {
              backgroundColor:
                row.status === 'failed' ? theme.colors.danger : theme.colors.warning,
            },
          ]}
        />
      )}
      <Text style={[styles.statusText, tone]} numberOfLines={2}>
        {label}
      </Text>
    </View>
  );
}

/** A one-second clock, only while it is drawn. */
function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function elapsedLabel(startedAt: string | undefined, now: number): string | undefined {
  if (!startedAt) return undefined;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started) || now <= started) return undefined;
  const seconds = Math.max(1, Math.round((now - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`;
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    list: { flex: 1 },
    content: {
      paddingHorizontal: spacing.four,
      paddingTop: spacing.three,
      paddingBottom: spacing.three,
    },
    empty: { paddingVertical: spacing.six, alignItems: 'center' },
    older: { paddingVertical: spacing.two, alignItems: 'center' },
    olderLabel: { ...typography.caption, color: colors.textFaint },
    userRow: { flexDirection: 'row', justifyContent: 'flex-end' },
    userBlock: { maxWidth: '85%', alignItems: 'flex-end', gap: spacing.half },
    userBubble: {
      // The desktop's message fill: `text` at 8.5% over the pane, a step off
      // the background rather than the card surface.
      backgroundColor: colors.message,
      borderRadius: radii.xl,
      paddingHorizontal: spacing.three,
      paddingVertical: spacing.two + spacing.half,
    },
    userMeta: {
      ...typography.caption,
      color: colors.textFaint,
      fontVariant: ['tabular-nums'],
      paddingRight: spacing.one,
    },
    userText: { ...typography.body, color: colors.text },
    notice: {
      borderLeftWidth: 2,
      borderLeftColor: colors.borderStrong,
      paddingLeft: spacing.two,
    },
    noticeText: { ...typography.sub, color: colors.textMuted },
    status: { flexDirection: 'row', alignItems: 'center', gap: spacing.two, minHeight: 24 },
    statusDot: { width: 6, height: 6, borderRadius: 3 },
    statusText: { ...typography.callout, flexShrink: 1 },
    reasoningRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      minHeight: 24,
      marginHorizontal: -spacing.one,
      paddingHorizontal: spacing.one,
      borderRadius: radii.sm,
    },
    pressed: { backgroundColor: colors.fillSubtle },
    reasoningMark: { width: 14, alignItems: 'center', justifyContent: 'center' },
    reasoningDot: { width: 5, height: 5, borderRadius: 2.5 },
    reasoningLabel: { ...typography.callout, color: colors.textFaint, flexShrink: 1 },
    reasoningChevron: { ...typography.caption, color: colors.textFaint, marginLeft: 'auto' },
    reasoningBody: { paddingLeft: 22, paddingTop: spacing.one, paddingBottom: spacing.one },
  });
}
