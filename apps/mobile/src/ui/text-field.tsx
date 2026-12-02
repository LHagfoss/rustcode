/**
 * A labelled input on the desktop's surface: the label above, the field a step
 * off the background, and a hairline that turns accent on focus. The hint and
 * the error share one line so the form does not jump.
 */
import { useMemo, useState } from 'react';
import {
  StyleSheet,
  Text,
  TextInput,
  type TextInputProps,
  View,
} from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';

export interface TextFieldProps
  extends Omit<TextInputProps, 'style' | 'placeholderTextColor'> {
  label: string;
  /** A quiet line under the field while there is no error. */
  hint?: string;
  /** Shown instead of the hint, in the danger colour. */
  error?: string;
}

export function TextField({ label, hint, error, ...input }: TextFieldProps) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [focused, setFocused] = useState(false);
  const message = error ?? hint;

  return (
    <View style={styles.container}>
      <Text style={styles.label}>{label}</Text>
      <TextInput
        {...input}
        accessibilityLabel={input.accessibilityLabel ?? label}
        placeholderTextColor={theme.colors.textFaint}
        selectionColor={theme.colors.accent}
        onFocus={(event) => {
          setFocused(true);
          input.onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          input.onBlur?.(event);
        }}
        style={[
          styles.input,
          input.multiline === true && styles.multiline,
          focused && styles.focused,
          error !== undefined && styles.invalid,
          input.editable === false && styles.readOnly,
        ]}
      />
      {message ? (
        <Text style={[styles.message, error !== undefined && styles.error]}>{message}</Text>
      ) : null}
    </View>
  );
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    container: { gap: spacing.one },
    label: { ...typography.sub, color: colors.textMuted },
    input: {
      ...typography.body,
      color: colors.text,
      backgroundColor: colors.surface2,
      borderRadius: radii.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.borderStrong,
      paddingHorizontal: spacing.three,
      paddingVertical: spacing.two,
      minHeight: 44,
    },
    multiline: { minHeight: 96, textAlignVertical: 'top' },
    focused: { borderColor: colors.accent },
    invalid: { borderColor: colors.danger },
    readOnly: { color: colors.textMuted },
    message: { ...typography.caption, color: colors.textFaint },
    error: { color: colors.danger },
  });
}
