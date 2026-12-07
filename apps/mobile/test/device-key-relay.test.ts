/**
 * The device key and the relay route: the bytes each signature covers, the
 * key's place in the secure store, the relay's dial URL, the order routes are
 * dialled in, and the handshakes that register and use the key, over the fake
 * socket against an in-test sealed gateway.
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { ConnectionManager, type HostCredentials, dialPlan } from '@/connection/manager';
import { createConnectionStore } from '@/connection/store';
import { connectionRouteLabel, routesWithRelays } from '@/features/hosts/route-view';
import { HostStore, tokenKeyFor } from '@/hosts/hosts';
import { dialOrder, mergeRoutes, relayRoutesOf } from '@/hosts/routes';
import { MemoryStorage, memoryHostsStorage } from '@/hosts/storage';
import { pairHost, parsePairingQr } from '@/pairing';
import { DEVICE_KEY_STORAGE_KEY, deviceKeyLoader, getOrCreateDeviceKey } from '@/pairing/device-key';
import {
  type DeviceKey,
  authSignedMessage,
  deviceKeyFromSecret,
  relaySignedMessage,
} from '@/remote/device-key';
import { decodeBase64Url, encodeBase64Url, generateKeyPair } from '@/remote/noise';
import {
  RELAY_SOCKET_FAILED,
  type RelayFetch,
  normaliseRelayAddress,
  prepareRelayDial,
  relayDialUrl,
  relayTarget,
} from '@/remote/relay';
import { decodeHandshakeResponse, decodeQrPayload, encodeHandshake } from '@/remote/wire';
import { goldenDir, json } from './support/decoded';
import {
  type FakeConnection,
  FakeTransportFactory,
  authenticatedFrame,
  flush,
} from './support/fake-transport';
import { SealedResponder } from './support/sealed-host';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const fromHex = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));

/** RFC 8032, section 7.1, test 1. */
const RFC_SECRET = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RFC_PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const RFC_EMPTY_SIGNATURE =
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';

const fixedKey = deviceKeyFromSecret(fromHex(RFC_SECRET));

function verifies(key: DeviceKey, message: Uint8Array, signature: string): boolean {
  return ed25519.verify(decodeBase64Url(signature), message, decodeBase64Url(key.publicKey));
}

describe('the device key', () => {
  it('derives the RFC 8032 public key and signature from a fixed secret', () => {
    expect(hex(decodeBase64Url(fixedKey.publicKey))).toBe(RFC_PUBLIC);
    // Unpadded base64url of the raw 32 bytes, as the gateway reads it.
    expect(fixedKey.publicKey).toBe('11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo');
    expect(hex(decodeBase64Url(fixedKey.sign(new Uint8Array(0))))).toBe(RFC_EMPTY_SIGNATURE);
  });

  it('signs the gateway message: domain, gateway, challenge and device, each zero-terminated', () => {
    const message = authSignedMessage('gw-8e1f4b7a', 'n3Vd0lq9', '0011223344556677');
    expect(Buffer.from(message).toString('utf8')).toBe(
      'rustcode-remote-auth-v1\0gw-8e1f4b7a\0n3Vd0lq9\x000011223344556677\0',
    );
    expect(hex(authSignedMessage('gw', 'c1', 'dev'))).toBe(
      '72757374636f64652d72656d6f74652d617574682d763100' + '677700' + '633100' + '64657600',
    );
  });

  it('signs the relay message: domain, client, relay, challenge and machine, each zero-terminated', () => {
    const message = relaySignedMessage('relay-1', 'abc', 'gw-test');
    expect(hex(message)).toBe(
      '72757374636f64652d72656c61792d763100' + // rustcode-relay-v1
        '636c69656e7400' + // client
        '72656c61792d3100' + // relay-1
        '61626300' + // abc
        '67772d7465737400', // gw-test
    );
    expect(verifies(fixedKey, message, fixedKey.sign(message))).toBe(true);
  });

  it('keeps its secret in the secure store only, and answers the same key after a relaunch', async () => {
    const secure = new MemoryStorage();
    const first = await getOrCreateDeviceKey(secure);
    const stored = secure.snapshot()[DEVICE_KEY_STORAGE_KEY];
    expect(stored).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(stored).not.toBe(first.publicKey);
    const again = await deviceKeyLoader(secure)();
    expect(again.publicKey).toBe(first.publicKey);
  });

  it('refuses a key it could not store', async () => {
    const forgetful = new MemoryStorage();
    vi.spyOn(forgetful, 'setItem').mockResolvedValue(undefined);
    await expect(getOrCreateDeviceKey(forgetful)).rejects.toThrow('could not be stored');
  });
});

