/**
 * Pairing, end to end: one `pair` handshake, then the host record it answered.
 *
 * The handshake is the connection manager's short-lived `pair()` socket, and
 * the result is written through `HostStore`, so the token goes to the secure
 * store and the screen reads only the non-secret summary. The running
 * connection is not touched: the caller starts one with the returned token.
 */
import type { PairedResult, PairingMethod } from '@/remote/protocol';
import type { HostStore } from '@/hosts/hosts';
import type { KeyValueStorage } from '@/hosts/storage';
import type { SavedHost } from '@/hosts/types';

import { mergeRelays, relayRoutesOf } from '@/hosts/routes';

import { promoteAddress } from './address';
import { getOrCreateInstallId } from './install';
import type { PairingInput } from './parse';

/** The one manager method pairing needs; the real manager satisfies it. */
export interface PairingHandshake {
  pair(input: {
    address: string;
    /** Tried in order when `address` does not open. */
    alternates?: string[];
    method: PairingMethod;
    secret: string;
    deviceName: string;
    installId?: string;
    /** The QR code's `sealed_key`: the pairing socket is sealed to it. */
    sealedKey?: string;
  }): Promise<PairedResult & { address?: string }>;
}

export interface PairHostOptions {
  /** The connection manager, or a fake of its `pair()`. */
  handshake: PairingHandshake;
  /** Where the paired host is persisted. */
  hosts: Pick<HostStore, 'save'>;
  /** Holds this install's id; the secure store in the app. */
  installStorage: KeyValueStorage;
  /** `deviceName()` in the app; fixed in tests. */
  deviceName: string;
  now?: () => number;
}

/** A host that answered `paired` without the fields a connection needs. */
export class PairingFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairingFailedError';
  }
}

/**
 * Pairs this device and stores the host. The token the host answered is sent
 * exactly once, in the returned record; it is never logged or shown.
 */
export async function pairHost(
  input: PairingInput,
  options: PairHostOptions,
): Promise<SavedHost> {
  const installId = await getOrCreateInstallId(options.installStorage);
  const paired = await options.handshake.pair({
    address: input.address,
    alternates: input.alternates,
    method: input.method,
    secret: input.secret,
    deviceName: options.deviceName,
    installId,
    ...(input.sealedKey ? { sealedKey: input.sealedKey } : {}),
  });
  // A host that took this device's key hands out no token: the key is the
  // credential from now on.
  const keyAuth = paired.keyRegistered === true;
  if (!paired.gatewayId || !paired.deviceId || (!paired.token && !keyAuth)) {
    throw new PairingFailedError('The Mac answered without a device token. Pair again.');
  }

  const at = options.now?.() ?? Date.now();
  // The address that answered is dialled first from now on; the others stay
  // as fallbacks for a network where it does not answer.
  const addresses = promoteAddress(
    { address: input.address, alternates: input.alternates },
    paired.address ?? input.address,
  );
  const hostName = paired.hostName ?? input.hostName;
  const relays = mergeRelays(input.relays, relayRoutesOf(paired.routes));
  const host: SavedHost = {
    gatewayId: paired.gatewayId,
    address: addresses.address,
    ...(addresses.alternates.length > 0 ? { alternates: addresses.alternates } : {}),
    deviceId: paired.deviceId,
    token: keyAuth ? '' : paired.token,
    name: hostName || addresses.address,
    hostName: hostName || undefined,
    deviceName: paired.deviceName || options.deviceName,
    pairedAt: at,
    lastUsedAt: at,
    expiresAt: paired.expiresAt,
    ...(input.sealedKey ? { sealedKey: input.sealedKey } : {}),
    ...(relays.length > 0 ? { relays } : {}),
    ...(keyAuth ? { keyAuth: true } : {}),
  };
  await options.hosts.save(host);
  return host;
}
