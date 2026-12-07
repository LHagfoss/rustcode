import type { HostRoute } from '@/remote/protocol';

/**
 * A host this device paired with, and what the screens may show of it.
 *
 * The device token is a secret: it is kept in the platform's secure store
 * (the Keychain on iOS) and never in the metadata record a screen reads. The
 * rest is a label and an address, safe to keep beside it.
 */

/** The label a host is shown under; the host's own name when it has one. */
export interface SavedHost {
  /** Stable identity of the host; stored credentials are keyed by it. */
  gatewayId: string;
  /** `host:port` to dial first; always the first entry of `routes`. */
  address: string;
  /**
   * Every address of this Mac, in the order the app tries them: from the
   * pairing QR code and its fallbacks, a Bonjour record, and the routes the
   * host reports after each handshake. `address` is the first entry.
   */
  routes?: HostRoute[];
  /**
   * The routes after `address`, kept readable for records written before
   * `routes` existed (and for older builds reading a newer record).
   */
  alternates?: string[];
  /** The identity the host assigned to this phone. */
  deviceId: string;
  /**
   * The device token, shown once by `paired`; only ever in the secure store.
   * Empty once the host took this device's key (`keyAuth`): the host keeps no
   * token for it from then on.
   */
  token: string;
  /** Display name: the host's `host_name`, else the address. */
  name: string;
  hostName?: string;
  /** The device name the host stored (it may have trimmed or cut it). */
  deviceName?: string;
  /** Epoch milliseconds of the pairing. */
  pairedAt: number;
  /** Epoch milliseconds of the last successful connection. */
  lastUsedAt?: number;
  /** When the host stops accepting this pairing, RFC 3339; unknown if absent. */
  expiresAt?: string;
  /**
   * The gateway's `sealed_key` from the pairing QR code (unpadded base64url
   * X25519 public key, not a secret): every connection to this host is sealed
   * to it. Absent for a host paired without one, which stays plain.
   */
  sealedKey?: string;
  /**
   * Relays the host is registered with, `rustcode-relay://host:port`, from
   * the QR code and the handshake's `relay` routes. Dialled after every
   * direct route, and only for a host with a `sealedKey`.
   */
  relays?: string[];
  /**
   * The host stored this install's public key (`key_registered`): it signs in
   * with the device key, and its token no longer works.
   */
  keyAuth?: boolean;
  /**
   * The host refused the token (`revoked` / `unauthorized`), or the pairing
   * was rejected: connecting cannot work until the device pairs again.
   */
  needsPairing?: boolean;
}

/** Everything about a saved host except its token. */
export type HostSummary = Omit<SavedHost, 'token'>;

export function summaryOf(host: SavedHost): HostSummary {
  const { token: _token, ...summary } = host;
  return summary;
}

/** Whether a stored record has the fields a connection needs. */
export function isSavedHost(value: unknown): value is SavedHost {
  if (typeof value !== 'object' || value === null) return false;
  const host = value as Record<string, unknown>;
  return (
    typeof host.gatewayId === 'string' &&
    host.gatewayId.length > 0 &&
    typeof host.address === 'string' &&
    host.address.length > 0 &&
    typeof host.deviceId === 'string' &&
    host.deviceId.length > 0 &&
    typeof host.token === 'string' &&
    (host.token.length > 0 || host.keyAuth === true) &&
    typeof host.name === 'string'
  );
}

/** A stored record without its token, as the index file keeps it. */
export function isHostSummary(value: unknown): value is HostSummary {
  if (typeof value !== 'object' || value === null) return false;
  const host = value as Record<string, unknown>;
  return (
    typeof host.gatewayId === 'string' &&
    host.gatewayId.length > 0 &&
    typeof host.address === 'string' &&
    host.address.length > 0 &&
    typeof host.deviceId === 'string' &&
    host.deviceId.length > 0 &&
    typeof host.name === 'string' &&
    typeof host.pairedAt === 'number'
  );
}