describe('relay routes', () => {
  it('reads `rustcode-relay://host:port` and nothing else', () => {
    expect(normaliseRelayAddress(' rustcode-relay://Relay.Example.com:17880 ')).toBe(
      'rustcode-relay://relay.example.com:17880',
    );
    expect(relayTarget('rustcode-relay://relay.example.com')).toBe('relay.example.com:17880');
    expect(relayTarget('rustcode-relay://[2001:db8::1]:9000')).toBe('[2001:db8::1]:9000');
    for (const bad of [
      'relay.example.com:17880',
      'ws://relay.example.com:17880',
      'rustcode-relay://',
      'rustcode-relay://relay.example.com:17880/v1/dial',
      'rustcode-relay://relay.example.com:17880?fp=ab&secret=cd',
      'rustcode-relay://relay.example.com:99999',
    ]) {
      expect(normaliseRelayAddress(bad), bad).toBeUndefined();
    }
  });

  it('builds the dial URL with every value URL-encoded', () => {
    expect(
      relayDialUrl({
        target: 'relay.example.com:17880',
        machine: 'gw 1/2',
        publicKey: 'AAAA_-',
        challenge: 'c+h=',
        signature: 'sig&x',
      }),
    ).toBe(
      'ws://relay.example.com:17880/v1/dial?machine=gw%201%2F2&key=AAAA_-&challenge=c%2Bh%3D&signature=sig%26x',
    );
  });

  it('fetches a challenge and signs it for the machine', async () => {
    const fetch = vi.fn<RelayFetch>(async () => ({
      status: 200,
      json: async () => ({ challenge: 'chal-1', relay_id: 'relay-9' }),
    }));
    const url = await prepareRelayDial({
      address: 'rustcode-relay://relay.example.com:17880',
      machine: 'gw-test',
      key: fixedKey,
      fetch,
    });
    expect(fetch).toHaveBeenCalledWith('http://relay.example.com:17880/v1/challenge', {
      method: 'GET',
      signal: expect.anything(),
    });
    const parsed = new URL(url);
    expect(`${parsed.protocol}//${parsed.host}${parsed.pathname}`).toBe(
      'ws://relay.example.com:17880/v1/dial',
    );
    expect(parsed.searchParams.get('machine')).toBe('gw-test');
    expect(parsed.searchParams.get('key')).toBe(fixedKey.publicKey);
    expect(parsed.searchParams.get('challenge')).toBe('chal-1');
    const signature = parsed.searchParams.get('signature') ?? '';
    expect(decodeBase64Url(signature)).toHaveLength(64);
    expect(verifies(fixedKey, relaySignedMessage('relay-9', 'chal-1', 'gw-test'), signature)).toBe(
      true,
    );
  });

  it('turns a refusal before the upgrade into a message and a "try elsewhere" error', async () => {
    const refuse = (status: number, code: string): RelayFetch =>
      async () => ({ status, json: async () => ({ code, message: 'from the relay' }) });
    const dial = (fetch: RelayFetch) =>
      prepareRelayDial({ address: 'rustcode-relay://r:1', machine: 'gw', key: fixedKey, fetch });

    await expect(dial(refuse(403, 'not_allowed'))).rejects.toMatchObject({
      kind: 'socket_error',
      code: 'relay_not_allowed',
      message: expect.stringContaining('same network'),
    });
    await expect(dial(refuse(404, 'offline'))).rejects.toMatchObject({ code: 'relay_offline' });
    await expect(dial(refuse(503, 'busy'))).rejects.toMatchObject({ code: 'relay_busy' });
    await expect(dial(refuse(504, 'timeout'))).rejects.toMatchObject({ code: 'relay_timeout' });
    await expect(
      dial(async () => {
        throw new TypeError('Network request failed');
      }),
    ).rejects.toMatchObject({ kind: 'socket_error', code: 'relay_unreachable' });
  });

  it('splits relay routes from a handshake, and never lets one into the direct routes', () => {
    const reported = [
      { address: '192.168.1.20:17879', kind: 'lan' as const },
      { address: 'rustcode-relay://relay.example.com:17880', kind: 'relay' as const },
    ];
    expect(relayRoutesOf(reported)).toEqual(['rustcode-relay://relay.example.com:17880']);
    expect(mergeRoutes(reported).map((route) => route.address)).toEqual(['192.168.1.20:17879']);
  });

  it('dials the direct routes first and a relay last, only sealed and by key', () => {
    const direct = ['192.168.1.20:17879', '100.92.13.44:17879'];
    const relays = ['rustcode-relay://relay.example.com:17880'];
    expect(dialOrder({ direct, relays, sealedKey: 'k', keyAuth: true })).toEqual([
      ...direct,
      ...relays,
    ]);
    expect(dialOrder({ direct, relays, keyAuth: true })).toEqual(direct);
    expect(dialOrder({ direct, relays, sealedKey: 'k' })).toEqual(direct);
  });

  it('names the route in use, and lists relays after the direct routes', () => {
    expect(connectionRouteLabel('rustcode-relay://relay.example.com:17880')).toBe(
      'via relay relay.example.com:17880',
    );
    expect(connectionRouteLabel('192.168.1.20:17879')).toBe('192.168.1.20:17879');
    expect(
      routesWithRelays([{ address: '192.168.1.20:17879', kind: 'lan' }], [
        'rustcode-relay://relay.example.com:17880',
      ]),
    ).toEqual([
      { address: '192.168.1.20:17879', kind: 'lan' },
      { address: 'rustcode-relay://relay.example.com:17880', kind: 'relay' },
    ]);
  });

  it('reads a QR code `relay`, and drops one that is not a relay route', () => {
    const base = {
      protocol_version: 1,
      address: '192.168.1.20:17879',
      gateway_id: 'gw-test',
      credential: 'secret',
    };
    expect(
      parsePairingQr(JSON.stringify({ ...base, relay: 'rustcode-relay://relay.example.com:17880' }))
        .relays,
    ).toEqual(['rustcode-relay://relay.example.com:17880']);
    expect(decodeQrPayload(JSON.stringify({ ...base, relay: 'http://evil' })).relay).toBeUndefined();
  });
});

