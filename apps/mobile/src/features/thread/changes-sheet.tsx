/**
 * The thread's uncommitted changes: what the Mac's workspace holds that Git has
 * not committed, with each file's diff.
 *
 * The answer is a snapshot (`get_changes`), not a subscription, so the sheet
 * asks again every time it opens. A host that does not advertise
 * `session_changes` never sees the button that opens it.
 *
 * Styles are built once per theme (a diff can be hundreds of rows, and each
 * row must not build its own sheet), and a file's diff is drawn up to
 * `DIFF_LINE_LIMIT` lines: the host bounds the diff, but a phone still should
 * not put a whole file into a view.
 */
import { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  diffLines,
  fileLabel,
  visibleDiffLines,
  type ChangeFileRow,
  type ChangesView,
  type DiffLine,
} from './changes';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { NATIVE_GLASS, SheetHeader, Tap } from '@/ui';

/** How many lines of one file's diff the sheet draws before it says how many are left. */
export const DIFF_LINE_LIMIT = 400;

export interface ChangesPanelProps {
  /** The last answer, while the newest one is on its way. */
  view?: ChangesView;
  loading: boolean;
  error?: string;
  onRefresh: () => void;
}

/**
 * The body of the Changes sheet (`/changes/[id]`, a native sheet): its header
 * with refresh and close, then the files.
 */
export function ChangesPanel({ view, loading, error, onRefresh }: ChangesPanelProps) {
  const theme = useTheme();
  const styles = stylesFor(theme);
  const insets = useSafeAreaInsets();

  return (
    <View style={styles.sheet}>
      <SheetHeader
        title="Changes"
        actions={[
          { icon: 'arrow.clockwise', label: 'Refresh the changes', disabled: loading, onPress: onRefresh },
        ]}
      />
      {view ? (
        <Text style={styles.detail} numberOfLines={1}>
          {view.detail ?? view.title}
        </Text>
      ) : null}

      {error ? <Text style={styles.error}>{error}</Text> : null}

      {!error && !view && loading ? (
        <View style={styles.loading}>
          <ActivityIndicator color={theme.colors.textMuted} />
          <Text style={styles.muted}>Reading the workspace on the Mac.</Text>
        </View>
      ) : null}

      {view ? (
        <ScrollView
          style={styles.body}
          contentContainerStyle={[styles.bodyContent, { paddingBottom: insets.bottom + theme.spacing.four }]}
          keyboardShouldPersistTaps="handled">
          {!view.available ? (
            <Text style={styles.muted}>
              {view.reason ??
                'The Mac could not read this thread’s workspace. It may have moved or been deleted.'}
            </Text>
          ) : view.empty ? (
            <Text style={styles.muted}>Nothing uncommitted. The workspace is clean.</Text>
          ) : (
            <>
              <Text style={styles.summary}>{view.title}</Text>
              {view.files.map((file) => (
                <FileRow key={file.path} file={file} />
              ))}
              {view.omitted > 0 ? (
                <Text style={styles.muted}>
                  {view.omitted === 1
                    ? 'One more changed file is not listed.'
                    : `${view.omitted} more changed files are not listed.`}
                </Text>
              ) : null}
            </>
          )}
        </ScrollView>
      ) : null}
    </View>
  );
}

