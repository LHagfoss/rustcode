/**
 * One thread on the home list: the phone's version of a desktop sidebar row.
 *
 * It reads top-down under its project's heading: the title and, at the right
 * edge, the one word worth more than an age (`Needs you`, `Working` with its
 * spinner and clock, `Failed`, …) or the age itself; then one quiet line, drawn
 * only when the row has something to say there — the branch it works in, the
 * project it comes from when it is pinned out of that project's list, the
 * thread that started it when a search drew a delegate on its own, or the count
 * of delegates folded under it. The words, their colours and the fold are the
 * desktop sidebar's (`../thread-list/rows`).
 *
 * A row is a card a step off the pane, not an outlined box: the desktop tells a
 * surface apart by its step in fill, never by a line round it
 * (`docs/design.md`, "Borders"). A delegate drawn under the parent whose count
 * was tapped is indented and carries the desktop's tree line instead.
 */
import { SymbolView, type SFSymbol } from 'expo-symbols';
import { memo, useMemo } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Tap } from '@/ui';
import type { RowChip } from './rows';
import { delegateSummary, rowHasMeta, type ListRowItem, type ThreadRow } from './thread-list';

/** How far one step of the delegate tree indents its row. */
const INDENT = 14;

export interface ThreadRowItemProps {
  item: ListRowItem;
  /** The id being opened on the Mac right now. */
  opening?: boolean;
  /** Its delegate count is tapped open, so its delegates are drawn under it. */
  expanded?: boolean;
  /**
   * The row's own handlers, handed the item as they are the same functions for
   * every row: that keeps `memo` from re-rendering a row whose thread did not
   * change when another row's state did.
   */
  onPress: (item: ListRowItem) => void;
  /** Opens the row's other actions (pin, settle); omitted when the host has none. */
  onLongPress?: (item: ListRowItem) => void;
  /** Shows or hides the delegates folded under it; omitted when it has none. */
  onToggleDelegates?: (row: ThreadRow) => void;
}