describe('device-key frames', () => {
  it('encodes describe, a key registration and a signed authenticate as the golden frames do', () => {
    const golden = (name: string) => json(join(goldenDir, 'handshake', 'requests', name));
    expect(JSON.parse(encodeHandshake({ type: 'describe', protocolVersion: 1 }))).toEqual(
      golden('describe.json'),
    );

    const register = JSON.parse(
      encodeHandshake({
        type: 'authenticate',
        protocolVersion: 1,
        deviceId: '0011223344556677',
        token: 'token',
        publicKey: '3q2-796tvu_erb7v3q2-796tvu_erb7v3q2-796tvu8',
      }),
    ) as Record<string, unknown>;
    expect(register.public_key).toBe(golden('authenticate_register_key.json').public_key);
    expect(register.token).toBe('token');

    const signed = JSON.parse(
      encodeHandshake({
        type: 'authenticate',
        protocolVersion: 1,
        deviceId: '0011223344556677',
        signature: String(golden('authenticate_signed.json').signature),
      }),
    ) as Record<string, unknown>;
    expect(signed).toEqual(golden('authenticate_signed.json'));
    expect(signed).not.toHaveProperty('token');
  });

  it('decodes `described` with its challenge and `key_registered`', () => {
    const golden = (name: string) =>
      decodeHandshakeResponse(JSON.stringify(json(join(goldenDir, 'handshake', 'responses', name))));
    expect(golden('described.json')).toMatchObject({
      type: 'described',
      gatewayId: '8e1f4b7a2c9d0e35',
      capabilities: expect.arrayContaining(['key_auth', 'sealed']),
      challenge: 'n3Vd0lq9YzN8cBf2kX7tR4wJ1eHs6uAa5oPiGmLy0Zc',
    });
    expect(golden('authenticated_key_registered.json')).toMatchObject({
      type: 'authenticated',
      keyRegistered: true,
    });
    expect(golden('error_key_required.json')).toMatchObject({ code: 'key_required' });
  });
});

// ---------------------------------------------------------------------------
// The manager
// ---------------------------------------------------------------------------

const gateway = generateKeyPair();
const sealedKey = encodeBase64Url(gateway.publicKey);
const RELAY = 'rustcode-relay://relay.example.com:17880';

function managerWith(options: { fetch?: RelayFetch } = {}) {
  const factory = new FakeTransportFactory();
  const manager = new ConnectionManager({
    store: createConnectionStore(),
    transport: factory,
    deviceKey: async () => fixedKey,
    fetch: options.fetch,
    reconnect: { baseDelayMs: 60_000, maxDelayMs: 60_000 },
    random: () => 0,
  });
  return { factory, manager };
}

function credentials(overrides: Partial<HostCredentials> = {}): HostCredentials {
  return {
    address: '192.168.1.20:17879',
    deviceId: 'device-test',
    token: 'token-test',
    gatewayId: 'gw-test',
    ...overrides,
  };
}

