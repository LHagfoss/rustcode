/**
 * Usage: the tokens and the reported cost of the last 30 days on the paired
 * Mac, read with `get_usage`.
 *
 * The screen follows the contract's rule about absence: a token field or a
 * cost no harness reported is left out, never drawn as a zero. So a day
 * without a turn is a gap in the chart, a group without token counts shows its
 * turns and cost alone, and the cost stat appears only when a harness reported
 * one. A Mac that predates `usage_summary` gets a note instead of an empty
 * chart.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  View,
} from 'react-native';

import { connection, useConnection } from '@/connection/app-connection';
import {
  formatCost,
  formatTokens,
  harnessBars,
  modelBars,
  peakTokens,
  reportedTokens,
  usageDays,
  type UsageBar,
  type UsageDaySlot,
} from '@/features/usage/usage';
import type { UsageResult } from '@/remote/protocol';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button, Card, Screen, SectionLabel } from '@/ui';

export default function UsageScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const phase = useConnection((state) => state.phase);
  const subscribed = useConnection((state) => state.threads.subscribed);
  const hostName = useConnection((state) => state.hostName);
  const capabilities = useConnection((state) => state.capabilities);
  const [usage, setUsage] = useState<UsageResult | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const supported = capabilities.includes('usage_summary');
  const ready = phase === 'ready' && subscribed;

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setUsage(await connection.getUsage());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  // One read when the screen opens on a ready connection, and again when a
  // reconnect finishes; never while the capability is missing. The states are
  // set from the promise's callbacks rather than before it: the screen renders
  // its own loading state from `usage === undefined` until the first answer.
  useEffect(() => {
    if (!ready || !supported) return;
    let cancelled = false;
    void connection.getUsage().then(
      (result) => {
        if (!cancelled) setUsage(result);
      },
      (failure) => {
        if (!cancelled) {
          setError(failure instanceof Error ? failure.message : String(failure));
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [ready, supported]);

  const subtitle =
    hostName !== undefined && hostName.trim() !== ''
      ? `Last 30 days on ${hostName.trim()}`
      : 'Last 30 days on your Mac';

  return (
    <Screen
      sheet
      title="Usage"
      subtitle={subtitle}
      actions={
        ready && supported
          ? [
              {
                icon: 'arrow.clockwise',
                label: 'Refresh usage',
                disabled: loading,
                onPress: () => void load(),
              },
            ]
          : undefined
      }>
      {phase !== 'ready' ? (
        <Card>
          <Text style={styles.cardTitle}>Not connected</Text>
          <Text style={styles.muted}>
            Usage is read from the Mac. Connect again to see the last 30 days.
          </Text>
          <Button
            label="Retry"
            variant="secondary"
            size="small"
            fullWidth={false}
            onPress={() => connection.retry()}
          />
        </Card>
      ) : !ready ? (
        <Card>
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={theme.colors.textMuted} />
            <Text style={styles.muted}>Reaching the Mac…</Text>
          </View>
        </Card>
      ) : !supported ? (
        <Card>
          <Text style={styles.cardTitle}>Update RustCode on your Mac to see this</Text>
          <Text style={styles.muted}>
            This Mac’s gateway does not share its usage yet. Update RustCode there and start the
            gateway again.
          </Text>
        </Card>
      ) : usage === undefined ? (
        <Card>
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={theme.colors.textMuted} />
            <Text style={styles.muted}>{error ?? 'Reading the last 30 days…'}</Text>
          </View>
          {error !== undefined ? (
            <Button
              label="Try again"
              variant="secondary"
              size="small"
              fullWidth={false}
              onPress={() => void load()}
            />
          ) : null}
        </Card>
      ) : (
        <Usage report={usage} styles={styles} />
      )}
    </Screen>
  );
}

/** The report: the window's totals, the days, then each group. */
function Usage({
  report,
  styles,
}: {
  report: UsageResult;
  styles: ReturnType<typeof createStyles>;
}) {
  const tokens = reportedTokens(report.totals);
  const tokensText = formatTokens(tokens);
  const costText = formatCost(report.totals.costUsd);
  const days = usageDays(report);
  const peak = peakTokens(days);
  const harnesses = harnessBars(report);
  const models = modelBars(report);
  const empty = report.totals.turns === 0 && days.every((day) => day.tokens === undefined);

  return (
    <>
      <Card>
        <View style={styles.windowRow}>
          <SectionLabel>Last 30 days</SectionLabel>
          <Text style={styles.window}>
            {dayLabel(report.since)} – {dayLabel(report.until)}
          </Text>
        </View>
        <View style={styles.stats}>
          {tokensText !== undefined ? (
            <Stat value={tokensText} label="tokens" styles={styles} />
          ) : null}
          {costText !== undefined ? <Stat value={costText} label="cost" styles={styles} /> : null}
          <Stat value={String(report.totals.turns)} label="turns" styles={styles} />
        </View>
        {tokensText === undefined && costText === undefined ? (
          <Text style={styles.muted}>
            The Mac reported turns without token counts or cost for this window.
          </Text>
        ) : null}
        <TokenFields report={report} styles={styles} />
      </Card>

      {empty ? (
        <Card>
          <Text style={styles.cardTitle}>No usage yet</Text>
          <Text style={styles.muted}>
            No turn has run in the last 30 days on this Mac. Run one, then refresh.
          </Text>
        </Card>
      ) : (
        <>
          <Card>
            <View style={styles.windowRow}>
              <SectionLabel>Tokens per day</SectionLabel>
              {peak > 0 ? <Text style={styles.window}>{formatTokens(peak)} peak</Text> : null}
            </View>
            {peak > 0 ? (
              <DayChart days={days} peak={peak} styles={styles} />
            ) : (
              <Text style={styles.muted}>No day in the window reported token counts.</Text>
            )}
          </Card>

          <GroupCard title="By harness" bars={harnesses} styles={styles} />
          <GroupCard title="By model" bars={models} styles={styles} />
        </>
      )}
    </>
  );
}

