/**
 * Request/response correlation, timeouts, and the book of uncertain mutations,
 * driven by a transport the test holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteClient, RemoteClientError } from '@/remote/client';
import { FakeTransportFactory, authenticatedFrame, flush } from './support/fake-transport';

async function connectedClient(
  factory = new FakeTransportFactory(),
  options: { requestTimeoutMs?: number } = {},
): Promise<{ client: RemoteClient; factory: FakeTransportFactory }> {
  const client = new RemoteClient({ transport: factory, requestTimeoutMs: options.requestTimeoutMs });
  const connecting = client.connect('ws://host:1/');
  factory.last.open();
  await connecting;
  const authenticating = client.authenticate({ deviceId: 'device-test', token: 'token' });
  await flush();
  factory.last.receive(authenticatedFrame());
  await authenticating;
  return { client, factory };
}

describe('request correlation', () => {
  it('resolves each request with the response that names it', async () => {
    const { client, factory } = await connectedClient();
    const first = client.request({ type: 'list_threads' }, { requestId: 'req-1' });
    const second = client.request({ type: 'subscribe_threads' }, { requestId: 'req-2' });
    await flush();

    expect(factory.last.requestIdsOf('list_threads')).toEqual(['req-1']);
    expect(factory.last.requestIdsOf('subscribe_threads')).toEqual(['req-2']);
    expect(factory.last.frames[0]?.protocol_version).toBe(1);

    // Answered out of order: correlation is by id, not by arrival.
    factory.last.receive({
      kind: 'response',
      protocol_version: 1,
      request_id: 'req-2',
      result: {
        type: 'threads',
        gateway_id: 'gw-test',
        subscribed: true,
        threads: [],
      },
    });
    factory.last.receive({
      kind: 'response',
      protocol_version: 1,
      request_id: 'req-1',
      result: {
        type: 'threads',
        gateway_id: 'gw-test',
        subscribed: false,
        threads: [],
      },
    });

    const secondAnswer = await second;
    const firstAnswer = await first;
    expect(firstAnswer.requestId).toBe('req-1');
    expect(firstAnswer.result.type === 'threads' && firstAnswer.result.subscribed).toBe(false);
    expect(secondAnswer.requestId).toBe('req-2');
    expect(secondAnswer.result.type === 'threads' && secondAnswer.result.subscribed).toBe(true);
  });

  it('rejects a protocol rejection with its code', async () => {
    const { client, factory } = await connectedClient();
    const pending = client.request({ type: 'cancel_turn', turnId: 'turn-1' }, { threadId: 't1' });
    await flush();
    factory.last.receive({
      kind: 'response',
      protocol_version: 1,
      request_id: factory.last.requestIdsOf('cancel_turn')[0],
      receipt: 'rejected',
      result: { type: 'error', code: 'stale_turn', message: 'the named turn is no longer running' },
    });
    await expect(pending).rejects.toMatchObject({ kind: 'rejected', code: 'stale_turn' });
    // A refusal before the terminal applied anything leaves no receipt, so
    // nothing is carried over as uncertain.
    expect(client.uncertainMutations()).toEqual([]);
  });

  it('rejects when the socket is not open', async () => {
    const client = new RemoteClient({ transport: new FakeTransportFactory() });
    await expect(client.request({ type: 'list_threads' })).rejects.toMatchObject({
      kind: 'not_connected',
    });
  });

  it('fails everything waiting when the socket goes away', async () => {
    const { client, factory } = await connectedClient();
    const pending = client.request({ type: 'get_history', cursor: undefined, limit: 10 });
    await flush();
    factory.last.drop('network gone');
    await expect(pending).rejects.toBeInstanceOf(RemoteClientError);
    await expect(pending).rejects.toMatchObject({ kind: 'connection_closed' });
  });

  it('drops the connection when a frame cannot be decoded', async () => {
    const closed: RemoteClientError[] = [];
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory, onClosed: (error) => closed.push(error) });
    const connecting = client.connect('ws://host:1/');
    factory.last.open();
    await connecting;
    const authenticating = client.authenticate({ deviceId: 'device-test', token: 'token' });
    await flush();
    factory.last.receive(authenticatedFrame());
    await authenticating;

    factory.last.receive('this is not json');
    expect(closed).toHaveLength(1);
    expect(closed[0]?.kind).toBe('protocol');
    // The socket is closed with it, so nothing keeps it open after the
    // manager drops the client.
    expect(factory.last.closed).toBe(true);
    await expect(client.request({ type: 'list_threads' })).rejects.toMatchObject({
      kind: 'not_connected',
    });
  });
});

describe('timeouts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('times out a read and forgets it', async () => {
    const { client } = await connectedClient(undefined, { requestTimeoutMs: 1_000 });
    const pending = client.request({ type: 'get_history', cursor: undefined, limit: 10 });
    const settled = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(1_500);
    await settled;
    expect(client.uncertainMutations()).toEqual([]);
  });

  it('marks a mutation whose answer never came as uncertain', async () => {
    const { client, factory } = await connectedClient(undefined, { requestTimeoutMs: 1_000 });
    const pending = client.request(
      { type: 'submit_prompt', prompt: 'Run the tests' },
      { threadId: 'thread-1', registrationEpoch: 3, requestId: 'req-9' },
    );
    const settled = expect(pending).rejects.toMatchObject({ kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(1_500);
    await settled;

    expect(factory.last.requestIdsOf('submit_prompt')).toEqual(['req-9']);
    expect(client.uncertainMutations()).toEqual([
      {
        requestId: 'req-9',
        threadId: 'thread-1',
        registrationEpoch: 3,
        operation: { type: 'submit_prompt', prompt: 'Run the tests' },
        cause: 'timeout',
        sentAt: expect.any(Number),
      },
    ]);
  });

  it('marks a mutation answered `unknown` as uncertain and still rejects it', async () => {
    const { client, factory } = await connectedClient();
    const pending = client.request(
      { type: 'resolve_approval', batchId: 'batch-1', choice: 'approve' },
      { threadId: 'thread-1', requestId: 'req-3' },
    );
    await flush();
    factory.last.receive({
      kind: 'response',
      protocol_version: 1,
      request_id: 'req-3',
      receipt: 'unknown',
      result: {
        type: 'error',
        code: 'owner_unavailable',
        message: 'the terminal did not answer; check the transcript before sending again',
      },
    });
    await expect(pending).rejects.toMatchObject({ kind: 'rejected', code: 'owner_unavailable' });
    expect(client.uncertainMutations().map((mutation) => mutation.requestId)).toEqual(['req-3']);
  });

  it('keeps waiting when the host says the request was received', async () => {
    const { client, factory } = await connectedClient(undefined, { requestTimeoutMs: 1_000 });
    const pending = client.requestStatus('req-8');
    const settled = expect(pending).rejects.toMatchObject({
      kind: 'timeout',
      message: 'the host has the request but has not answered yet',
    });
    await flush();
    factory.last.receive({
      kind: 'response',
      protocol_version: 1,
      request_id: factory.last.requestIdsOf('get_request_status')[0],
      result: { type: 'request_status', target_request_id: 'req-8', receipt: 'received' },
    });
    await vi.advanceTimersByTimeAsync(1_500);
    await settled;
  });

  it('resolves request_status with the original outcome', async () => {
    const { client, factory } = await connectedClient();
    const pending = client.requestStatus('req-8');
    await flush();
    factory.last.receive({
      kind: 'response',
      protocol_version: 1,
      request_id: factory.last.requestIdsOf('get_request_status')[0],
      result: {
        type: 'request_status',
        target_request_id: 'req-8',
        receipt: 'applied',
        result: { type: 'prompt_accepted', disposition: 'started' },
      },
    });
    const response = await pending;
    expect(response.result).toMatchObject({
      type: 'request_status',
      receipt: 'applied',
      targetRequestId: 'req-8',
    });
  });
});

describe('opening the socket', () => {
  it('rejects the connect promise when the socket errors before it opens', async () => {
    const factory = new FakeTransportFactory();
    const closed: RemoteClientError[] = [];
    const client = new RemoteClient({
      transport: factory,
      onClosed: (error) => closed.push(error),
    });
    const connecting = client.connect('ws://host:1/');
    factory.last.fail('ECONNREFUSED');

    await expect(connecting).rejects.toMatchObject({ kind: 'socket_error', message: 'ECONNREFUSED' });
    expect(closed.map((error) => error.kind)).toEqual(['socket_error']);
  });

  it('rejects the connect promise when the socket closes before it opens', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory });
    const connecting = client.connect('ws://host:1/');
    factory.last.drop('connection refused');

    await expect(connecting).rejects.toMatchObject({
      kind: 'connection_closed',
      message: 'connection refused',
    });
  });

  it('rejects the connect promise when the socket never opens in time', async () => {
    vi.useFakeTimers();
    try {
      const factory = new FakeTransportFactory();
      const client = new RemoteClient({ transport: factory });
      const connecting = client.connect('ws://host:1/');
      const settled = expect(connecting).rejects.toMatchObject({ kind: 'socket_error' });
      await vi.advanceTimersByTimeAsync(20_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('handshake', () => {
  it('asks for the thread names and keeps what the host confirmed', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory });
    const connecting = client.connect('ws://host:1/');
    factory.last.open();
    await connecting;

    const authenticating = client.authenticate({ deviceId: 'device-test', token: 'token' });
    await flush();
    const handshake = factory.last.frames[0];
    expect(handshake).toMatchObject({
      type: 'authenticate',
      protocol_version: 1,
      wire_names: 'thread',
      device_id: 'device-test',
    });

    factory.last.receive(authenticatedFrame({ wire_names: 'thread' }));
    await authenticating;
    expect(client.isAuthenticated).toBe(true);
    expect(client.usesThreadNames).toBe(true);
  });

  it('keeps the v1 names when the host does not confirm the thread names', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory });
    const connecting = client.connect('ws://host:1/');
    factory.last.open();
    await connecting;

    const authenticating = client.authenticate({ deviceId: 'device-test', token: 'token' });
    await flush();
    factory.last.receive(authenticatedFrame({ wire_names: undefined }));
    await authenticating;
    expect(client.usesThreadNames).toBe(false);

    const subscribing = client.request({ type: 'subscribe_threads' });
    await flush();
    expect(factory.last.framesOf('subscribe_sessions')).toHaveLength(1);
    expect(factory.last.framesOf('subscribe_threads')).toEqual([]);
    subscribing.catch(() => {});
  });

  it('surfaces a rejected handshake with its code', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory });
    const connecting = client.connect('ws://host:1/');
    factory.last.open();
    await connecting;

    const authenticating = client.authenticate({ deviceId: 'device-test', token: 'wrong' });
    await flush();
    factory.last.receive({ type: 'error', code: 'unauthorized', message: 'unknown device' });
    await expect(authenticating).rejects.toMatchObject({
      kind: 'handshake_rejected',
      code: 'unauthorized',
    });
  });

  it('keeps a rate-limited answer usable, with its retry delay', async () => {
    const factory = new FakeTransportFactory();
    const client = new RemoteClient({ transport: factory });
    const connecting = client.connect('ws://host:1/');
    factory.last.open();
    await connecting;

    const pairing = client.pair({ method: 'code', secret: '4821-9034', deviceName: 'iPhone' });
    await flush();
    factory.last.receive({
      type: 'error',
      code: 'rate_limited',
      message: 'too many attempts',
      retry_after_secs: 240,
    });
    await expect(pairing).rejects.toMatchObject({
      kind: 'handshake_rejected',
      code: 'rate_limited',
      retryAfterSecs: 240,
    });
  });
});
