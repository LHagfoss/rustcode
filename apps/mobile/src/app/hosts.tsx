/**
 * The Macs this phone has paired with: which one it is talking to, which can
 * connect, and which needs pairing again.
 *
 * A host whose token the gateway refused (`revoked`, `unauthorized`) stays in
 * the list but cannot be connected: the row says so and offers "Pair again",
 * carrying the address to the pairing screen so nothing has to be retyped.
 */
import { useRouter } from 'expo-router';
import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, View } from 'react-native';

import {
  connectDiscoveredHost,
  connectSavedHost,
  forgetHost,
  useConnection,
  useHosts,
} from '@/connection/app-connection';
import { canBrowse, useDiscoveredMacs } from '@/discovery/browser';
import type { DiscoveredMac } from '@/discovery/records';
import { hostBadge, hostStatus, type HostStatus } from '@/features/hosts/host-status';
import { useNow } from '@/features/thread-list/use-now';
import type { HostSummary } from '@/hosts/types';
import { routesFrom } from '@/hosts/routes';
import {
  routeAddressLabel,
  routeKindLabel,
  routesWithRelays,
} from '@/features/hosts/route-view';
import type { HostRoute } from '@/remote/protocol';
import { pairingErrorMessage } from '@/pairing';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button, Card, Screen, SectionLabel, StatusPill, Tap } from '@/ui';

