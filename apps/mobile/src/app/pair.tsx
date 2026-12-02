/**
 * Pairing, as a first run: what to do on the Mac, then one press to scan.
 *
 * The Mac's `/remote` (or Settings › Remote access) prints a QR code and an
 * eight-digit code. Scanning is the path the screen offers first, because it
 * carries a one-time credential and needs nothing typed; entering the address
 * and code by hand is the fallback, and it only appears when asked for. Either
 * way the host answers once with a device token, which is stored in the
 * Keychain and never shown again.
 */
import { useCameraPermissions, CameraView } from 'expo-camera';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Linking, StyleSheet, Text, View } from 'react-native';

import { connectDiscoveredHost, pairWithHost, useHosts } from '@/connection/app-connection';
import { canBrowse, useDiscoveredMacs } from '@/discovery/browser';
import type { DiscoveredMac } from '@/discovery/records';
import {
  candidateAddresses,
  formatPairingCode,
  isCompletePairingCode,
  parseManualPairing,
  parsePairingQr,
  type PairingInput,
} from '@/pairing';
import {
  NETWORK_HINT,
  PAIRING_STEPS,
  pairingHint,
  type PairingHint,
} from '@/features/pairing/onboarding';
import { useTheme } from '@/theme/use-theme';
import type { Theme } from '@/theme/tokens';
import { Button, Card, Screen, StatusPill, Steps, TextField, Tap } from '@/ui';

