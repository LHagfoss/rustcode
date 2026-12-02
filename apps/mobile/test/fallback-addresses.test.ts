/**
 * A Mac with more than one address: the QR code's `alternates`, the order the
 * phone dials them in, pairing that falls through to the next address only
 * while no socket opened, and reconnects that remember the address that
 * answered.
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionManager } from '@/connection/manager';
import { createConnectionStore } from '@/connection/store';
import { HostStore } from '@/hosts/hosts';
import { memoryHostsStorage } from '@/hosts/storage';
import {
  candidateAddresses,
  pairHost,
  pairingErrorMessage,
  parseManualPairing,
  parsePairingQr,
  promoteAddress,
  type PairingHandshake,
} from '@/pairing';
import { RemoteClientError } from '@/remote/client';
import {
  FALLBACK_OPEN_TIMEOUT_MS,
  UnreachableAddressesError,
  dialFirst,
} from '@/remote/dial';
import { goldenDir, json } from './support/decoded';
import { FakeTransportFactory, authenticatedFrame, flush } from './support/fake-transport';

function qr(fields: Record<string, unknown>): string {
  return JSON.stringify({
    protocol_version: 1,
    address: '100.92.13.44:17879',
    gateway_id: 'gw-test',
    credential: 'q0lYc1o3bXJ3T2d5d0l2Rk5kU2tqeTZqZ0Z2ZUo0V2s',
    host_name: 'Lagos Pro',
    ...fields,
  });
}

describe('address candidates', () => {
  it('puts the primary first, canonicalises, and keeps each address once', () => {
    expect(
      candidateAddresses('ws://100.92.13.44:17879/', [
        '192.168.1.20:17879',
        '100.92.13.44:17879',
        '192.168.1.20',
      ]),
    ).toEqual(['100.92.13.44:17879', '192.168.1.20:17879']);
  });

  it('keeps IPv6 hosts in brackets and drops what cannot be dialled', () => {
    expect(
      candidateAddresses('192.168.1.20:17879', [
        '[fd7a:115c:a1e0::1]:17879',
        'fd7a:115c:a1e0::2',
        '',
        '[fe80::1:17879',
        'host:99999',
      ]),
    ).toEqual(['192.168.1.20:17879', '[fd7a:115c:a1e0::1]:17879']);
  });

  it('moves the address that answered to the front and keeps the rest in order', () => {
    expect(
      promoteAddress(
        { address: '100.92.13.44:17879', alternates: ['192.168.1.20:17879', '[fd00::1]:17879'] },
        '192.168.1.20:17879',
      ),
    ).toEqual({
      address: '192.168.1.20:17879',
      alternates: ['100.92.13.44:17879', '[fd00::1]:17879'],
    });
  });
});

describe('QR alternates', () => {
  it('reads the alternates after the primary address', () => {
    const input = parsePairingQr(
      qr({ alternates: ['192.168.1.20:17879', '[fd7a:115c:a1e0::1]:17879'] }),
    );
    expect(input.address).toBe('100.92.13.44:17879');
    expect(input.alternates).toEqual(['192.168.1.20:17879', '[fd7a:115c:a1e0::1]:17879']);
  });

  it('ignores junk alternates and an older payload without the field', () => {
    expect(
      parsePairingQr(qr({ alternates: ['nope:port', 42, '100.92.13.44:17879'] })).alternates,
    ).toBeUndefined();
    expect(parsePairingQr(qr({})).alternates).toBeUndefined();
    expect(parsePairingQr(qr({ alternates: 'not-a-list' })).alternates).toBeUndefined();
  });

  it('carries a discovered Mac’s other addresses into manual pairing', () => {
    const input = parseManualPairing({
      address: '192.168.1.20:17879',
      code: '48219034',
      alternates: ['100.92.13.44:17879'],
    });
    expect(input.alternates).toEqual(['100.92.13.44:17879']);
  });
});

describe('dialFirst', () => {
  const unreachable = () => new RemoteClientError('socket_error', 'the socket did not open in time');

  it('tries each address in order with a short timeout but the last', async () => {
    const seen: [string, number | undefined][] = [];
    const result = await dialFirst(['a:1', 'b:1', 'c:1'], async (address, timeout) => {
      seen.push([address, timeout]);
      if (address !== 'c:1') throw unreachable();
      return 'open';
    });
    expect(result).toEqual({ address: 'c:1', value: 'open' });
    expect(seen).toEqual([
      ['a:1', FALLBACK_OPEN_TIMEOUT_MS],
      ['b:1', FALLBACK_OPEN_TIMEOUT_MS],
      ['c:1', undefined],
    ]);
  });

  it('stops at an error that is not about reaching the host', async () => {
    const refused = new RemoteClientError('rejected', 'nope', { code: 'pairing_failed' });
    const tried: string[] = [];
    await expect(
      dialFirst(['a:1', 'b:1'], async (address) => {
        tried.push(address);
        throw refused;
      }),
    ).rejects.toBe(refused);
    expect(tried).toEqual(['a:1']);
  });

  it('names every address tried when none opens, keeping the usual message', async () => {
    const error = await dialFirst(['100.92.13.44:17879', '192.168.1.20:17879'], async () => {
      throw new RemoteClientError('connection_closed', 'closed');
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnreachableAddressesError);
    expect((error as UnreachableAddressesError).tried).toEqual([
      '100.92.13.44:17879',
      '192.168.1.20:17879',
    ]);
    expect(pairingErrorMessage(error)).toBe(
      'Could not reach the Mac at that address. Check the network, then try again. Tried 100.92.13.44:17879, 192.168.1.20:17879.',
    );
  });

  it('keeps the single-address message as it was', async () => {
    const error = await dialFirst(['100.92.13.44:17879'], async () => {
      throw new RemoteClientError('socket_error', 'socket error');
    }).catch((caught: unknown) => caught);
    expect(pairingErrorMessage(error)).toBe(
      'Could not reach the Mac at that address. Check the network, then try again.',
    );
  });
});

function manager(factory: FakeTransportFactory) {
  return new ConnectionManager({
    store: createConnectionStore(),
    transport: factory,
    requestTimeoutMs: 5_000,
    reconnect: { baseDelayMs: 100, maxDelayMs: 2_000 },
    random: () => 0,
  });
}

describe('pairing over fallback addresses', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('falls through to the next address when the first one never opens', async () => {
    const factory = new FakeTransportFactory();
    const target = manager(factory);
    const paired = target.pair({
      address: '100.92.13.44:17879',
      alternates: ['192.168.1.20:17879'],
      method: 'credential',
      secret: 'secret',
      deviceName: 'iPhone',
    });
    await flush();
    expect(factory.last.url).toBe('ws://100.92.13.44:17879/');

    // The mesh address is not reachable from this phone: it times out.
    await vi.advanceTimersByTimeAsync(FALLBACK_OPEN_TIMEOUT_MS);
    expect(factory.connections).toHaveLength(2);
    expect(factory.connections[0]?.closed).toBe(true);
    expect(factory.last.url).toBe('ws://192.168.1.20:17879/');

    factory.last.open();
    await flush();
    expect(factory.last.frames[0]).toMatchObject({ type: 'pair', secret: 'secret' });
    factory.last.receive(json(join(goldenDir, 'handshake', 'responses', 'paired.json')));
    const answer = await paired;
    expect(answer.address).toBe('192.168.1.20:17879');
  });

  it('does not offer the secret at a second address once a socket opened', async () => {
    const factory = new FakeTransportFactory();
    const target = manager(factory);
    const paired = target.pair({
      address: '100.92.13.44:17879',
      alternates: ['192.168.1.20:17879'],
      method: 'code',
      secret: '4821-9034',
      deviceName: 'iPhone',
      timeoutMs: 1_000,
    });
    const settled = paired.catch((error: unknown) => error);
    await flush();
    factory.last.open();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await settled;
    expect(error).toBeInstanceOf(RemoteClientError);
    expect(factory.connections).toHaveLength(1);
  });

  it('stores the address that answered and the others as fallbacks', async () => {
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    const handshake: PairingHandshake = {
      async pair() {
        return {
          type: 'paired',
          gatewayId: 'gw-test',
          instanceId: 'inst',
          deviceId: 'device',
          deviceName: 'iPhone',
          token: 'token',
          hostName: 'Lagos Pro',
          address: '192.168.1.20:17879',
        };
      },
    };
    const host = await pairHost(
      parsePairingQr(qr({ alternates: ['192.168.1.20:17879', '[fd00::1]:17879'] })),
      { handshake, hosts, installStorage: storage.secrets, deviceName: 'iPhone' },
    );
    expect(host.address).toBe('192.168.1.20:17879');
    expect(host.alternates).toEqual(['100.92.13.44:17879', '[fd00::1]:17879']);
    expect((await hosts.get('gw-test'))?.alternates).toEqual([
      '100.92.13.44:17879',
      '[fd00::1]:17879',
    ]);
  });
});

describe('reconnecting over fallback addresses', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const credentials = {
    address: '100.92.13.44:17879',
    alternates: ['192.168.1.20:17879'],
    deviceId: 'device-test',
    token: 'token',
    gatewayId: 'gw-test',
  };

  it('tries the rest before going offline, then dials the one that answered first', async () => {
    const factory = new FakeTransportFactory();
    const target = manager(factory);
    target.start(credentials);
    await flush();
    factory.last.drop('unreachable');
    await flush();
    expect(target.state.phase).toBe('connecting');
    expect(factory.last.url).toBe('ws://192.168.1.20:17879/');

    factory.last.open();
    await flush();
    factory.last.receive(authenticatedFrame());
    await flush();
    expect(target.state.phase).toBe('ready');
    expect(target.state.address).toBe('192.168.1.20:17879');

    // The LAN socket drops: the next attempt starts with the LAN address.
    factory.last.drop('wifi blip');
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(factory.last.url).toBe('ws://192.168.1.20:17879/');
  });

  it('reports the host unreachable, naming the addresses, when none opens', async () => {
    const factory = new FakeTransportFactory();
    const target = manager(factory);
    target.start(credentials);
    await flush();
    factory.last.drop('unreachable');
    await flush();
    factory.last.drop('unreachable');
    await flush();
    expect(target.state.phase).toBe('reconnecting');
    expect(target.state.failure?.kind).toBe('connection_closed');
  });

  it('passes over a fallback address where another host refuses the token', async () => {
    const factory = new FakeTransportFactory();
    const target = manager(factory);
    target.start(credentials);
    await flush();
    factory.last.drop('unreachable');
    await flush();
    factory.last.open();
    await flush();
    factory.last.receive(
      json(join(goldenDir, 'handshake', 'responses', 'error_unauthorized.json')),
    );
    await flush();
    // Not `failed`: a LAN address on another network says nothing about this pairing.
    expect(target.state.phase).toBe('reconnecting');
    expect(target.state.failure?.code).toBeUndefined();
  });

  it('passes over a fallback address where another gateway answers', async () => {
    const factory = new FakeTransportFactory();
    const target = manager(factory);
    target.start(credentials);
    await flush();
    factory.last.drop('unreachable');
    await flush();
    factory.last.open();
    await flush();
    factory.last.receive(authenticatedFrame({ gateway_id: 'someone-else' }));
    await flush();
    expect(target.state.phase).toBe('reconnecting');
  });
});

describe('saved host addresses', () => {
  async function saved() {
    const hosts = new HostStore(memoryHostsStorage(), { now: () => 5 });
    await hosts.save({
      gatewayId: 'gw-test',
      address: '100.92.13.44:17879',
      alternates: ['192.168.1.20:17879'],
      deviceId: 'device',
      token: 'token',
      name: 'Lagos Pro',
      pairedAt: 1,
    });
    return hosts;
  }

  it('dials the address that last answered first', async () => {
    const hosts = await saved();
    await hosts.markUsed('gw-test', '192.168.1.20:17879');
    const host = await hosts.get('gw-test');
    expect(host?.address).toBe('192.168.1.20:17879');
    expect(host?.alternates).toEqual(['100.92.13.44:17879']);
  });

  it('keeps the order when no address is named', async () => {
    const hosts = await saved();
    await hosts.markUsed('gw-test');
    expect((await hosts.get('gw-test'))?.address).toBe('100.92.13.44:17879');
  });

  it('adds addresses the Mac was discovered at after the known ones', async () => {
    const hosts = await saved();
    await hosts.addAddresses('gw-test', ['192.168.1.20:17879', '[fd00::1]:17879']);
    const host = await hosts.get('gw-test');
    expect(host?.address).toBe('100.92.13.44:17879');
    expect(host?.alternates).toEqual(['192.168.1.20:17879', '[fd00::1]:17879']);
  });
});
