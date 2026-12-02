/**
 * The frame every screen sits in: the app background and a native navigation
 * bar. The bar is the system's own (Liquid Glass on iOS 26), so the title,
 * the back button and the actions on the right are drawn by UIKit and the
 * content scrolls under it; a subtitle reads as the first line of the page.
 */
import { Stack, useRouter } from 'expo-router';
import { SymbolView, type SFSymbol } from 'expo-symbols';
import { type ReactNode, useMemo } from 'react';
import { Platform, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { GlassSurface, NATIVE_GLASS } from './glass';
import { Tap } from './tap';

/** One button in the navigation bar: an SF Symbol with a spoken label. */
export interface ScreenAction {
  icon: SFSymbol;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}

export interface ScreenProps {
  title?: string;
  subtitle?: string;
  /** A large title that collapses into the bar on scroll, as on a root list. */
  largeTitle?: boolean;
  /** Native glass buttons on the right of the navigation bar. */
  actions?: readonly ScreenAction[];
  /** Under the header, above the scrolling content. */
  children: ReactNode;
  /** Pin something below the content (a primary action, usually). */
  footer?: ReactNode;
  /** Set false for a screen that must fit exactly (a camera viewfinder). */
  scroll?: boolean;
  /**
   * The screen is presented as a native sheet (`presentation: 'formSheet'` in
   * the root layout). A sheet has no navigation bar, so the title, the actions
   * and a close button are drawn at its top, over the sheet's own Liquid Glass.
   */
  sheet?: boolean;
}

export function Screen({
  title,
  subtitle,
  largeTitle = false,
  actions,
  children,
  footer,
  scroll = true,
  sheet = false,
}: ScreenProps) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(
    () => createStyles(theme, insets.bottom, sheet),
    [theme, insets.bottom, sheet],
  );

  if (sheet) {
    return (
      <View style={styles.root}>
        <SheetHeader title={title ?? ''} actions={actions} />
        {scroll ? (
          <ScrollView
            style={styles.body}
            contentContainerStyle={styles.content}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="interactive">
            {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
            {children}
          </ScrollView>
        ) : (
          <View style={[styles.body, styles.content]}>
            {subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null}
            {children}
          </View>
        )}
        {footer ? <View style={styles.footer}>{footer}</View> : null}
      </View>
    );
  }

  const header = (
    <Stack.Screen
      options={{
        title: title ?? '',
        headerLargeTitle: largeTitle,
        // A fixed page cannot scroll out from under a see-through bar.
        headerTransparent: Platform.OS === 'ios' && scroll,
        headerStyle:
          Platform.OS === 'ios' && scroll ? undefined : { backgroundColor: theme.colors.bg },
      }}
    />
  );
  const toolbar =
    actions && actions.length > 0 ? (
      <Stack.Toolbar placement="right">
        {actions.map((action) => (
          <Stack.Toolbar.Button
            key={action.label}
            icon={action.icon}
            accessibilityLabel={action.label}
            disabled={action.disabled ?? false}
            onPress={action.onPress}
          />
        ))}
      </Stack.Toolbar>
    ) : null;
  const lead = subtitle ? <Text style={styles.subtitle}>{subtitle}</Text> : null;

  return (
    <View style={styles.root}>
      {header}
      {toolbar}
      {scroll ? (
        <ScrollView
          style={styles.body}
          contentInsetAdjustmentBehavior="automatic"
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive">
          {lead}
          {children}
        </ScrollView>
      ) : (
        <View style={[styles.body, styles.content]}>
          {lead}
          {children}
        </View>
      )}

      {footer ? <View style={styles.footer}>{footer}</View> : null}
    </View>
  );
}

/**
 * The top of a sheet: its title, then its actions and a close button as round
 * glass controls, the way iOS 26 sheets carry theirs.
 */
export function SheetHeader({
  title,
  actions,
  onClose,
}: {
  title: string;
  actions?: readonly ScreenAction[] | undefined;
  /** Defaults to going back, which dismisses a sheet route. */
  onClose?: () => void;
}) {
  const theme = useTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(theme, 0, true), [theme]);
  const close = onClose ?? (() => router.back());
  return (
    <View style={styles.sheetHeader}>
      <Text style={styles.sheetTitle} numberOfLines={1} accessibilityRole="header">
        {title}
      </Text>
      {(actions ?? []).map((action) => (
        <SheetIconButton
          key={action.label}
          icon={action.icon}
          label={action.label}
          disabled={action.disabled ?? false}
          onPress={action.onPress}
        />
      ))}
      <SheetIconButton icon="xmark" label="Close" onPress={close} />
    </View>
  );
}

/** A round glass icon button, the size of the system's sheet controls. */
export function SheetIconButton({
  icon,
  label,
  onPress,
  disabled = false,
}: {
  icon: SFSymbol;
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme, 0, true), [theme]);
  return (
    <Tap
      onPress={onPress}
      disabled={disabled}
      pressedScale={0.9}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={disabled ? styles.iconDisabled : undefined}>
      <GlassSurface interactive style={styles.iconButton}>
        <SymbolView
          name={icon}
          size={15}
          weight="semibold"
          tintColor={theme.colors.text}
          style={styles.iconSymbol}
        />
      </GlassSurface>
    </Tap>
  );
}

function createStyles(theme: Theme, bottomInset = 0, sheet = false) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    // A sheet leaves its fill to the system, which draws Liquid Glass on iOS 26.
    root: { flex: 1, backgroundColor: sheet && NATIVE_GLASS ? 'transparent' : colors.bg },
    sheetHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      paddingHorizontal: spacing.four + spacing.one,
      paddingTop: spacing.five,
      paddingBottom: spacing.two,
    },
    sheetTitle: { flex: 1, fontSize: 20, lineHeight: 25, fontWeight: '700', color: colors.text },
    iconButton: {
      width: 36,
      height: 36,
      borderRadius: radii.full,
      alignItems: 'center',
      justifyContent: 'center',
    },
    iconSymbol: { width: 16, height: 16 },
    iconDisabled: { opacity: 0.4 },
    subtitle: { ...typography.callout, color: colors.textMuted },
    body: { flex: 1 },
    content: {
      paddingHorizontal: spacing.four,
      paddingTop: spacing.two,
      paddingBottom: spacing.eight,
      gap: spacing.three,
    },
    footer: {
      paddingHorizontal: spacing.four,
      paddingTop: spacing.two,
      // The safe area stops at the top, so the last action clears the home
      // indicator itself instead of sitting under it.
      paddingBottom: spacing.four + bottomInset,
      borderTopWidth: sheet ? 0 : StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      backgroundColor: sheet ? 'transparent' : colors.bg,
    },
  });
}
