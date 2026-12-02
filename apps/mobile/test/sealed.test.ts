/**
 * Sealed connections end to end over the fake socket, against an in-test
 * responder: the `seal` frame, the `sealed` answer, plaintext JSON above the
 * transport, a refused handshake, a frame that does not authenticate, and a
 * host without a key staying plain.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionManager } from '@/connection/manager';
import { createConnectionStore } from '@/connection/store';
import { RemoteClient, RemoteClientError, SEALED_REFUSED } from '@/remote/client';
import {
  decodeBase64Url,
  encodeBase64Url,
  encodeUtf8,
  generateKeyPair,
  respondForTest,
} from '@/remote/noise';
import {
  FakeConnection,
  FakeTransportFactory,
  authenticatedFrame,
  flush,
} from './support/fake-transport';
import { SealedResponder } from './support/sealed-host';

const gateway = generateKeyPair();
const sealedKey = encodeBase64Url(gateway.publicKey);

/** The gateway's half, keyed to this file's gateway key. */
class SealedHost extends SealedResponder {
  constructor(connection: FakeConnection) {
    super(connection, gateway);
  }
}

describe('a sealed RemoteClient', () => {
  it('seals the handshake, then speaks plain JSON above the transport', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory, sealedKey: gateway.publicKey });
    const connected = client.connect('ws://100.92.13.44:17879/v1/remote');
    const host = new SealedHost(factory.last);
    factory.last.open();

    // Nothing but the `seal` frame goes out before the gateway answers.
    expect(factory.last.sent).toHaveLength(1);
    host.answerSeal();
    await connected;

    const paired = client.pair({ method: 'credential', secret: 'qr-secret', deviceName: 'Phone' });
    await flush();
    const [pair] = host.opened();
    expect(pair).toMatchObject({ type: 'pair', method: 'credential', secret: 'qr-secret' });
    // On the wire it is base64url, not the secret in the clear.
    expect(factory.last.sent[1]?.raw).not.toContain('qr-secret');
    expect(factory.last.sent[1]?.raw).toMatch(/^[A-Za-z0-9_-]+$/);

    host.send({
      type: 'paired',
      protocol_version: 1,
      gateway_id: 'gw-test',
      instance_id: 'inst-test',
      device_id: 'device-test',
      device_name: 'Phone',
      token: 'token-test',
      wire_names: 'thread',
    });
    await expect(paired).resolves.toMatchObject({ token: 'token-test', deviceId: 'device-test' });
    client.close();
  });

  it('reports a refused handshake as needing a new pairing, with the gateway message', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory, sealedKey: gateway.publicKey });
    const connected = client.connect('ws://host/v1/remote');
    factory.last.open();
    factory.last.receive({
      type: 'error',
      code: 'invalid_frame',
      message: 'This device holds another key for this computer. Pair it again.',
    });
    const error = await connected.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RemoteClientError);
    expect(error).toMatchObject({
      kind: 'handshake_rejected',
      code: SEALED_REFUSED,
      message: 'This device holds another key for this computer. Pair it again.',
    });
    expect(factory.last.closed).toBe(true);
  });

  it('does not open when the answer comes from another key', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory, sealedKey: gateway.publicKey });
    const connected = client.connect('ws://host/v1/remote');
    factory.last.open();
    // An impostor cannot even read the first message; one that answers
    // anyway with its own handshake does not complete.
    const impostor = generateKeyPair();
    const hello = factory.last.frames[0];
    expect(() =>
      respondForTest({ staticKey: impostor, message: decodeBase64Url(String(hello?.message)) }),
    ).toThrow();
    factory.last.receive({ type: 'sealed', message: encodeBase64Url(new Uint8Array(48)) });
    await expect(connected).rejects.toMatchObject({ kind: 'socket_error' });
  });

  it('closes on a frame that does not authenticate', async () => {
    const factory = new FakeTransportFactory();
    const closed: RemoteClientError[] = [];
    const client = new RemoteClient({
      transport: factory,
      sealedKey: gateway.publicKey,
      onClosed: (error) => closed.push(error),
    });
    const connected = client.connect('ws://host/v1/remote');
    const host = new SealedHost(factory.last);
    factory.last.open();
    host.answerSeal();
    await connected;

    const sealed = host.transport!.send.encrypt(encodeUtf8('{"type":"authenticated"}'));
    sealed[3] = sealed[3]! ^ 0x40;
    factory.last.receive(encodeBase64Url(sealed));
    expect(closed).toHaveLength(1);
    expect(closed[0]?.message).toMatch(/authenticate/);
    expect(factory.last.closed).toBe(true);
  });

  it('stays plain without a key, as an older gateway expects', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory });
    const connected = client.connect('ws://host/v1/remote');
    factory.last.open();
    await connected;
    void client.authenticate({ deviceId: 'device-test', token: 'token' }).catch(() => undefined);
    expect(factory.last.frames[0]).toMatchObject({ type: 'authenticate', device_id: 'device-test' });
    client.close();
  });
});

describe('a sealed saved host', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function manager(factory: FakeTransportFactory) {
    const store = createConnectionStore();
    const target = new ConnectionManager({
      store,
      transport: factory,
      requestTimeoutMs: 5_000,
      reconnect: { baseDelayMs: 100, maxDelayMs: 2_000 },
      random: () => 0,
    });
    return { manager: target, store };
  }

  const host = {
    address: '100.92.13.44:17879',
    deviceId: 'device-test',
    token: 'token',
    sealedKey,
  };

  it('seals every connection to the stored key and authenticates inside', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    const sealedHost = new SealedHost(factory.last);
    factory.last.open();
    await flush();
    sealedHost.answerSeal();
    await flush();

    expect(sealedHost.opened()[0]).toMatchObject({
      type: 'authenticate',
      device_id: 'device-test',
      token: 'token',
    });
    sealedHost.send(authenticatedFrame());
    await flush();
    expect(store.getState().phase).toBe('ready');
    target.stop();
  });

  it('stops for good when the gateway refuses the key', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    factory.last.open();
    await flush();
    factory.last.receive({ type: 'error', code: 'invalid_frame', message: 'Pair again.' });
    await flush();

    expect(store.getState().phase).toBe('failed');
    expect(store.getState().failure).toMatchObject({ code: SEALED_REFUSED, message: 'Pair again.' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(factory.connections).toHaveLength(1);
  });
});
