/**
 * The Expo implementations of `hosts/storage.ts`.
 *
 * Imported only at the app's edge (`connection/app-connection.ts`), so the
 * pure layers and their tests never load a native module.
 *
 * Tokens go to `expo-secure-store` (the Keychain on iOS). A platform without a
 * secure store, or one where it is unavailable, falls back to the same ordinary
 * storage the index uses: the web build has no Keychain at all, and a native
 * build whose secure store cannot be opened still completes a pairing. That
 * fallback is the only path on which a token touches ordinary storage.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import type { HostsStorage, KeyValueStorage } from './storage';

/** Ordinary app storage: the host index, and secure-store keys the web lacks. */
export const metadataStorage: KeyValueStorage = {
  getItem: (key) => AsyncStorage.getItem(key),
  setItem: (key, value) => AsyncStorage.setItem(key, value),
  removeItem: (key) => AsyncStorage.removeItem(key),
};

let secureAvailable: Promise<boolean> | undefined;

/** Whether the platform has a secure store. Cached: the answer cannot change. */
function hasSecureStore(): Promise<boolean> {
  if (Platform.OS === 'web') return Promise.resolve(false);
  secureAvailable ??= SecureStore.isAvailableAsync().catch(() => false);
  return secureAvailable;
}

export const secureStorage: KeyValueStorage = {
  async getItem(key) {
    if (await hasSecureStore()) return SecureStore.getItemAsync(key);
    return metadataStorage.getItem(key);
  },
  async setItem(key, value) {
    if (await hasSecureStore()) {
      await SecureStore.setItemAsync(key, value);
      return;
    }
    await metadataStorage.setItem(key, value);
  },
  async removeItem(key) {
    if (await hasSecureStore()) {
      await SecureStore.deleteItemAsync(key);
      return;
    }
    await metadataStorage.removeItem(key);
  },
};

export const expoHostsStorage: HostsStorage = {
  metadata: metadataStorage,
  secrets: secureStorage,
};
