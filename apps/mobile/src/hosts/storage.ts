/**
 * The two key/value stores a saved host needs, behind one small interface.
 *
 * `src/hosts` only knows this interface, so the tests drive it with
 * `MemoryStorage` and the app wires the Expo implementations
 * (`expo-storage.ts`) at its edge. A token belongs in the secure store; the
 * non-secret record may live in ordinary app storage.
 */
export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

/** Where a host's token is kept: the Keychain, on iOS. */
export interface HostsStorage {
  /** Tokens only. */
  secrets: KeyValueStorage;
  /** The non-secret index of paired hosts. */
  metadata: KeyValueStorage;
}

/** An in-memory store for tests, and as the model of what a store must do. */
export class MemoryStorage implements KeyValueStorage {
  private readonly values: Map<string, string>;

  constructor(initial: Record<string, string> = {}) {
    this.values = new Map(Object.entries(initial));
  }

  async getItem(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }

  async removeItem(key: string): Promise<void> {
    this.values.delete(key);
  }

  /** A copy of what is held, for assertions. */
  snapshot(): Record<string, string> {
    return Object.fromEntries(this.values);
  }
}

/** A pair of in-memory stores, as the app would wire the real ones. */
export function memoryHostsStorage(
  metadata: Record<string, string> = {},
  secrets: Record<string, string> = {},
): HostsStorage & { metadata: MemoryStorage; secrets: MemoryStorage } {
  return { metadata: new MemoryStorage(metadata), secrets: new MemoryStorage(secrets) };
}