export default function PairScreen() {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const router = useRouter();
  const params = useLocalSearchParams<{ address?: string }>();
  const initialAddress = typeof params.address === 'string' ? params.address : '';

  const [address, setAddress] = useState(initialAddress);
  const [code, setCode] = useState('');
  const [failure, setFailure] = useState<PairingHint | undefined>();
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  /** The typed address and code, revealed only when the user asks for them. */
  const [manual, setManual] = useState(initialAddress !== '');
  /** Guards against the scanner firing twice while a pairing is in flight. */
  const pairing = useRef(false);
  /** The Mac picked from the network list, whose other addresses back up the typed one. */
  const [picked, setPicked] = useState<DiscoveredMac | undefined>();
  /** Whether this build can browse for Macs; Expo Go cannot. */
  const [browsing] = useState(canBrowse);
  const macs = useDiscoveredMacs(browsing);
  const savedHosts = useHosts((state) => state.hosts);
  const pairedIds = useMemo(
    () =>
      new Set(
        savedHosts.filter((host) => !host.needsPairing).map((host) => host.gatewayId),
      ),
    [savedHosts],
  );

  const pair = useCallback(
    async (input: PairingInput) => {
      if (pairing.current) return;
      pairing.current = true;
      setBusy(true);
      setFailure(undefined);
      setScanning(false);
      try {
        await pairWithHost(input);
        router.replace('/');
      } catch (error) {
        setFailure(pairingHint(error));
        setBusy(false);
        pairing.current = false;
      }
    },
    [router],
  );

  const submitManual = useCallback(() => {
    try {
      // The picked Mac's other addresses are fallbacks only while the field
      // still holds the address it filled in.
      const typed = candidateAddresses(address)[0];
      const alternates =
        picked && typed === picked.addresses[0] ? picked.addresses.slice(1) : undefined;
      const input = parseManualPairing({ address, code, alternates });
      void pair(input);
    } catch (error) {
      setFailure(pairingHint(error));
    }
  }, [address, code, pair, picked]);

  /** A paired Mac connects; another one fills in the address for its code. */
  const pickMac = useCallback(
    async (mac: DiscoveredMac) => {
      setFailure(undefined);
      if (mac.gatewayId && pairedIds.has(mac.gatewayId)) {
        const host = await connectDiscoveredHost(mac.gatewayId, mac.addresses).catch(
          () => undefined,
        );
        if (host) {
          router.replace('/');
          return;
        }
      }
      setPicked(mac);
      setAddress(mac.addresses[0] ?? '');
      setManual(true);
      setScanning(false);
    },
    [pairedIds, router],
  );

  const onScanned = useCallback(
    (data: string) => {
      if (pairing.current) return;
      try {
        const input = parsePairingQr(data);
        void pair(input);
      } catch (error) {
        setFailure(pairingHint(error));
        setScanning(false);
      }
    },
    [pair],
  );

  const startScanning = useCallback(() => {
    setFailure(undefined);
    setScanning(true);
  }, []);

  /** Try the same input again: resubmits the form when the fields are showing. */
  const retryFailure = useCallback(() => {
    setFailure(undefined);
    if (manual) submitManual();
    else startScanning();
  }, [manual, submitManual, startScanning]);

  /** A used or expired code is only replaced by a fresh one on the Mac. */
  const scanNewCode = useCallback(() => {
    setFailure(undefined);
    setManual(false);
    startScanning();
  }, [startScanning]);

  const canSubmit = isCompletePairingCode(code) && address.trim().length > 0 && !busy;

  return (
    <Screen
      title="Connect to your Mac"
      subtitle="RustCode runs on the Mac; this phone is its remote. Pair once, and every thread the Mac shares appears here.">
      <Card>
        <Steps steps={PAIRING_STEPS} />
      </Card>

      <Card>
        {scanning ? (
          <QrScanner onScanned={onScanned} onCancel={() => setScanning(false)} />
        ) : (
          <>
            <Button
              label="Scan QR code"
              onPress={startScanning}
              loading={busy}
              accessibilityLabel="Scan the pairing QR code with the camera"
            />
            <Button
              label={manual ? 'Hide the code fields' : 'Enter code manually'}
              variant="ghost"
              size="small"
              fullWidth={false}
              disabled={busy}
              onPress={() => {
                setManual((open) => !open);
                setFailure(undefined);
              }}
            />
            <Text style={styles.footnote}>
              {manual
                ? 'Type the address and code the Mac prints under its QR code.'
                : 'Scanning is quickest: the QR code carries a one-time credential, so nothing has to be typed.'}
            </Text>
          </>
        )}
      </Card>

      {browsing && !scanning ? (
        <Card>
          <View style={styles.foundHeader}>
            <Text style={styles.sectionTitle}>Macs on this network</Text>
            {macs.length > 0 ? (
              <Text style={styles.foundCount}>{macs.length}</Text>
            ) : null}
          </View>
          {macs.length === 0 ? (
            <View style={styles.foundBody}>
              <View style={styles.searching}>
                <ActivityIndicator size="small" color={theme.colors.textMuted} />
                <Text style={styles.hint}>Searching…</Text>
              </View>
              <Text style={styles.searchHint}>
                A Mac appears here once it has remote access on and both devices are on the
                same Wi‑Fi or NetBird network. Typing its address always works too.
              </Text>
            </View>
          ) : (
            <View style={styles.foundBody}>
              {macs.map((mac) => {
                const paired = mac.gatewayId !== undefined && pairedIds.has(mac.gatewayId);
                return (
                  <Tap
                    key={mac.key}
                    disabled={busy}
                    onPress={() => void pickMac(mac)}
                    accessibilityRole="button"
                    accessibilityLabel={
                      paired ? `Connect to ${mac.name}` : `Pair with ${mac.name} using its code`
                    }
                    style={({ pressed }) => [styles.mac, pressed && styles.macPressed]}>
                    <View style={styles.macText}>
                      <Text style={styles.macName} numberOfLines={1}>
                        {mac.name}
                      </Text>
                      <Text style={styles.macAddress} numberOfLines={1}>
                        {mac.addresses[0]}
                      </Text>
                    </View>
                    <StatusPill
                      label={paired ? 'Paired' : 'Pair'}
                      tone={paired ? 'ok' : 'neutral'}
                    />
                  </Tap>
                );
              })}
            </View>
          )}
        </Card>
      ) : null}

      {!browsing && !scanning ? (
        <Text style={styles.footnote}>
          This build cannot browse the network for Macs; scan the QR code or type the
          address shown there.
        </Text>
      ) : null}

      {failure ? (
        <Card>
          <Text style={styles.error}>{failure.message}</Text>
          {failure.hint ? <Text style={styles.hint}>{failure.hint}</Text> : null}
          {failure.action !== 'none' ? (
            <Button
              label={failure.action === 'scan' ? 'Scan a new code' : 'Try again'}
              variant="secondary"
              size="small"
              fullWidth={false}
              onPress={failure.action === 'scan' ? scanNewCode : retryFailure}
            />
          ) : null}
        </Card>
      ) : null}

      {manual ? (
        <Card>
          <TextField
            label="Address"
            value={address}
            onChangeText={setAddress}
            placeholder="100.92.13.44:17879"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            textContentType="URL"
            editable={!busy}
            hint={
              picked && candidateAddresses(address)[0] === picked.addresses[0]
                ? `Found on this network: ${picked.name}. Enter the code the Mac shows.`
                : 'The address the Mac prints, with its port.'
            }
          />
          <TextField
            label="Pairing code"
            value={code}
            onChangeText={(next) => setCode(formatPairingCode(next))}
            placeholder="4821-9034"
            keyboardType="number-pad"
            textContentType="oneTimeCode"
            maxLength={9}
            editable={!busy}
            hint="The eight digits shown below the QR code."
          />
          <Button
            label="Pair"
            onPress={submitManual}
            loading={busy}
            disabled={!canSubmit}
          />
        </Card>
      ) : null}

      <Text style={styles.footnote}>{NETWORK_HINT}</Text>
    </Screen>
  );
}

