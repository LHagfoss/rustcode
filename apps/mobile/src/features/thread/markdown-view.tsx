/**
 * A reply, drawn from the small markdown parser. Assistant text is plain
 * prose on the background (the desktop draws no bubble around it), with code
 * in the code surface and links in the accent.
 */
import { useMemo } from 'react';
import {
  Linking,
  ScrollView,
  StyleSheet,
  type StyleProp,
  Text,
  type TextStyle,
  View,
} from 'react-native';

import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { type InlineNode, type MarkdownBlock, openableLink, parseMarkdown } from './markdown';

export function MarkdownView({ text, muted = false }: { text: string; muted?: boolean }) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme, muted), [theme, muted]);
  const blocks = useMemo(() => parseMarkdown(text), [text]);

  return (
    <View style={styles.container}>
      {blocks.map((block, index) => (
        <Block key={index} block={block} theme={theme} styles={styles} />
      ))}
    </View>
  );
}

type Styles = ReturnType<typeof createStyles>;

function Block({ block, theme, styles }: { block: MarkdownBlock; theme: Theme; styles: Styles }) {
  switch (block.kind) {
    case 'table':
      return (
        <ScrollView horizontal style={{ maxWidth: '100%' }}>
          <View style={styles.table}>
            {[block.header, ...block.rows].map((cells, row) => (
              <View key={row} style={styles.tableRow}>
                {cells.map((spans, column) => (
                  <View key={column} style={[styles.tableCell, row === 0 && styles.tableHeader]}>
                    <Inline spans={spans} theme={theme} style={[styles.body,
                      { textAlign: block.align[column] }, row === 0 && { fontWeight: '600' }]} />
                  </View>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    case 'code':
      return (
        <View style={styles.code}>
          {block.language ? <Text style={styles.codeLanguage}>{block.language}</Text> : null}
          <Text selectable style={styles.codeText}>
            {block.text}
          </Text>
        </View>
      );
    case 'heading':
      return (
        <Inline
          spans={block.spans}
          style={[styles.body, block.level === 1 ? styles.heading1 : styles.heading2]}
          theme={theme}
        />
      );
    case 'list':
      return (
        <View style={styles.list}>
          {block.items.map((spans, index) => (
            <View key={index} style={styles.listItem}>
              <Text style={styles.bullet}>
                {block.ordered ? `${block.start + index}.` : '•'}
              </Text>
              <Inline spans={spans} style={[styles.body, styles.listText]} theme={theme} />
            </View>
          ))}
        </View>
      );
    case 'paragraph':
    default:
      return <Inline spans={block.spans} style={styles.body} theme={theme} />;
  }
}

function Inline({
  spans,
  style,
  theme,
}: {
  spans: InlineNode[];
  style: StyleProp<TextStyle>;
  theme: Theme;
}) {
  return (
    <Text style={style}>
      {spans.map((span, index) => {
        switch (span.kind) {
          case 'strong':
            return (
              <Text key={index} style={{ fontWeight: '600' }}>
                {span.text}
              </Text>
            );
          case 'em':
            return (
              <Text key={index} style={{ fontStyle: 'italic' }}>
                {span.text}
              </Text>
            );
          case 'code':
            return (
              <Text
                key={index}
                style={{
                  fontFamily: theme.fonts.mono,
                  color: theme.colors.text,
                  backgroundColor: theme.colors.surface3,
                }}>
                {span.text}
              </Text>
            );
          case 'link': {
            const href = openableLink(span.href);
            if (!href) return <Text key={index}>{span.text}</Text>;
            return (
              <Text
                key={index}
                accessibilityRole="link"
                style={{ color: theme.colors.accent, textDecorationLine: 'underline' }}
                onPress={() => {
                  void Linking.openURL(href).catch(() => undefined);
                }}>
                {span.text}
              </Text>
            );
          }
          default:
            return <Text key={index}>{span.text}</Text>;
        }
      })}
    </Text>
  );
}

function createStyles(theme: Theme, muted = false) {
  const { colors, radii, spacing, typography } = theme;
  // Reasoning is quiet prose: the same blocks as a reply, one step down from
  // the answer's colour.
  const prose = muted ? colors.textMuted : colors.text;
  return StyleSheet.create({
    container: { gap: spacing.two },
    table: { borderTopWidth: StyleSheet.hairlineWidth, borderLeftWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
    tableRow: { flexDirection: 'row' },
    tableCell: { width: 180, padding: spacing.two, borderRightWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
    tableHeader: { backgroundColor: colors.surface3 },
    body: { ...typography.body, color: prose },
    heading1: { ...typography.title3, fontWeight: '600', color: prose },
    heading2: { ...typography.body, fontWeight: '600', color: prose },
    bullet: { ...typography.body, color: colors.textMuted, minWidth: 16 },
    list: { gap: spacing.one },
    listItem: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing.one },
    listText: { flex: 1 },
    code: {
      backgroundColor: colors.codeBg,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radii.md,
      padding: spacing.three,
      gap: spacing.one,
    },
    codeLanguage: { ...typography.caption, color: colors.textFaint },
    codeText: {
      ...typography.sub,
      color: colors.text,
      fontFamily: theme.fonts.mono,
    },
  });
}