/** One changed file, opening to its diff. */
function FileRow({ file }: { file: ChangeFileRow }) {
  const theme = useTheme();
  const styles = stylesFor(theme);
  const [open, setOpen] = useState(false);
  const label = fileLabel(file);

  return (
    <View style={styles.file}>
      <Tap
        onPress={() => setOpen((value) => !value)}
        pressedScale={0.99}
        disabled={file.diff === ''}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${label}, ${file.binary ? 'binary' : file.counts || 'changed'}`}
        style={({ pressed }) => [styles.fileRow, pressed && styles.pressed]}>
        <Text style={[styles.mark, { color: markTone(theme, file) }]}>{file.mark}</Text>
        <Text style={styles.path} numberOfLines={1} ellipsizeMode="middle">
          {label}
        </Text>
        {file.counts !== '' ? <Text style={styles.counts}>{file.counts}</Text> : null}
      </Tap>
      {open && file.diff !== '' ? (
        <DiffView diff={file.diff} truncated={file.truncated} />
      ) : null}
      {file.binary ? <Text style={styles.muted}>A binary file; there is no text to show.</Text> : null}
    </View>
  );
}

/** The unified diff of one file, coloured by line. */
function DiffView({ diff, truncated }: { diff: string; truncated: boolean }) {
  const theme = useTheme();
  const styles = stylesFor(theme);
  const { shown, hidden } = useMemo(
    () => visibleDiffLines(diffLines(diff), DIFF_LINE_LIMIT),
    [diff],
  );

  return (
    <View style={styles.diff}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View>
          {shown.map((line) => (
            <DiffLineView key={line.key} line={line} />
          ))}
          {hidden > 0 ? (
            <Text style={styles.truncated}>
              {hidden === 1 ? 'One more line is not drawn.' : `${hidden} more lines are not drawn.`}
            </Text>
          ) : null}
          {truncated ? (
            <Text style={styles.truncated}>The diff is cut at the Mac’s size limit.</Text>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

function DiffLineView({ line }: { line: DiffLine }) {
  const theme = useTheme();
  const color =
    line.kind === 'add'
      ? theme.colors.success
      : line.kind === 'delete'
        ? theme.colors.danger
        : line.kind === 'hunk'
          ? theme.colors.textMuted
          : line.kind === 'meta'
            ? theme.colors.textFaint
            : theme.colors.textMuted;
  return (
    <Text style={{ color, fontFamily: theme.fonts.mono, fontSize: 12, lineHeight: 17 }}>
      {line.text === '' ? ' ' : line.text}
    </Text>
  );
}

function markTone(theme: Theme, file: ChangeFileRow): string {
  switch (file.status) {
    case 'added':
    case 'untracked':
      return theme.colors.success;
    case 'deleted':
    case 'conflicted':
      return theme.colors.danger;
    default:
      return theme.colors.textMuted;
  }
}

type Styles = ReturnType<typeof createStyles>;

/** One stylesheet per theme, shared by the sheet and every row it draws. */
const STYLES = new WeakMap<Theme, Styles>();

function stylesFor(theme: Theme): Styles {
  const held = STYLES.get(theme);
  if (held) return held;
  const built = createStyles(theme);
  STYLES.set(theme, built);
  return built;
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    sheet: { flex: 1, backgroundColor: NATIVE_GLASS ? 'transparent' : colors.surface },
    detail: {
      ...typography.sub,
      color: colors.textMuted,
      paddingHorizontal: spacing.four + spacing.one,
      paddingBottom: spacing.two,
    },
    loading: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      paddingVertical: spacing.four,
      paddingHorizontal: spacing.four,
    },
    body: { flex: 1 },
    bodyContent: { gap: spacing.three, paddingHorizontal: spacing.four },
    summary: { ...typography.caption, color: colors.textMuted },
    file: { gap: spacing.one },
    fileRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      paddingVertical: spacing.two,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: colors.border,
    },
    pressed: { opacity: 0.7 },
    mark: { ...typography.sub, fontWeight: '700', width: 14 },
    path: { ...typography.body, color: colors.text, flex: 1 },
    counts: { ...typography.caption, color: colors.textMuted },
    muted: { ...typography.sub, color: colors.textMuted },
    error: { ...typography.callout, color: colors.danger, paddingHorizontal: spacing.four },
    diff: {
      backgroundColor: colors.codeBg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: radii.md,
      padding: spacing.two,
    },
    truncated: { ...typography.caption, color: colors.textFaint, paddingTop: spacing.two },
  });
}