/**
 * The camera viewfinder. Permission is asked when the view appears, because
 * the user reached it by pressing "Scan QR code"; a permanent refusal offers
 * the system settings instead of asking again (iOS will not ask twice).
 */
function QrScanner({
  onScanned,
  onCancel,
}: {
  onScanned: (data: string) => void;
  onCancel: () => void;
}) {
  const theme = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const [permission, requestPermission] = useCameraPermissions();
  const asked = useRef(false);

  useEffect(() => {
    if (asked.current || !permission || permission.granted) return;
    if (!permission.canAskAgain) return;
    asked.current = true;
    void requestPermission();
  }, [permission, requestPermission]);

  if (!permission) {
    return (
      <View style={styles.scannerPlaceholder}>
        <ActivityIndicator color={theme.colors.textMuted} />
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View style={styles.scannerMessage}>
        <Text style={styles.scannerTitle}>Camera access is off</Text>
        <Text style={styles.scannerBody}>
          {permission.canAskAgain
            ? 'Allow the camera to scan the pairing code.'
            : 'Turn the camera on for RustCode in Settings, then come back.'}
        </Text>
        {permission.canAskAgain ? (
          <Button label="Allow camera" onPress={() => void requestPermission()} />
        ) : (
          <Button label="Open Settings" onPress={() => void Linking.openSettings()} />
        )}
        <Button label="Enter the code instead" variant="ghost" onPress={onCancel} />
      </View>
    );
  }

  return (
    <View style={styles.scanner}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={({ data }) => {
          if (typeof data === 'string' && data.length > 0) onScanned(data);
        }}
      />
      <View pointerEvents="none" style={styles.reticle} />
      <Text style={styles.scannerCaption}>Point the camera at the QR code on the Mac</Text>
      <Button
        label="Cancel"
        variant="secondary"
        size="small"
        fullWidth={false}
        style={styles.scannerCancel}
        onPress={onCancel}
      />
    </View>
  );
}

function createStyles(theme: Theme) {
  const { colors, radii, spacing, typography } = theme;
  return StyleSheet.create({
    error: { ...typography.callout, color: colors.danger },
    hint: { ...typography.sub, color: colors.textMuted },
    footnote: { ...typography.caption, color: colors.textFaint, lineHeight: 16 },
    sectionTitle: { ...typography.callout, color: colors.text, fontWeight: '600' },
    searching: { flexDirection: 'row', alignItems: 'center', gap: spacing.two },
    foundHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.two,
    },
    foundCount: { ...typography.caption, color: colors.textFaint },
    foundBody: { gap: spacing.two },
    searchHint: { ...typography.sub, color: colors.textFaint, lineHeight: 17 },
    mac: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.two,
      paddingVertical: spacing.two,
      paddingHorizontal: spacing.two,
      borderRadius: radii.lg,
      backgroundColor: colors.surface,
    },
    macPressed: { opacity: 0.7 },
    macText: { flex: 1, gap: spacing.half },
    macName: { ...typography.body, color: colors.text, fontWeight: '500' },
    macAddress: { ...typography.caption, color: colors.textMuted },
    scanner: {
      aspectRatio: 1,
      width: '100%',
      borderRadius: radii.xl,
      overflow: 'hidden',
      backgroundColor: colors.codeBg,
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.three,
      padding: spacing.three,
    },
    reticle: {
      position: 'absolute',
      width: '62%',
      height: '62%',
      borderRadius: radii.xl,
      borderWidth: 2,
      borderColor: colors.text,
    },
    scannerCaption: {
      ...typography.sub,
      color: colors.text,
      textAlign: 'center',
      backgroundColor: colors.bg,
      paddingHorizontal: spacing.two,
      paddingVertical: spacing.one,
      borderRadius: radii.full,
      overflow: 'hidden',
    },
    scannerCancel: { alignSelf: 'center' },
    scannerPlaceholder: {
      aspectRatio: 1,
      width: '100%',
      alignItems: 'center',
      justifyContent: 'center',
    },
    scannerMessage: { gap: spacing.two, paddingVertical: spacing.two },
    scannerTitle: { ...typography.title3, color: colors.text, fontWeight: '600' },
    scannerBody: { ...typography.callout, color: colors.textMuted },
  });
}
