/**
 * What the thread is waiting on: an approval for a batch of tool calls, or an
 * answer to a question. Both sit against the composer, where the user is
 * already looking, and both report a refusal on the card itself.
 *
 * The contract approves or denies a batch as a whole and identifies a
 * question's options by their label; the card cannot offer anything finer.
 */
import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import type {
  ApprovalBatch,
  ApprovalChoice,
  Question,
  QuestionAnswer,
} from '@/remote/protocol';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button, Card, TextField, Tap } from '@/ui';
import { actionErrorMessage } from './errors';
import { MarkdownView } from './markdown-view';
import { answerFor, toggledSelection } from './question';

export interface ApprovalCardProps {
  approval: ApprovalBatch;
  onResolve: (choice: ApprovalChoice) => Promise<unknown>;
}

export function ApprovalCard({ approval, onResolve }: ApprovalCardProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [busy, setBusy] = useState<ApprovalChoice | undefined>();
  const [error, setError] = useState<string | undefined>();

  const resolve = (choice: ApprovalChoice) => {
    if (busy) return;
    setBusy(choice);
    setError(undefined);
    void onResolve(choice)
      .catch((failure: unknown) => setError(actionErrorMessage(failure)))
      .finally(() => setBusy(undefined));
  };

  return (
    <Card>
      <Text style={styles.label}>Approval needed</Text>
      {approval.actions.map((action, index) => (
        <View key={`${action.toolName}-${index}`} style={styles.action}>
          <View style={styles.actionHead}>
            <Text style={styles.actionName} numberOfLines={1}>
              {action.toolName || 'Tool'}
            </Text>
            {action.risk ? <Text style={styles.risk}>{action.risk}</Text> : null}
          </View>
          {action.summary ? (
            <Text style={styles.actionSummary} numberOfLines={3}>
              {action.summary}
            </Text>
          ) : null}
        </View>
      ))}

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <View style={styles.buttons}>
        <Button
          label="Approve"
          size="small"
          loading={busy === 'approve'}
          disabled={busy !== undefined && busy !== 'approve'}
          onPress={() => resolve('approve')}
          style={styles.button}
        />
        <Button
          label="Deny"
          variant="danger"
          size="small"
          loading={busy === 'deny'}
          disabled={busy !== undefined && busy !== 'deny'}
          onPress={() => resolve('deny')}
          style={styles.button}
        />
      </View>
    </Card>
  );
}

export interface QuestionCardProps {
  question: Question;
  onAnswer: (answer: QuestionAnswer) => Promise<unknown>;
  /** Whether the host's snapshot lists `cancel_question`. */
  canDismiss: boolean;
  onDismiss: () => Promise<unknown>;
}

export function QuestionCard({ question, onAnswer, canDismiss, onDismiss }: QuestionCardProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [selection, setSelection] = useState<string[]>([]);
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState<'answer' | 'dismiss' | undefined>();
  const [error, setError] = useState<string | undefined>();

  const answer = answerFor(question, selection, custom);
  const step = question.chainLength > 1 ? ` · ${question.position} of ${question.chainLength}` : '';

  const submit = () => {
    if (!answer || busy) return;
    setBusy('answer');
    setError(undefined);
    void onAnswer(answer)
      .catch((failure: unknown) => setError(actionErrorMessage(failure)))
      .finally(() => setBusy(undefined));
  };

  const dismiss = () => {
    if (busy) return;
    setBusy('dismiss');
    setError(undefined);
    void onDismiss()
      .catch((failure: unknown) => setError(actionErrorMessage(failure)))
      .finally(() => setBusy(undefined));
  };

  return (
    <Card>
      <Text style={styles.label}>User input needed{step}</Text>
      {question.header ? <Text style={styles.questionHeader}>{question.header}</Text> : null}
      {question.text.trim() !== '' ? <MarkdownView text={question.text} /> : null}

      {question.options.length > 0 ? (
        <ScrollView
          style={styles.options}
          contentContainerStyle={styles.optionsContent}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled">
          {question.options.map((option) => {
            const selected = selection.includes(option.label);
            return (
              <Tap
                key={option.label}
                onPress={() => setSelection(toggledSelection(question, selection, option.label))}
                accessibilityRole={question.multiple ? 'checkbox' : 'radio'}
                accessibilityState={{ checked: selected, disabled: busy !== undefined }}
                disabled={busy !== undefined}
                style={({ pressed }) => [
                  styles.option,
                  selected && styles.optionSelected,
                  pressed && styles.pressed,
                ]}>
                <Text style={[styles.optionLabel, selected && styles.optionLabelSelected]}>
                  {option.label}
                </Text>
                {option.description ? (
                  <Text style={styles.optionDescription}>{option.description}</Text>
                ) : null}
              </Tap>
            );
          })}
        </ScrollView>
      ) : null}

      <TextField
        label="Or answer in your own words"
        value={custom}
        onChangeText={setCustom}
        placeholder="Type an answer"
        editable={busy === undefined}
        multiline
        maxLength={4000}
      />

      {error ? <Text style={styles.error}>{error}</Text> : null}

      <View style={styles.buttons}>
        <Button
          label="Submit"
          size="small"
          disabled={answer === null || busy !== undefined}
          loading={busy === 'answer'}
          onPress={submit}
          style={styles.button}
        />
        {canDismiss ? (
          <Button
            label="Dismiss"
            variant="secondary"
            size="small"
            disabled={busy !== undefined}
            loading={busy === 'dismiss'}
            onPress={dismiss}
            style={styles.button}
          />
        ) : null}
      </View>
    </Card>
  );
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    label: {
      ...typography.caption,
      color: colors.textMuted,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    action: { gap: spacing.half },
    actionHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    actionName: { ...typography.callout, color: colors.text, fontWeight: '600', flexShrink: 1 },
    risk: { ...typography.caption, color: colors.warning },
    actionSummary: { ...typography.sub, color: colors.textMuted },
    questionHeader: { ...typography.body, color: colors.text, fontWeight: '600' },
    options: { maxHeight: 232 },
    optionsContent: { gap: spacing.two },
    option: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      backgroundColor: colors.surface2,
      borderRadius: radii.md,
      paddingHorizontal: spacing.three,
      paddingVertical: spacing.two,
      gap: spacing.half,
    },
    optionSelected: { borderColor: colors.accent, backgroundColor: colors.surface3 },
    pressed: { opacity: 0.8 },
    optionLabel: { ...typography.body, color: colors.text },
    optionLabelSelected: { fontWeight: '600' },
    optionDescription: { ...typography.sub, color: colors.textMuted },
    error: { ...typography.sub, color: colors.danger },
    buttons: { flexDirection: 'row', gap: spacing.two },
    button: { flex: 1 },
  });
}
