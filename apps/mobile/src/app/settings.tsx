/**
 * Settings: what this phone may change on the Mac, which Mac it is talking to,
 * and which app this is.
 *
 * Only the host's default harness, model and effort are visible or writable
 * (`get_settings`, `set_settings`); every other setting stays on the Mac. A
 * field left blank keeps its current value, because the contract has no way to
 * clear one. A Mac that predates `settings_get` gets a note instead of a form,
 * and the pin and settle actions on the thread list follow the same rule.
 */
import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';

import { connection, forgetHost, useConnection, useHosts } from '@/connection/app-connection';
import { routesFrom } from '@/hosts/routes';
import {
  connectionRouteLabel,
  routeAddressLabel,
  routeKindLabel,
  routesWithRelays,
} from '@/features/hosts/route-view';
import type { HostRoute, HostSettings, SettingsResult } from '@/remote/protocol';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button, Card, Row, Screen, SectionLabel, StatusPill, TextField } from '@/ui';

export default function SettingsScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const router = useRouter();
  const phase = useConnection((state) => state.phase);
  const subscribed = useConnection((state) => state.threads.subscribed);
  const capabilities = useConnection((state) => state.capabilities);
  const hostName = useConnection((state) => state.hostName);
  const address = useConnection((state) => state.address);
  const gatewayId = useConnection((state) => state.gatewayId);
  const routes = useConnection((state) => state.routes);
  const relays = useConnection((state) => state.relays);
  const savedHosts = useHosts((state) => state.hosts);

  const [settings, setSettings] = useState<SettingsResult | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const ready = phase === 'ready' && subscribed;
  const canRead = capabilities.includes('settings_get');
  const canWrite = capabilities.includes('settings_set');

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setSettings(await connection.getSettings());
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  // The first read happens as external work, with its answer and failure set
  // from callbacks; the form renders "Reading…" from `settings === undefined`.
  useEffect(() => {
    if (!ready || !canRead) return;
    let cancelled = false;
    void connection.getSettings().then(
      (result) => {
        if (!cancelled) setSettings(result);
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
  }, [ready, canRead]);

  const hostRoutes: HostRoute[] = routesWithRelays(
    routes && routes.length > 0 ? routes : address ? routesFrom(address) : [],
    relays,
  );
  const paired = gatewayId !== undefined || address !== undefined;
  const name = hostName?.trim() || (address ? connectionRouteLabel(address) : 'This Mac');

  return (
    <Screen
      sheet
      title="Settings"
      subtitle={paired ? `RustCode on ${name}` : 'RustCode on your Mac'}
      actions={
        ready && canRead
          ? [
              {
                icon: 'arrow.clockwise',
                label: 'Refresh the Mac’s settings',
                disabled: loading,
                onPress: () => void load(),
              },
            ]
          : undefined
      }>
      <Card>
        <SectionLabel>On your Mac</SectionLabel>
        {phase !== 'ready' ? (
          <Text style={styles.muted}>
            Settings are read from the Mac. Connect again to read or change them.
          </Text>
        ) : !subscribed ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={theme.colors.textMuted} />
            <Text style={styles.muted}>Reaching the Mac…</Text>
          </View>
        ) : !canRead ? (
          <>
            <Text style={styles.cardTitle}>Update RustCode on your Mac to see this</Text>
            <Text style={styles.muted}>
              This Mac’s gateway does not share its default harness, model and effort yet.
              Update RustCode there and start the gateway again.
            </Text>
          </>
        ) : settings === undefined ? (
          <>
            <View style={styles.loadingRow}>
              <ActivityIndicator size="small" color={theme.colors.textMuted} />
              <Text style={styles.muted}>{error ?? 'Reading the Mac’s defaults…'}</Text>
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
          </>
        ) : (
          <DefaultsForm
            settings={settings}
            canWrite={canWrite}
            styles={styles}
            onSaved={setSettings}
          />
        )}
      </Card>

      <Card>
        <SectionLabel>This Mac</SectionLabel>
        {paired ? (
          <>
            <Text style={styles.cardTitle} numberOfLines={1}>
              {name}
            </Text>
            {address !== undefined ? (
              <Text style={styles.address} numberOfLines={1}>
                {connectionRouteLabel(address)}
              </Text>
            ) : null}
            <Routes routes={hostRoutes} inUse={address} styles={styles} />
            <View style={styles.actions}>
              <Button
                label="All Macs"
                variant="secondary"
                size="small"
                fullWidth={false}
                onPress={() => router.push('/hosts')}
              />
              <Button
                label="Unpair"
                variant="danger"
                size="small"
                fullWidth={false}
                onPress={() => {
                  if (gatewayId === undefined) {
                    router.push('/hosts');
                    return;
                  }
                  Alert.alert(
                    'Unpair this Mac?',
                    `${name} is removed from this phone, with the device token it issued. The Mac keeps its own record until you revoke it there.`,
                    [
                      { text: 'Cancel', style: 'cancel' },
                      {
                        text: 'Unpair',
                        style: 'destructive',
                        onPress: () => {
                          void forgetHost(gatewayId).then(() => router.dismissTo('/'));
                        },
                      },
                    ],
                  );
                }}
              />
            </View>
          </>
        ) : (
          <>
            <Text style={styles.muted}>No Mac is connected on this phone.</Text>
            <View style={styles.actions}>
              <Button
                label={savedHosts.length > 0 ? 'Choose a Mac' : 'Pair a Mac'}
                variant="secondary"
                size="small"
                fullWidth={false}
                onPress={() => {
                  if (savedHosts.length > 0) {
                    router.push('/hosts');
                    return;
                  }
                  router.dismissAll();
                  router.push('/pair');
                }}
              />
            </View>
          </>
        )}
      </Card>

      <Card>
        <SectionLabel>App</SectionLabel>
        <Row label="App" value="RustCode" />
        <Row label="Version" value={Constants.expoConfig?.version ?? '0.1.0'} />
        <Row label="Remote protocol" value="1" />
        <Text style={styles.muted}>
          This phone remote-controls a Mac running RustCode. Every turn runs there, in the
          thread’s workspace.
        </Text>
      </Card>
    </Screen>
  );
}

