/**
 * This install's device key, kept in the secure store.
 *
 * One Ed25519 key pair per install, shared by every host this phone pairs
 * with, like the install id beside it: a host knows the device by its public
 * key, and a relay lets through the keys its hosts list. The secret is
 * written to the secure store (the Keychain on iOS) before its public key is
 * ever sent, so a host can never hold a key this phone has lost.
 *
 * Forgetting a host leaves the key: other hosts still know it.
 */
import type { KeyValueStorage } from '@/hosts/storage';
import {
  type DeviceKey,
  decodeDeviceKeySecret,
  deviceKeyFromSecret,
  encodeDeviceKeySecret,
  generateDeviceKeySecret,
} from '@/remote/device-key';
import type { RandomBytes } from '@/remote/noise';

export const DEVICE_KEY_STORAGE_KEY = 'rustcode.device-key.v1';

/**
 * Reads the stored key, or makes and stores one. Throws when a new key cannot
 * be stored: a key the phone cannot keep must not be registered anywhere.
 */
export async function getOrCreateDeviceKey(
  storage: KeyValueStorage,
  random?: RandomBytes,
): Promise<DeviceKey> {
  const stored = await storage.getItem(DEVICE_KEY_STORAGE_KEY);
  const secret = stored ? decodeDeviceKeySecret(stored) : undefined;
  if (secret) return deviceKeyFromSecret(secret);
  const created = generateDeviceKeySecret(random);
  await storage.setItem(DEVICE_KEY_STORAGE_KEY, encodeDeviceKeySecret(created));
  // Read back, so a store that dropped the write is noticed before the public
  // key goes out.
  const kept = await storage.getItem(DEVICE_KEY_STORAGE_KEY);
  if (kept !== encodeDeviceKeySecret(created)) {
    throw new Error('the device key could not be stored');
  }
  return deviceKeyFromSecret(created);
}

/**
 * A loader that reads (or makes) the key once and answers the same key after
 * that. A failed load is not cached, so the next connection tries again.
 */
export function deviceKeyLoader(
  storage: KeyValueStorage,
  random?: RandomBytes,
): () => Promise<DeviceKey> {
  let loading: Promise<DeviceKey> | undefined;
  return () => {
    loading ??= getOrCreateDeviceKey(storage, random).catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
    return loading;
  };
}