/** One headline number and the word under it. */
function Stat({
  value,
  label,
  styles,
}: {
  value: string;
  label: string;
  styles: ReturnType<typeof createStyles>;
}) {
  return (
    <View style={styles.stat} accessible accessibilityLabel={`${value} ${label}`}>
      <Text style={styles.statValue} numberOfLines={1} adjustsFontSizeToFit>
        {value}
      </Text>
      <Text style={styles.statLabel}>{label}</Text>
    </View>
  );
}

/** The token fields the window reported, one row each; absent ones are omitted. */
function TokenFields({
  report,
  styles,
}: {
  report: UsageResult;
  styles: ReturnType<typeof createStyles>;
}) {
  const fields: { label: string; value: number | undefined }[] = [
    { label: 'Input', value: report.totals.inputTokens },
    { label: 'Output', value: report.totals.outputTokens },
    { label: 'Cached', value: report.totals.cachedTokens },
    { label: 'Cache writes', value: report.totals.cacheWriteTokens },
  ];
  const shown = fields.filter(
    (field): field is { label: string; value: number } => field.value !== undefined,
  );
  if (shown.length === 0) return null;
  return (
    <View style={styles.fields}>
      {shown.map((field) => (
        <View key={field.label} style={styles.fieldRow}>
          <Text style={styles.fieldLabel}>{field.label}</Text>
          <Text style={styles.fieldValue}>{formatTokens(field.value)}</Text>
        </View>
      ))}
    </View>
  );
}

/** The 30-day chart: one column per day, drawn with views and no dependency. */
function DayChart({
  days,
  peak,
  styles,
}: {
  days: readonly UsageDaySlot[];
  peak: number;
  styles: ReturnType<typeof createStyles>;
}) {
  return (
    <View>
      <View style={styles.chart}>
        {days.map((day) => {
          const height = day.tokens === undefined ? 0 : Math.max(2, (day.tokens / peak) * 100);
          return (
            <View
              key={day.day}
              style={styles.chartSlot}
              accessible={day.tokens !== undefined}
              accessibilityLabel={
                day.tokens === undefined
                  ? undefined
                  : `${dayLabel(day.day)}: ${formatTokens(day.tokens)} tokens, ${day.turns} ${
                      day.turns === 1 ? 'turn' : 'turns'
                    }`
              }>
              {day.tokens === undefined ? null : (
                <View style={[styles.chartBar, { height }]} />
              )}
            </View>
          );
        })}
      </View>
      <View style={styles.chartLabels}>
        <Text style={styles.chartLabel}>{dayLabel(days[0]?.day ?? '')}</Text>
        <Text style={styles.chartLabel}>{dayLabel(days[days.length - 1]?.day ?? '')}</Text>
      </View>
    </View>
  );
}

