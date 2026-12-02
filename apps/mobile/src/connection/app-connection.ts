/**
 * The app's one connection manager, its saved hosts, and the hooks the screens
 * use to read them.
 *
 * One manager per app: a phone talks to one host at a time, and connecting to
 * another one replaces the first. Pairing a host and connecting to a saved one
 * both live here, so the screens never touch storage or the handshake.
 */
import { useEffect } from 'react';
import { AppState } from 'react-native';
import { useStore } from 'zustand';

import { refusedGatewayId } from '@/features/hosts/host-status';
import { expoHostsStorage, secureStorage } from '@/hosts/expo-storage';
import { HostStore, type HostsState } from '@/hosts/hosts';
import type { SavedHost } from '@/hosts/types';
import { deviceName } from '@/pairing/device';
import { deviceKeyLoader } from '@/pairing/device-key';
import { pairHost } from '@/pairing/pair';
import type { PairingInput } from '@/pairing/parse';
import { SEALED_REFUSED } from '@/remote/client';
import { hostFromEnvironment } from './config';
import { ConnectionManager, type HostCredentials } from './manager';
import type { ConnectionState } from './store';

/**
 * One device key for this install, in the secure store: it signs the phone in
 * to a host that took it, and proves the phone to a relay.
 */
export const connection = new ConnectionManager({ deviceKey: deviceKeyLoader(secureStorage) });

/** The paired hosts, in the secure store and the ordinary one beside it. */
export const hosts = new HostStore(expoHostsStorage);

/**
 * The gateway this app last dialled. `unauthorized` arrives before the store
 * has an identity for the host, so this is what a refused token is filed under.
 */
let dialledGatewayId: string | undefined;

/** Subscribes to one slice of the connection state. */
export function useConnection<T>(selector: (state: ConnectionState) => T): T {
  return useStore(connection.store, selector);
}

/** Subscribes to one slice of the saved hosts. */
export function useHosts<T>(selector: (state: HostsState) => T): T {
  return useStore(hosts.store, selector);
}

/** What the manager needs to dial a saved host. */
export function credentialsFor(host: SavedHost): HostCredentials {
  return {
    address: host.address,
    alternates: host.alternates,
    routes: host.routes,
    deviceId: host.deviceId,
    token: host.token,
    gatewayId: host.gatewayId,
    hostName: host.hostName ?? host.name,
    ...(host.sealedKey ? { sealedKey: host.sealedKey } : {}),
    ...(host.relays && host.relays.length > 0 ? { relays: host.relays } : {}),
    ...(host.keyAuth ? { keyAuth: true } : {}),
  };
}

/** Connects to a saved host and remembers it as the most recently used one. */
export function connectToHost(host: SavedHost): void {
  dialledGatewayId = host.gatewayId;
  connection.start(credentialsFor(host));
  void hosts.markUsed(host.gatewayId);
}

/** Connects to a host from the list, reading its token from storage. */
export async function connectSavedHost(gatewayId: string): Promise<SavedHost> {
  const host = await hosts.get(gatewayId);
  if (!host) {
    throw new Error('that host is no longer saved: pair it again');
  }
  connectToHost(host);
  return host;
}

/**
 * Connects to a Mac found on the network that this phone already paired with,
 * keeping the addresses it was seen at as fallbacks. Answers `undefined` when
 * the Mac is not paired (or must pair again): the caller offers pairing.
 */
export async function connectDiscoveredHost(
  gatewayId: string,
  addresses: readonly string[],
): Promise<SavedHost | undefined> {
  const state = connection.store.getState();
  await hosts.addAddresses(gatewayId, addresses);
  const host = await hosts.get(gatewayId);
  if (!host || host.needsPairing) return undefined;
  if (state.phase === 'ready' && state.gatewayId === gatewayId) return host;
  connectToHost(host);
  return host;
}

/**
 * Pairs a host and then connects to it. Storage and the handshake are wired
 * here; the pairing screen only supplies what the user typed or scanned.
 */