export default function HostsScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const router = useRouter();
  const now = useNow();
  const hosts = useHosts((state) => state.hosts);
  const loaded = useHosts((state) => state.loaded);
  const phase = useConnection((state) => state.phase);
  const currentGatewayId = useConnection((state) => state.gatewayId);
  const currentAddress = useConnection((state) => state.address);
  const [busyGatewayId, setBusyGatewayId] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  // The Macs the network shows right now, so a saved one can be reached at an
  // address that changed and a new one can be paired without typing anything.
  const [discovering] = useState(canBrowse);
  const macs = useDiscoveredMacs(discovering);

  const connect = useCallback(async (host: HostSummary) => {
    const status = hostStatus(
      host,
      { phase, gatewayId: currentGatewayId, address: currentAddress },
      Date.now(),
    );
    if (status === 'needs-pairing' || status === 'expired') {
      router.dismissAll();
      router.push({ pathname: '/pair', params: { address: host.address } });
      return;
    }
    setError(undefined);
    setBusyGatewayId(host.gatewayId);
    try {
      await connectSavedHost(host.gatewayId);
    } catch (failure) {
      setError(pairingErrorMessage(failure));
    } finally {
      setBusyGatewayId(undefined);
    }
  }, [router, phase, currentGatewayId, currentAddress]);

  /** A Mac seen on the network: connect when it is paired, otherwise pair it. */
  const pickMac = useCallback(
    async (mac: DiscoveredMac) => {
      setError(undefined);
      const saved = hosts.find((host) => host.gatewayId === mac.gatewayId);
      if (!saved) {
        router.dismissAll();
        router.push({ pathname: '/pair', params: { address: mac.addresses[0] ?? '' } });
        return;
      }
      if (saved.needsPairing) {
        router.dismissAll();
        router.push({ pathname: '/pair', params: { address: mac.addresses[0] ?? '' } });
        return;
      }
      if (!mac.gatewayId) return;
      setBusyGatewayId(mac.gatewayId);
      try {
        await connectDiscoveredHost(mac.gatewayId, mac.addresses);
        router.dismissTo('/');
      } catch (failure) {
        setError(pairingErrorMessage(failure));
      } finally {
        setBusyGatewayId(undefined);
      }
    },
    [hosts, router],
  );

  const forget = useCallback((host: HostSummary) => {
    Alert.alert(
      'Forget this Mac?',
      `${host.name} is removed from this phone, with the device token it issued. The Mac keeps its own record until you revoke it there.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Forget',
          style: 'destructive',
          onPress: () => {
            setError(undefined);
            void forgetHost(host.gatewayId).catch((failure) =>
              setError(pairingErrorMessage(failure)),
            );
          },
        },
      ],
    );
  }, []);

  return (
    <Screen
      sheet
      title="Macs"
      subtitle="One connection at a time; connecting to a Mac replaces the current one.">
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {loaded && hosts.length === 0 ? (
        <Card>
          <Text style={styles.emptyTitle}>No Macs paired</Text>
          <Text style={styles.muted}>
            Run /remote in a RustCode terminal on the Mac, then pair with its QR code or the
            eight-digit code.
          </Text>
        </Card>
      ) : null}

      {hosts.map((host) => {
        const status = hostStatus(
          host,
          { phase, gatewayId: currentGatewayId, address: currentAddress },
          now,
        );
        const badge = hostBadge(status);
        const needsPairing = status === 'needs-pairing' || status === 'expired';
        return (
          <Card key={host.gatewayId}>
            <View style={styles.headerRow}>
              <View style={styles.headerText}>
                <Text style={styles.name} numberOfLines={1}>
                  {host.name}
                </Text>
                <Text style={styles.address} numberOfLines={1}>
                  {host.address}
                </Text>
              </View>
              {badge ? <StatusPill label={badge.label} tone={badge.tone} /> : null}
            </View>

            <Text style={styles.muted}>{hostDescription(host, status)}</Text>

            <HostRoutes
              routes={routesWithRelays(
                host.routes ?? routesFrom(host.address, host.alternates),
                host.relays,
              )}
              currentAddress={
                currentGatewayId === host.gatewayId ? currentAddress : undefined
              }
              styles={styles}
            />

            <View style={styles.actions}>
              <Button
                label={needsPairing ? 'Pair again' : status === 'connected' ? 'Reconnect' : 'Connect'}
                size="small"
                fullWidth={false}
                variant={needsPairing ? 'secondary' : 'primary'}
                loading={busyGatewayId === host.gatewayId}
                disabled={busyGatewayId !== undefined && busyGatewayId !== host.gatewayId}
                onPress={() => void connect(host)}
              />
              <Button
                label="Forget"
                size="small"
                fullWidth={false}
                variant="ghost"
                onPress={() => forget(host)}
              />
            </View>
          </Card>
        );
      })}

      {discovering ? (
        <Card>
          <View style={styles.headerRow}>
            <SectionLabel>Found on this network</SectionLabel>
            {macs.length > 0 ? <Text style={styles.count}>{macs.length}</Text> : null}
          </View>
          {macs.length === 0 ? (
            <View style={styles.searching}>
              <ActivityIndicator size="small" color={theme.colors.textMuted} />
              <Text style={styles.muted}>Searching…</Text>
            </View>
          ) : (
            macs.map((mac) => {
              const saved = hosts.find((host) => host.gatewayId === mac.gatewayId);
              const reachable = saved !== undefined && !saved.needsPairing;
              return (
                <Tap
                  key={mac.key}
                  disabled={busyGatewayId !== undefined}
                  onPress={() => void pickMac(mac)}
                  accessibilityRole="button"
                  accessibilityLabel={
                    reachable ? `Connect to ${mac.name}` : `Pair with ${mac.name}`
                  }
                  style={({ pressed }) => [styles.mac, pressed && styles.pressed]}>
                  <View style={styles.headerText}>
                    <Text style={styles.name} numberOfLines={1}>
                      {mac.name}
                    </Text>
                    <Text style={styles.address} numberOfLines={1}>
                      {mac.addresses[0]}
                    </Text>
                  </View>
                  <StatusPill
                    label={reachable ? 'Connect' : 'Pair'}
                    tone={reachable ? 'ok' : 'neutral'}
                  />
                </Tap>
              );
            })
          )}
        </Card>
      ) : null}

      <Button
        label="Pair another Mac"
        variant={hosts.length === 0 ? 'primary' : 'secondary'}
        onPress={() => {
          router.dismissAll();
          router.push('/pair');
        }}
      />
    </Screen>
  );
}

/** The line under the host's name: why it cannot connect, or when it last did. */
/** One route of a host's card: kind, address, and whether it is the one in use. */
function HostRoutes({
  routes,
  currentAddress,
  styles,
}: {
  routes: HostRoute[];
  currentAddress?: string;
  styles: ReturnType<typeof createStyles>;
}) {
  if (routes.length === 0) return null;
  return (
    <View style={styles.routes}>
      <SectionLabel>Routes</SectionLabel>
      {routes.map((route) => {
        const inUse = currentAddress === route.address;
        return (
          <View key={route.address} style={styles.routeRow}>
            <Text style={styles.routeKind}>{routeKindLabel(route.kind)}</Text>
            <Text
              style={[styles.routeAddress, inUse && styles.routeAddressInUse]}
              numberOfLines={1}>
              {routeAddressLabel(route.address)}
            </Text>
            {inUse ? <StatusPill label="In use" tone="accent" /> : null}
          </View>
        );
      })}
    </View>
  );
}


function hostDescription(host: HostSummary, status: HostStatus): string {
  switch (status) {
    case 'needs-pairing':
      return 'The Mac no longer accepts this device’s token. Pair it again with a fresh code.';
    case 'expired':
      return `The pairing ended ${shortDate(host.expiresAt ?? '')}. Pair it again with a fresh code.`;
    default:
      return `Last used ${lastUsedLabel(host)}${host.expiresAt ? ` · pairing ends ${shortDate(host.expiresAt)}` : ''}`;
  }
}

function lastUsedLabel(host: HostSummary): string {
  const at = host.lastUsedAt ?? host.pairedAt;
  if (!at) return 'never';
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} d ago`;
  return shortDate(new Date(at).toISOString());
}

/** `2026-08-22T09:15:00Z` → `2026-08-22`; anything unparseable is shown as-is. */
function shortDate(value: string): string {
  const match = /^\d{4}-\d{2}-\d{2}/.exec(value);
  return match ? match[0] : value;
}

function createStyles(theme: Theme) {
  const { colors, spacing, typography } = theme;
  return StyleSheet.create({
    headerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: spacing.two,
    },
    headerText: { flex: 1, gap: 2 },
    name: { ...typography.title3, color: colors.text, fontWeight: '600' },
    address: { ...typography.sub, color: colors.textMuted },
    muted: { ...typography.callout, color: colors.textMuted },
    emptyTitle: { ...typography.title3, color: colors.text, fontWeight: '600' },
    error: { ...typography.callout, color: colors.danger },
    routes: { gap: spacing.half, marginTop: spacing.one },
    routeRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    routeKind: { ...typography.caption, color: colors.textMuted, width: 52 },
    routeAddress: { ...typography.sub, color: colors.textFaint, flex: 1 },
    routeAddressInUse: { color: colors.text },
    actions: { flexDirection: 'row', gap: spacing.two, marginTop: spacing.one },
    count: { ...typography.caption, color: colors.textFaint },
    searching: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    mac: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      paddingVertical: spacing.two,
      paddingHorizontal: spacing.two,
      borderRadius: theme.radii.lg,
      backgroundColor: colors.surface2,
    },
    pressed: { opacity: 0.7 },
  });
}
