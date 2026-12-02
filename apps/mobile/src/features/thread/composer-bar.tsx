/**
 * The composer: the one thing at the foot of the thread.
 *
 * One Liquid Glass capsule floating over the transcript, with the field and its
 * round buttons inside it — T3 Code's composer, and the desktop's single
 * floating card a step off the background, not a tool bar. What the round button sends follows the turn:
 * with nothing running it submits, with a turn running it steers (or queues,
 * when the user says so or the host said this turn takes no steer). Stop sits
 * beside it exactly while a turn runs, and a send the host refuses reports its
 * reason on the quiet line above the field.
 */
import { useMemo, useState } from 'react';
import { SymbolView, type SFSymbol } from 'expo-symbols';
import { StyleSheet, Text, TextInput, View } from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { GlassSurface, Tap } from '@/ui';
import { type ComposerMode, composerPlan } from './composer';
import { actionErrorMessage } from './errors';

export interface ComposerBarProps {
  connected: boolean;
  live: boolean;
  canSteer: boolean;
  onSend: (text: string, mode: ComposerMode) => Promise<unknown>;
  onStop: () => Promise<unknown>;
  /** Text to start with: a prompt that was typed but never sent. */
  initialText?: string;
  /** Stable room for the home indicator; retained while the keyboard moves. */
  bottomInset: number;
}

export function ComposerBar({
  connected,
  live,
  canSteer,
  onSend,
  onStop,
  initialText,
  bottomInset,
}: ComposerBarProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [text, setText] = useState(initialText ?? '');
  const [queueInstead, setQueueInstead] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const plan = composerPlan({ connected, live, canSteer, queueInstead, text, sending });

  const send = () => {
    const body = text.trim();
    if (!plan.canSend || body === '') return;
    setSending(true);
    setError(undefined);
    void onSend(body, plan.mode)
      .then(() => setText(''))
      .catch((failure: unknown) => setError(actionErrorMessage(failure)))
      .finally(() => setSending(false));
  };

  const stop = () => {
    if (stopping) return;
    setStopping(true);
    setError(undefined);
    void onStop()
      .catch((failure: unknown) => setError(actionErrorMessage(failure)))
      .finally(() => setStopping(false));
  };

  const note = error ?? plan.blocked ?? (plan.steerAvailable && !queueInstead ? 'Steers the running turn' : undefined);

  return (
    <View
      style={[styles.dock, { paddingBottom: bottomInset + theme.spacing.two }]}>
      {note !== undefined || plan.showQueueToggle ? (
        <View style={styles.note}>
          {note !== undefined ? (
            <Text style={[styles.noteText, error !== undefined && styles.error]} numberOfLines={2}>
              {note}
            </Text>
          ) : null}
          {plan.showQueueToggle ? (
            <Tap
              onPress={() => setQueueInstead((value) => !value)}
              accessibilityRole="switch"
              accessibilityState={{ checked: queueInstead }}
              accessibilityLabel="Queue the message instead of steering"
              hitSlop={8}
              style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}>
              <View style={[styles.toggleDot, queueInstead && styles.toggleDotOn]} />
              <Text style={[styles.toggleLabel, queueInstead && styles.toggleLabelOn]}>
                Queue instead
              </Text>
            </Tap>
          ) : null}
        </View>
      ) : null}

      <GlassSurface style={styles.row} floating interactive>
        <TextInput
          value={text}
          onChangeText={(value) => {
            setText(value);
            setError(undefined);
          }}
          multiline
          editable={connected}
          placeholder={connected ? 'Message the thread' : 'Not connected'}
          placeholderTextColor={theme.colors.textFaint}
          selectionColor={theme.colors.accent}
          keyboardAppearance={theme.mode}
          accessibilityLabel="Message"
          style={styles.input}
          maxLength={20000}
        />

        {plan.stopAvailable ? (
          <RoundButton
            icon="stop.fill"
            fallback="■"
            accessibilityLabel="Stop the turn"
            tone="quiet"
            busy={stopping}
            onPress={stop}
          />
        ) : null}

        <RoundButton
          icon="arrow.up"
          fallback="↑"
          accessibilityLabel={plan.sendLabel}
          tone="primary"
          disabled={!plan.canSend}
          busy={sending}
          onPress={send}
        />
      </GlassSurface>
    </View>
  );
}

/** The one round button at the field's edge: inverted fill for Send, a fill for Stop. */
function RoundButton({
  icon,
  fallback,
  accessibilityLabel,
  tone,
  disabled = false,
  busy = false,
  onPress,
}: {
  icon: SFSymbol;
  /** Drawn where SF Symbols are not available (Android, the web). */
  fallback: string;
  accessibilityLabel: string;
  tone: 'primary' | 'quiet';
  disabled?: boolean;
  busy?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const inactive = disabled || busy;
  const background = tone === 'primary' ? theme.colors.text : theme.colors.fill;
  const color = tone === 'primary' ? theme.colors.bg : theme.colors.textMuted;

  return (
    <Tap
      onPress={onPress}
      disabled={inactive}
      haptic={tone === 'primary' ? 'impact' : 'selection'}
      pressedScale={0.88}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled: inactive, busy }}
      style={({ pressed }) => [
        styles.round,
        { backgroundColor: background },
        inactive && styles.inactive,
        pressed && !inactive && styles.pressed,
      ]}>
      {busy ? (
        <Text style={[styles.roundLabel, { color }]}>…</Text>
      ) : (
        <SymbolView
          name={icon}
          size={15}
          weight="bold"
          tintColor={color}
          fallback={<Text style={[styles.roundLabel, { color }]}>{fallback}</Text>}
        />
      )}
    </Tap>
  );
}

function createStyles(theme: Theme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    dock: {
      paddingHorizontal: spacing.three,
      paddingTop: spacing.two,
      flexShrink: 0,
    },
    note: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.two,
      paddingHorizontal: spacing.two,
      paddingBottom: spacing.one,
      minHeight: 18,
    },
    noteText: { ...typography.caption, color: colors.textFaint, flexShrink: 1 },
    error: { color: colors.danger },
    // T3 Code's capsule: 27pt corners round a single line into a pill and
    // soften as the field grows.
    row: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: spacing.one,
      padding: spacing.one + spacing.half,
      borderRadius: 27,
    },
    input: {
      ...typography.body,
      color: colors.text,
      flex: 1,
      minHeight: 36,
      maxHeight: 132,
      paddingHorizontal: spacing.two + spacing.half,
      paddingTop: spacing.two,
      paddingBottom: spacing.two,
    },
    round: {
      width: 36,
      height: 36,
      borderRadius: 18,
      alignItems: 'center',
      justifyContent: 'center',
    },
    roundLabel: { fontSize: 18, lineHeight: 20, fontWeight: '600' },
    toggle: { flexDirection: 'row', alignItems: 'center', gap: spacing.one, flexShrink: 0 },
    toggleDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.textMuted,
    },
    toggleDotOn: { backgroundColor: colors.text, borderColor: colors.text },
    toggleLabel: { ...typography.caption, color: colors.textMuted },
    toggleLabelOn: { color: colors.text },
    inactive: { opacity: 0.4 },
    pressed: { opacity: 0.75 },
  });
}