export const ThreadRowItem = memo(function ThreadRowItem({
  item,
  opening = false,
  expanded = false,
  onPress,
  onLongPress,
  onToggleDelegates,
}: ThreadRowItemProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const row = item.row;
  const delegates = delegateSummary(row.delegates);
  const meta = rowHasMeta(row, item.showProject);
  const label = row.parentTitle === undefined ? row.title : `${row.title}, in ${row.parentTitle}`;

  return (
    <Tap
      onPress={() => onPress(item)}
      onLongPress={onLongPress === undefined ? undefined : () => onLongPress(item)}
      delayLongPress={350}
      pressedScale={0.985}
      accessibilityRole="button"
      accessibilityLabel={`Open ${label}, ${row.chip?.label ?? row.age}`}
      accessibilityHint={onLongPress === undefined ? undefined : 'Long press for pin and settle'}
      style={({ pressed }) => [
        styles.row,
        // A delegate sits under its parent with the desktop's tree line in front of it.
        item.depth > 0 ? { ...styles.delegate, marginLeft: INDENT * item.depth } : null,
        pressed ? { backgroundColor: theme.colors.fill } : null,
      ]}>
      <StatusMark chip={row.chip} opening={opening} />
      <View style={styles.body}>
      <View style={styles.head}>
        <Text style={styles.title} numberOfLines={1}>
          {row.title}
        </Text>
        <View style={styles.trailing}>
          {row.chip !== undefined && !opening ? <ChipWord chip={row.chip} /> : null}
          <Text style={styles.age}>{row.age}</Text>
        </View>
      </View>

      {meta ? (
        <View style={styles.meta}>
          <Text style={styles.metaText} numberOfLines={1}>
            {metaLine(row, item.showProject)}
          </Text>
          {row.delegates.length > 0 && onToggleDelegates !== undefined ? (
            <Pressable
              onPress={() => onToggleDelegates(row)}
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              accessibilityLabel={`${delegatesLabel(delegates)}, ${expanded ? 'hide' : 'show'} the delegates`}
              hitSlop={8}
              style={({ pressed }) => [styles.delegates, pressed && styles.pressed]}>
              {delegates.running > 0 ? (
                <ActivityIndicator size={9} color={chipColor(theme, 'working')} style={styles.spinner} />
              ) : (
                <Text style={[styles.metaText, { color: chipColor(theme, delegateTone(delegates)) }]}>
                  ↳
                </Text>
              )}
              <Text style={[styles.metaText, { color: chipColor(theme, delegateTone(delegates)) }]}>
                {delegatesLabel(delegates)}
              </Text>
              <Text style={styles.metaText}>{expanded ? '⌄' : '›'}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {row.ownerAway ? (
        <Text style={styles.away} numberOfLines={1}>
          The Mac’s terminal stopped answering
        </Text>
      ) : null}
      </View>
    </Tap>
  );
}, sameRow);

/**
 * Whether one row's props are the same as the last render's. A row redraws when
 * its own row does, or when it moves (its depth, or whether it names the
 * project it comes from) — not because the list rebuilt the item object around
 * the same row, which is what keeps a tap on the Settled row from redrawing
 * every thread on the screen. The handlers are stable, so a different one means
 * this row's own state changed.
 */
function sameRow(props: ThreadRowItemProps, next: ThreadRowItemProps): boolean {
  return (
    props.item.row === next.item.row &&
    props.item.depth === next.item.depth &&
    props.item.showProject === next.item.showProject &&
    props.opening === next.opening &&
    props.expanded === next.expanded &&
    props.onPress === next.onPress &&
    props.onLongPress === next.onLongPress &&
    props.onToggleDelegates === next.onToggleDelegates
  );
}

/** The quiet line's own words: one thing about the row, never a repeat of its project's heading. */
function metaLine(row: ThreadRow, showProject: boolean): string {
  if (row.branch !== undefined && row.branch !== '') return row.branch;
  if (row.parentTitle !== undefined) return `in ${row.parentTitle}`;
  if (showProject) return row.project === '' ? 'No project' : row.project;
  return '';
}

/** A row's delegate count: `1 delegate`, `2 delegates`, then what they are doing. */
function delegatesLabel(delegates: { total: number; running: number; needs: number }): string {
  const count = `${delegates.total} ${delegates.total === 1 ? 'delegate' : 'delegates'}`;
  if (delegates.needs > 0) return `${count} · ${delegates.needs} needs you`;
  if (delegates.running > 0) return `${count} · ${delegates.running} working`;
  return count;
}

/** The tone a delegate count takes: what asks you first, then what works. */
function delegateTone(delegates: { running: number; needs: number }): RowChip['kind'] {
  if (delegates.needs > 0) return 'needs';
  if (delegates.running > 0) return 'working';
  return 'waiting';
}

/** The SF Symbol each state wears: the desktop's lucide icon for it (`RowStatusLabel`). */
function chipSymbol(chip: RowChip): SFSymbol {
  switch (chip.kind) {
    case 'needs':
      return chip.approval ? 'checkmark.shield' : 'questionmark.bubble';
    case 'waiting':
      return 'clock';
    case 'failed':
      return 'exclamationmark.circle';
    case 'completed':
      return 'checkmark.circle';
    case 'review':
      return 'eye';
    default:
      return 'circle.dashed';
  }
}

/**
 * The leading mark: the state's icon in its tone, a spinner while it works or
 * opens, and a quiet dot when the row has nothing to say. The slot is always
 * kept, so every title starts on the same line (the desktop's `CompactDot`).
 */
function StatusMark({ chip, opening }: { chip?: RowChip; opening: boolean }) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  if (opening) {
    return (
      <View style={styles.mark}>
        <ActivityIndicator size="small" color={theme.colors.textMuted} style={styles.markSpinner} />
      </View>
    );
  }
  if (chip === undefined) {
    return (
      <View style={styles.mark}>
        <View style={styles.idleDot} />
      </View>
    );
  }
  const tone = chipColor(theme, chip.kind);
  if (chip.kind === 'working') {
    return (
      <View style={styles.mark}>
        <ActivityIndicator size="small" color={tone} style={styles.markSpinner} />
      </View>
    );
  }
  return (
    <View style={styles.mark}>
      <SymbolView name={chipSymbol(chip)} size={15} tintColor={tone} weight="medium" style={styles.symbol} />
    </View>
  );
}

/** The state's word beside the age, in its tone: `Approval`, `Input`, `Working`, … */
function ChipWord({ chip }: { chip: RowChip }) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const word = chip.kind === 'needs' ? (chip.approval ? 'Approval' : 'Input') : chip.label;
  return (
    <Text
      style={[styles.chipLabel, { color: chipColor(theme, chip.kind) }]}
      numberOfLines={1}
      accessibilityLabel={chip.title ?? chip.label}>
      {word}
    </Text>
  );
}

/** The tone the desktop gives each chip (`STATUS_TINT` in `ui/Sidebar.tsx`). */
function chipColor(theme: Theme, kind: RowChip['kind']): string {
  switch (kind) {
    case 'needs':
      return theme.colors.warning;
    case 'working':
    case 'review':
      return theme.colors.accent;
    case 'failed':
      return theme.colors.danger;
    case 'completed':
      return theme.colors.success;
    default:
      return theme.colors.textMuted;
  }
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    // A row is flat on the pane, as the desktop sidebar's: only a press fills it.
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.three,
      borderRadius: radii.lg,
      borderCurve: 'continuous',
      paddingHorizontal: spacing.two,
      paddingVertical: spacing.two + spacing.half,
      minHeight: 48,
    },
    body: { flex: 1, gap: spacing.half },
    delegate: {
      borderLeftWidth: 1,
      borderLeftColor: colors.borderStrong,
      borderTopLeftRadius: 0,
      borderBottomLeftRadius: 0,
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      minHeight: 21,
    },
    title: { fontSize: 15, lineHeight: 21, color: colors.text, fontWeight: '500', flex: 1 },
    trailing: { flexDirection: 'row', alignItems: 'center', gap: spacing.two, flexShrink: 0 },
    age: { ...typography.sub, color: colors.textFaint, fontVariant: ['tabular-nums'] },
    meta: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    metaText: { ...typography.sub, color: colors.textFaint, flexShrink: 1 },
    delegates: { flexDirection: 'row', alignItems: 'center', gap: spacing.one },
    away: { ...typography.sub, color: colors.danger },
    pressed: { opacity: 0.6 },
    spinner: { width: 10, height: 10, transform: [{ scale: 0.55 }] },
    mark: { width: 18, height: 21, alignItems: 'center', justifyContent: 'center' },
    markSpinner: { transform: [{ scale: 0.7 }] },
    symbol: { width: 16, height: 16 },
    idleDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.fillStrong },
    chipLabel: { ...typography.sub, fontWeight: '600' },
  });
}
