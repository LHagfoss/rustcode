/**
 * The saved-host store: the non-secret index in ordinary storage, each token
 * on its own in the secure store. Everything here runs against `MemoryStorage`,
 * which is the same interface the app wires to AsyncStorage and the Keychain.
 */
import { describe, expect, it } from 'vitest';

import {
  HOSTS_INDEX_KEY,
  HostStore,
  MemoryStorage,
  memoryHostsStorage,
  tokenKeyFor,
  type SavedHost,
} from '@/hosts';

function saved(overrides: Partial<SavedHost> = {}): SavedHost {
  return {
    gatewayId: 'gw-1',
    address: '100.92.13.44:17879',
    deviceId: 'device-1',
    token: 'token-1',
    name: 'studio',
    hostName: 'studio',
    pairedAt: 1_000,
    ...overrides,
  };
}

/** `save` is the pairing path; `get`/`lastUsed` read the token back. */
async function storeWith(...hosts: SavedHost[]) {
  const storage = memoryHostsStorage();
  const store = new HostStore(storage, { now: () => 5_000 });
  for (const host of hosts) await store.save(host);
  await store.load();
  return { store, storage };
}

describe('saved hosts', () => {
  it('stores a host, reads its token, and lists it without the token', async () => {
    const { store, storage } = await storeWith(saved());

    expect(store.state.hosts).toEqual([
      {
        gatewayId: 'gw-1',
        address: '100.92.13.44:17879',
        alternates: undefined,
        routes: [{ address: '100.92.13.44:17879', kind: 'vpn' }],
        deviceId: 'device-1',
        name: 'studio',
        hostName: 'studio',
        deviceName: undefined,
        pairedAt: 1_000,
        lastUsedAt: undefined,
        expiresAt: undefined,
        needsPairing: undefined,
      },
    ]);
    expect(store.state.hosts[0]).not.toHaveProperty('token');
    expect(await store.get('gw-1')).toMatchObject({ token: 'token-1' });
    expect(await storage.secrets.getItem(tokenKeyFor('gw-1'))).toBe('token-1');
  });

  it('lists the most recently used host first and remembers it for launch', async () => {
    const { store } = await storeWith(
      saved(),
      saved({ gatewayId: 'gw-2', token: 'token-2', name: 'laptop', pairedAt: 2_000 }),
    );

    expect(store.state.hosts.map((host) => host.gatewayId)).toEqual(['gw-2', 'gw-1']);
    // The first saved host stays the default until a connection is made.
    expect(await store.lastUsed()).toMatchObject({ gatewayId: 'gw-1' });

    await store.markUsed('gw-2');
    await store.load();
    expect(store.state.lastGatewayId).toBe('gw-2');
    expect(await store.lastUsed()).toMatchObject({ gatewayId: 'gw-2', token: 'token-2' });
  });

  it('marks a refused pairing and clears the mark when the host connects again', async () => {
    const { store, storage } = await storeWith(saved());

    await store.markNeedsPairing('gw-1');
    expect(store.state.hosts[0]?.needsPairing).toBe(true);
    // The contract asks for the refused token to be deleted; the entry stays so
    // the screen can offer "Pair again" with its address.
    expect(await storage.secrets.getItem(tokenKeyFor('gw-1'))).toBeNull();
    expect(store.state.hosts.map((entry) => entry.gatewayId)).toEqual(['gw-1']);

    await store.save(saved({ token: 'token-2' }));
    await store.markUsed('gw-1');
    expect(store.state.hosts[0]?.needsPairing).toBe(false);
    expect(store.state.hosts[0]?.lastUsedAt).toBe(5_000);
    expect(await store.get('gw-1')).toMatchObject({ token: 'token-2' });
  });

  it('forgets a host and its token, moving the default to the next one', async () => {
    const { store, storage } = await storeWith(
      saved(),
      saved({ gatewayId: 'gw-2', token: 'token-2', name: 'laptop', pairedAt: 2_000 }),
    );

    await store.forget('gw-1');

    expect(store.state.hosts.map((host) => host.gatewayId)).toEqual(['gw-2']);
    expect(store.state.lastGatewayId).toBe('gw-2');
    expect(await storage.secrets.getItem(tokenKeyFor('gw-1'))).toBeNull();
    expect(await store.get('gw-1')).toBeUndefined();
    expect(await store.lastUsed()).toMatchObject({ gatewayId: 'gw-2' });
  });

  it('replaces a record when the same host pairs again', async () => {
    const { store } = await storeWith(saved());
    await store.save(saved({ token: 'token-2', deviceId: 'device-2', pairedAt: 2_000 }));

    expect(store.state.hosts).toHaveLength(1);
    expect(await store.get('gw-1')).toMatchObject({ token: 'token-2', deviceId: 'device-2' });
  });

  it('tolerates a corrupt or half-written index', async () => {
    const corrupt = new HostStore(
      memoryHostsStorage({ [HOSTS_INDEX_KEY]: 'not json' }),
    );
    await corrupt.load();
    expect(corrupt.state.hosts).toEqual([]);
    expect(await corrupt.lastUsed()).toBeUndefined();

    const partial = new HostStore(
      memoryHostsStorage({
        [HOSTS_INDEX_KEY]: JSON.stringify({
          version: 1,
          hosts: [
            {
              gatewayId: 'gw-1',
              address: '100.92.13.44:17879',
              deviceId: 'device-1',
              name: 'studio',
              pairedAt: 1_000,
            },
            { gatewayId: 'gw-broken' },
          ],
        }),
      }),
    );
    await partial.load();
    expect(partial.state.hosts.map((host) => host.gatewayId)).toEqual(['gw-1']);
    // A summary without a stored token cannot be connected, so it is not the
    // launch host.
    expect(await partial.lastUsed()).toBeUndefined();
  });

  it('keeps a usable in-memory list when a write fails, and says so', async () => {
    const metadata = new FailingStorage();
    const storage = { metadata, secrets: new MemoryStorage() };
    const store = new HostStore(storage);

    await store.save(saved());
    expect(store.state.error).toBeDefined();
    expect(store.state.hosts).toEqual([]);
    expect(await storage.secrets.getItem(tokenKeyFor('gw-1'))).toBe('token-1');

    // Once storage works again, the next write goes through.
    metadata.failWrites = false;
    await store.save(saved());
    expect(store.state.error).toBeUndefined();
    expect(store.state.hosts).toHaveLength(1);
  });
});

describe('storage keys', () => {
  it('derives one bounded, safe key per host', () => {
    expect(tokenKeyFor('gw-8e1f4b7a')).toBe('rustcode.host-token.gw-8e1f4b7a');
    expect(tokenKeyFor('gw/with spaces')).toBe('rustcode.host-token.gw_with_spaces');
  });
});

/** An ordinary store that can be told to refuse writes. */
class FailingStorage extends MemoryStorage {
  failWrites = true;

  async setItem(key: string, value: string): Promise<void> {
    if (this.failWrites) throw new Error('disk full');
    return super.setItem(key, value);
  }
}