export async function pairWithHost(input: PairingInput): Promise<SavedHost> {
  const host = await pairHost(input, {
    handshake: connection,
    hosts,
    installStorage: expoHostsStorage.secrets,
    deviceName: deviceName(),
  });
  connectToHost(host);
  return host;
}

/** Forgets a host and its token, stopping the connection if it was that one. */
export async function forgetHost(gatewayId: string): Promise<void> {
  const state = connection.store.getState();
  await hosts.forget(gatewayId);
  if (state.gatewayId === gatewayId || dialledGatewayId === gatewayId) {
    connection.stop();
    dialledGatewayId = undefined;
  }
}

/** Error codes after which only pairing again can help. */
const PAIRING_FAILURES = new Set(['revoked', 'unauthorized', SEALED_REFUSED]);

/**
 * Loads the saved hosts once and connects to the last one used, or to the host
 * an `EXPO_PUBLIC_*` build names. Also files a refused token with its host, so
 * the hosts screen can say "pair again" instead of retrying forever.
 *
 * Mounted by the root layout, so it runs whichever screen opened first.
 */
export function useBootstrapConnection(): void {
  useEffect(() => {
    const unsubscribe = connection.store.subscribe((state, previous) => {
      if (state.phase === previous.phase) return;
      if (state.phase === 'ready' && state.gatewayId) {
        // The address that answered is dialled first on the next launch, and
        // every route the host reported is kept for the next network.
        const gatewayId = state.gatewayId;
        const address = state.address;
        const routes = state.routes;
        const relays = state.relays;
        const keyAuth = state.keyAuth === true;
        void (async () => {
          // The key first: once the host took it, the token is refused, so
          // the record must say "sign in by key" before anything else.
          if (keyAuth) await hosts.markKeyRegistered(gatewayId);
          await hosts.markUsed(gatewayId, address);
          if (routes && routes.length > 0) await hosts.addRoutes(gatewayId, routes);
          if (relays && relays.length > 0) await hosts.addRelays(gatewayId, relays);
        })();
        return;
      }
      if (state.phase !== 'failed') return;
      const code = state.failure?.code;
      if (code === undefined || !PAIRING_FAILURES.has(code)) return;
      // The Mac the app dialled is the one whose token was refused: the store
      // may still carry the identity of the host that answered before it.
      const gatewayId = refusedGatewayId(state, dialledGatewayId);
      if (gatewayId) void hosts.markNeedsPairing(gatewayId);
    });

    let cancelled = false;
    // Coming back to the foreground means the list may have moved on while the
    // app was suspended: ask for it again, and read the tail of the thread on
    // screen when no turn is streaming into it. A connection that gave up
    // while the app was away is tried once more.
    const foreground = AppState.addEventListener('change', (next) => {
      if (next !== 'active') return;
      const state = connection.store.getState();
      if (state.phase === 'ready') {
        // An earlier route may answer again after the network came back.
        void connection.reprobeRoutes().catch(() => undefined);
        void connection.refreshThreads().catch(() => undefined);
        void connection.refreshSavedThreads().catch(() => undefined);
        const attached = state.attached;
        if (attached && !attached.live) {
          void connection.refreshTail(attached.threadId).catch(() => undefined);
        }
        return;
      }
      if (state.phase === 'failed' || state.phase === 'idle') connection.retry();
    });

    void (async () => {
      await hosts.load();
      if (cancelled) return;
      const last = await hosts.lastUsed();
      if (cancelled) return;
      // A host whose token was refused is left alone; the screen offers pairing.
      if (last && !last.needsPairing) {
        connectToHost(last);
        return;
      }
      const fromEnvironment = hostFromEnvironment();
      if (fromEnvironment) {
        dialledGatewayId = fromEnvironment.gatewayId;
        connection.start(fromEnvironment);
      }
    })();

    return () => {
      cancelled = true;
      foreground.remove();
      unsubscribe();
    };
  }, []);
}

export type { ConnectionState };
export { ConnectionManager };