function plainFrames(connection: FakeConnection): Record<string, unknown>[] {
  return connection.frames;
}

/** Waits for the connection count to reach `count`. */
async function connectionCount(factory: FakeTransportFactory, count: number): Promise<void> {
  for (let tries = 0; tries < 20 && factory.connections.length < count; tries += 1) await flush();
  expect(factory.connections).toHaveLength(count);
}

describe('registering the device key', () => {
  it('offers the public key in `pair`, and stores a key pairing without a token', async () => {
    const { factory, manager } = managerWith();
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    const pairing = pairHost(
      parsePairingQr(
        JSON.stringify({
          protocol_version: 1,
          address: '192.168.1.20:17879',
          gateway_id: 'gw-test',
          credential: 'qr-secret',
          relay: RELAY,
        }),
      ),
      { handshake: manager, hosts, installStorage: storage.secrets, deviceName: 'Phone' },
    );
    await connectionCount(factory, 1);
    factory.last.open();
    await flush();
    const [pair] = plainFrames(factory.last);
    expect(pair).toMatchObject({ type: 'pair', public_key: fixedKey.publicKey });
    factory.last.receive({
      type: 'paired',
      protocol_version: 1,
      gateway_id: 'gw-test',
      instance_id: 'inst',
      device_id: 'device-test',
      device_name: 'Phone',
      key_registered: true,
    });
    const host = await pairing;
    expect(host).toMatchObject({ keyAuth: true, token: '', relays: [RELAY] });
    expect(storage.secrets.snapshot()[tokenKeyFor('gw-test')]).toBeUndefined();
    await expect(hosts.get('gw-test')).resolves.toMatchObject({ keyAuth: true, token: '' });
  });

  it('sends the public key beside the token of a host paired before keys', async () => {
    const { factory, manager } = managerWith();
    manager.start(credentials());
    await connectionCount(factory, 1);
    factory.last.open();
    await flush();
    expect(plainFrames(factory.last)[0]).toMatchObject({
      type: 'authenticate',
      token: 'token-test',
      public_key: fixedKey.publicKey,
    });
    factory.last.receive(authenticatedFrame({ gateway_id: 'gw-test', key_registered: true }));
    await flush();
    expect(manager.state).toMatchObject({ phase: 'ready', keyAuth: true });
    manager.stop();
  });

  it('marks the stored host as signing by key and drops its token', async () => {
    const storage = memoryHostsStorage();
    const hosts = new HostStore(storage);
    await hosts.save({
      gatewayId: 'gw-test',
      address: '192.168.1.20:17879',
      deviceId: 'device-test',
      token: 'token-test',
      name: 'studio',
      pairedAt: 1,
    });
    await hosts.markKeyRegistered('gw-test');
    expect(storage.secrets.snapshot()[tokenKeyFor('gw-test')]).toBeUndefined();
    await expect(hosts.get('gw-test')).resolves.toMatchObject({ keyAuth: true, token: '' });
  });
});

describe('signing in by key', () => {
  it('sends describe, then signs the socket challenge and no token', async () => {
    const { factory, manager } = managerWith();
    manager.start(credentials({ keyAuth: true, token: '' }));
    await connectionCount(factory, 1);
    factory.last.open();
    await flush();
    expect(plainFrames(factory.last)).toEqual([{ type: 'describe', protocol_version: 1 }]);
    factory.last.receive({
      type: 'described',
      protocol_version: 1,
      gateway_id: 'gw-test',
      capabilities: ['describe', 'key_auth'],
      challenge: 'challenge-1',
    });
    await flush();
    const authenticate = plainFrames(factory.last)[1] ?? {};
    expect(authenticate).toMatchObject({ type: 'authenticate', device_id: 'device-test' });
    expect(authenticate).not.toHaveProperty('token');
    expect(
      verifies(
        fixedKey,
        authSignedMessage('gw-test', 'challenge-1', 'device-test'),
        String(authenticate.signature),
      ),
    ).toBe(true);
    factory.last.receive(authenticatedFrame({ gateway_id: 'gw-test' }));
    await flush();
    expect(manager.state.phase).toBe('ready');
    manager.stop();
  });

  it('switches to the key when the host answers a token with `key_required`', async () => {
    const { factory, manager } = managerWith();
    manager.start(credentials());
    await connectionCount(factory, 1);
    factory.last.open();
    await flush();
    factory.last.receive({ type: 'error', code: 'key_required', message: 'sign in with the key' });
    await connectionCount(factory, 2);
    factory.last.open();
    await flush();
    expect(plainFrames(factory.last)[0]).toEqual({ type: 'describe', protocol_version: 1 });
    expect(manager.state.keyAuth).toBe(true);
    manager.stop();
  });
});