/** One grouped list (harness or model), each row a bar of its share. */
function GroupCard({
  title,
  bars,
  styles,
}: {
  title: string;
  bars: readonly UsageBar[];
  styles: ReturnType<typeof createStyles>;
}) {
  return (
    <Card>
      <SectionLabel>{title}</SectionLabel>
      {bars.length === 0 ? (
        <Text style={styles.muted}>Nothing reported for this window.</Text>
      ) : (
        bars.map((bar) => (
          <View key={bar.key} style={styles.group}>
            <View style={styles.groupHead}>
              <Text style={styles.groupLabel} numberOfLines={1}>
                {bar.label}
              </Text>
              <Text style={styles.groupValue} numberOfLines={1}>
                {bar.text ?? 'No token counts'}
              </Text>
            </View>
            <View
              style={styles.track}
              accessible
              accessibilityLabel={`${bar.label}: ${
                bar.text === undefined ? 'no token counts' : `${bar.text} tokens`
              }, ${bar.cost ?? 'no cost reported'}, ${bar.turns} ${
                bar.turns === 1 ? 'turn' : 'turns'
              }`}>
              {bar.share === undefined ? null : (
                <View style={[styles.trackFill, { width: `${Math.round(bar.share * 100)}%` }]} />
              )}
            </View>
            <View style={styles.groupMeta}>
              {bar.detail !== undefined ? (
                <Text style={styles.groupDetail} numberOfLines={1}>
                  {bar.detail}
                </Text>
              ) : (
                <View />
              )}
              <Text style={styles.groupDetail} numberOfLines={1}>
                {bar.cost !== undefined
                  ? `${bar.cost} · `
                  : ''}
                {bar.turns} {bar.turns === 1 ? 'turn' : 'turns'}
              </Text>
            </View>
          </View>
        ))
      )}
    </Card>
  );
}

/** `2026-07-14` as `Jul 14`; anything else is shown as it came. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dayLabel(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const month = Number(match[2]);
  const date = Number(match[3]);
  const name = MONTHS[month - 1];
  return name === undefined ? day : `${name} ${date}`;
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    cardTitle: { ...typography.title3, color: colors.text, fontWeight: '600' },
    muted: { ...typography.callout, color: colors.textMuted },
    loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    windowRow: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: spacing.two,
    },
    window: { ...typography.caption, color: colors.textFaint },
    stats: { flexDirection: 'row', gap: spacing.four, paddingVertical: spacing.one },
    stat: { flexShrink: 1, gap: spacing.half },
    statValue: { ...typography.title, color: colors.text, fontWeight: '600' },
    statLabel: { ...typography.caption, color: colors.textMuted },
    fields: { gap: spacing.half, paddingTop: spacing.one },
    fieldRow: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.two },
    fieldLabel: { ...typography.sub, color: colors.textMuted },
    fieldValue: { ...typography.sub, color: colors.text },
    chart: {
      flexDirection: 'row',
      alignItems: 'flex-end',
      gap: 2,
      height: 100,
      marginTop: spacing.two,
    },
    chartSlot: { flex: 1, height: '100%', justifyContent: 'flex-end' },
    chartBar: {
      width: '100%',
      backgroundColor: colors.accent,
      borderTopLeftRadius: radii.xs / 2,
      borderTopRightRadius: radii.xs / 2,
      minHeight: 2,
    },
    chartLabels: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingTop: spacing.one,
    },
    chartLabel: { ...typography.caption, color: colors.textFaint },
    group: { gap: spacing.half, paddingTop: spacing.half },
    groupHead: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: spacing.two,
    },
    groupLabel: { ...typography.body, color: colors.text, fontWeight: '500', flexShrink: 1 },
    groupValue: { ...typography.sub, color: colors.textMuted, fontVariant: ['tabular-nums'] },
    track: {
      height: 6,
      borderRadius: radii.full,
      backgroundColor: colors.fillSubtle,
      overflow: 'hidden',
    },
    trackFill: { height: '100%', backgroundColor: colors.accent, borderRadius: radii.full },
    groupMeta: { flexDirection: 'row', justifyContent: 'space-between', gap: spacing.two },
    groupDetail: { ...typography.caption, color: colors.textFaint },
  });
}