/** The three defaults, as rows with an edit form that sends only what changed. */
function DefaultsForm({
  settings,
  canWrite,
  styles,
  onSaved,
}: {
  settings: SettingsResult;
  canWrite: boolean;
  styles: ReturnType<typeof createStyles>;
  onSaved: (settings: SettingsResult) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [harness, setHarness] = useState(settings.harness ?? '');
  const [model, setModel] = useState(settings.model ?? '');
  const [effort, setEffort] = useState(settings.effort ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const startEditing = () => {
    setHarness(settings.harness ?? '');
    setModel(settings.model ?? '');
    setEffort(settings.effort ?? '');
    setError(undefined);
    setEditing(true);
  };

  // Only the fields the user actually changed are sent: a field left out
  // keeps its current value on the Mac.
  const changes: HostSettings = {};
  if (harness.trim() !== (settings.harness ?? '')) changes.harness = harness.trim();
  if (model.trim() !== (settings.model ?? '')) changes.model = model.trim();
  if (effort.trim() !== (settings.effort ?? '')) changes.effort = effort.trim();
  const changed = Object.keys(changes).length > 0;

  const save = async () => {
    setSaving(true);
    setError(undefined);
    try {
      const saved = await connection.setSettings(changes);
      onSaved(saved);
      setEditing(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Text style={styles.muted}>
        Used for new threads started on the Mac. Only these three settings are visible from
        this phone.
      </Text>
      {editing ? (
        <View style={styles.form}>
          <TextField
            label="Harness"
            value={harness}
            onChangeText={setHarness}
            placeholder="codex"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!saving}
            hint="The harness id, as the Mac names it: codex, claude-code, gemini, opencode, pi."
          />
          <TextField
            label="Model"
            value={model}
            onChangeText={setModel}
            placeholder="gpt-5.5"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!saving}
            hint="Leave blank to keep the Mac’s current model."
          />
          <TextField
            label="Effort"
            value={effort}
            onChangeText={setEffort}
            placeholder="high"
            autoCapitalize="none"
            autoCorrect={false}
            editable={!saving}
            hint="For example low, medium or high. Leave blank to keep it."
          />
          {error !== undefined ? <Text style={styles.error}>{error}</Text> : null}
          <View style={styles.actions}>
            <Button
              label="Save"
              size="small"
              fullWidth={false}
              loading={saving}
              disabled={!changed}
              onPress={() => void save()}
            />
            <Button
              label="Cancel"
              variant="ghost"
              size="small"
              fullWidth={false}
              disabled={saving}
              onPress={() => setEditing(false)}
            />
          </View>
        </View>
      ) : (
        <>
          <Row label="Harness" value={settings.harness ?? 'The Mac’s choice'} />
          <Row label="Model" value={settings.model ?? 'The harness’s choice'} />
          <Row label="Effort" value={settings.effort ?? 'The harness’s choice'} />
          {canWrite ? (
            <View style={styles.actions}>
              <Button
                label="Change defaults"
                variant="secondary"
                size="small"
                fullWidth={false}
                onPress={startEditing}
              />
            </View>
          ) : (
            <Text style={styles.muted}>
              This Mac lets the app read its defaults but not change them.
            </Text>
          )}
        </>
      )}
    </>
  );
}

/** The routes the phone tries for this Mac, best first. */
function Routes({
  routes,
  inUse,
  styles,
}: {
  routes: readonly HostRoute[];
  inUse?: string;
  styles: ReturnType<typeof createStyles>;
}) {
  if (routes.length === 0) return null;
  return (
    <View style={styles.routes}>
      <SectionLabel>Routes</SectionLabel>
      {routes.map((route) => {
        const used = inUse === route.address;
        return (
          <View key={route.address} style={styles.routeRow}>
            <Text style={styles.routeKind}>{routeKindLabel(route.kind)}</Text>
            <Text
              style={[styles.routeAddress, used && styles.routeAddressInUse]}
              numberOfLines={1}>
              {routeAddressLabel(route.address)}
            </Text>
            {used ? <StatusPill label="In use" tone="accent" /> : null}
          </View>
        );
      })}
    </View>
  );
}


function createStyles(theme: Theme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    cardTitle: { ...typography.title3, color: colors.text, fontWeight: '600' },
    muted: { ...typography.callout, color: colors.textMuted },
    address: { ...typography.sub, color: colors.textFaint },
    error: { ...typography.sub, color: colors.danger },
    loadingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    actions: { flexDirection: 'row', gap: spacing.two, paddingTop: spacing.one },
    form: { gap: spacing.three },
    routes: { gap: spacing.half, paddingTop: spacing.one },
    routeRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    routeKind: { ...typography.caption, color: colors.textMuted, width: 52 },
    routeAddress: { ...typography.sub, color: colors.textFaint, flex: 1 },
    routeAddressInUse: { color: colors.text },
  });
}