describe('the relay route', () => {
  const challenge: RelayFetch = async () => ({
    status: 200,
    json: async () => ({ challenge: 'relay-challenge', relay_id: 'relay-1' }),
  });

  it('falls back to the relay after the direct routes, sealed, and says so', async () => {
    const fetch = vi.fn(challenge);
    const { factory, manager } = managerWith({ fetch });
    const config = credentials({ sealedKey, keyAuth: true, token: '', relays: [RELAY] });
    expect(dialPlan(config)).toEqual(['192.168.1.20:17879', RELAY]);
    manager.start(config);
    await connectionCount(factory, 1);
    // The LAN address does not answer on this network.
    factory.last.drop('unreachable');
    await connectionCount(factory, 2);
    expect(fetch).toHaveBeenCalledTimes(1);

    const relayed = factory.last;
    const url = new URL(relayed.url);
    expect(`${url.host}${url.pathname}`).toBe('relay.example.com:17880/v1/dial');
    expect(url.searchParams.get('machine')).toBe('gw-test');
    expect(url.searchParams.get('key')).toBe(fixedKey.publicKey);

    const host = new SealedResponder(relayed, gateway);
    relayed.open();
    // The first frame through the relay is the sealed handshake, nothing plain.
    expect(relayed.frames[0]).toMatchObject({ type: 'seal' });
    host.answerSeal();
    await flush();
    expect(relayed.sent).toHaveLength(2);
    host.send({
      type: 'described',
      protocol_version: 1,
      gateway_id: 'gw-test',
      capabilities: ['describe', 'key_auth', 'sealed'],
      challenge: 'gw-challenge',
    });
    await flush();
    const [describeFrame, authenticate] = host.opened();
    expect(describeFrame).toEqual({ type: 'describe', protocol_version: 1 });
    expect(authenticate).not.toHaveProperty('token');
    expect(
      verifies(
        fixedKey,
        authSignedMessage('gw-test', 'gw-challenge', 'device-test'),
        String(authenticate?.signature),
      ),
    ).toBe(true);
    host.send(authenticatedFrame({ gateway_id: 'gw-test' }));
    await flush();
    expect(manager.state).toMatchObject({ phase: 'ready', address: RELAY });
    expect(connectionRouteLabel(manager.state.address ?? '')).toBe(
      'via relay relay.example.com:17880',
    );
    manager.stop();
  });

  it('never dials a relay for a host without a sealed key', async () => {
    const fetch = vi.fn(challenge);
    const { factory, manager } = managerWith({ fetch });
    const config = credentials({ keyAuth: true, token: '', relays: [RELAY] });
    expect(dialPlan(config)).toEqual(['192.168.1.20:17879']);
    manager.start(config);
    await connectionCount(factory, 1);
    factory.last.drop('unreachable');
    await flush();
    expect(fetch).not.toHaveBeenCalled();
    expect(factory.connections).toHaveLength(1);
    expect(factory.connections.some((connection) => connection.url.includes('/v1/dial'))).toBe(
      false,
    );
    manager.stop();
  });

  it('reports a relay that refuses the upgrade with a message, not a bare socket error', async () => {
    const { factory, manager } = managerWith({ fetch: challenge });
    manager.start(credentials({ sealedKey, keyAuth: true, token: '', relays: [RELAY] }));
    await connectionCount(factory, 1);
    factory.last.drop('unreachable');
    await connectionCount(factory, 2);
    factory.last.fail('Expected HTTP 101 response but was 403');
    await flush();
    expect(manager.state.failure?.message).toBe(RELAY_SOCKET_FAILED);
    manager.stop();
  });

  it('keeps the relay routes a host reports, apart from its direct routes', async () => {
    const { factory, manager } = managerWith();
    manager.start(credentials());
    await connectionCount(factory, 1);
    factory.last.open();
    await flush();
    factory.last.receive(
      authenticatedFrame({
        gateway_id: 'gw-test',
        routes: [
          { address: '192.168.1.20:17879', kind: 'lan' },
          { address: RELAY, kind: 'relay' },
        ],
      }),
    );
    await flush();
    expect(manager.state.relays).toEqual([RELAY]);
    expect(manager.state.routes?.map((route) => route.address)).toEqual(['192.168.1.20:17879']);
    manager.stop();
  });
});
