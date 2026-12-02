/**
 * The connection manager: phases, backoff, re-attaching with a cursor, and the
 * rule that decides the whole design — a mutation whose outcome was lost is
 * never sent a second time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionManager } from '@/connection/manager';
import { createConnectionStore } from '@/connection/store';
import {
  FakeConnection,
  FakeTransportFactory,
  attachedResult,
  authenticatedFrame,
  flush,
  responseFrame,
  snapshot,
  threadInfo,
  threadsResult,
} from './support/fake-transport';

const host = { address: '100.92.13.44:17879', deviceId: 'device-test', token: 'token' };

function manager(factory: FakeTransportFactory) {
  const store = createConnectionStore();
  const target = new ConnectionManager({
    store,
    transport: factory,
    requestTimeoutMs: 5_000,
    reconnect: { baseDelayMs: 100, maxDelayMs: 2_000 },
    // Deterministic backoff: half the ceiling.
    random: () => 0,
  });
  return { manager: target, store };
}

/** Opens the socket and answers the handshake on the current connection. */
async function authenticate(factory: FakeTransportFactory, overrides = {}): Promise<void> {
  factory.last.open();
  await flush();
  factory.last.receive(authenticatedFrame(overrides));
  await flush();
}

function answerThreads(factory: FakeTransportFactory): void {
  const requestId = factory.last.requestIdsOf('subscribe_threads')[0];
  if (!requestId) return;
  factory.last.receive(responseFrame(requestId, threadsResult()));
}

function answerAttach(factory: FakeTransportFactory, connection = factory.last): void {
  const requestId = connection.requestIdsOf('attach_thread')[0];
  if (!requestId) throw new Error('no attach_thread frame was sent');
  connection.receive(responseFrame(requestId, attachedResult()));
}

/** Refuses the latest request of one operation with a typed code. */
function refuse(
  connection: FakeConnection,
  operation: string,
  code: string,
  message = 'refused by test',
  index = -1,
): void {
  const ids = connection.requestIdsOf(operation);
  const requestId = index < 0 ? ids[ids.length - 1] : ids[index];
  if (!requestId) throw new Error(`no ${operation} frame was sent`);
  connection.receive(responseFrame(requestId, { type: 'error', code, message }));
}

/** Answers the latest list request with the threads and their epochs. */
function answerThreadsWith(
  connection: FakeConnection,
  threads: Record<string, unknown>[],
): void {
  const operation = connection.framesOf('subscribe_threads').length
    ? 'subscribe_threads'
    : 'subscribe_sessions';
  const ids = connection.requestIdsOf(operation);
  const requestId = ids[ids.length - 1];
  if (!requestId) throw new Error('no subscribe_threads frame was sent');
  connection.receive(responseFrame(requestId, threadsResult(threads)));
}

/** Answers the latest attach with a snapshot of the thread at `epoch`. */
function answerAttachAt(connection: FakeConnection, epoch: number): void {
  const ids = connection.requestIdsOf('attach_thread');
  const requestId = ids[ids.length - 1];
  if (!requestId) throw new Error('no attach_thread frame was sent');
  connection.receive(
    responseFrame(
      requestId,
      attachedResult({ snapshot: snapshot({ thread: threadInfo({ registration_epoch: epoch }) }) }),
    ),
  );
}

/** Attaches a thread, answering the request the manager sends for it. */
async function attachThread(
  target: ConnectionManager,
  factory: FakeTransportFactory,
  threadId = 'thread-1',
): Promise<void> {
  const selecting = target.selectThread(threadId);
  await flush();
  answerAttach(factory);
  await selecting;
  await flush();
}

describe('connection lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('goes idle → connecting → authenticating → ready', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);

    expect(target.state.phase).toBe('idle');
    target.start(host);
    expect(target.state.phase).toBe('connecting');
    expect(factory.last.url).toBe('ws://100.92.13.44:17879/');

    factory.last.open();
    await flush();
    expect(target.state.phase).toBe('authenticating');
    expect(factory.last.frames[0]).toMatchObject({
      type: 'authenticate',
      device_id: 'device-test',
      wire_names: 'thread',
    });

    factory.last.receive(authenticatedFrame());
    await flush();
    expect(target.state.phase).toBe('ready');
    expect(store.getState().gatewayId).toBe('gw-test');
    expect(store.getState().hostName).toBe('studio');
    expect(store.getState().instanceId).toBe('inst-test');
    // Ready means the list is subscribed.
    expect(factory.last.requestIdsOf('subscribe_threads')).toHaveLength(1);
  });

  it('applies the pushed thread list and the attach answer', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    await authenticate(factory);
    answerThreads(factory);
    await flush();

    expect(store.getState().threads.threads).toHaveLength(1);
    expect(store.getState().threads.capabilities).toEqual(['saved_threads', 'session_changes']);

    await attachThread(target, factory);
    expect(store.getState().attached?.threadId).toBe('thread-1');
    expect(store.getState().attached?.sequence).toBe(10);
  });

  it('re-attaches with its cursor after a reconnect, and asks what became of a lost mutation', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    await authenticate(factory);
    answerThreads(factory);
    await flush();
    await attachThread(target, factory);

    // A prompt leaves, and its answer never arrives.
    const submitting = target.submitPrompt('thread-1', 'Run the tests').catch((error) => error);
    await flush();
    const [requestId] = factory.last.requestIdsOf('submit_prompt');
    expect(requestId).toBeDefined();

    // The socket dies before the terminal answered.
    factory.last.drop('gateway restarted');
    expect(target.state.phase).toBe('reconnecting');
    expect(target.state.failure?.kind).toBe('connection_closed');
    expect(target.state.retryAt).toBeDefined();
    await submitting;

    // Backoff: half of 100 * 2^1 = 100ms.
    await vi.advanceTimersByTimeAsync(150);
    expect(factory.connections).toHaveLength(2);
    await authenticate(factory);
    // The list is read first: the epoch the attach names comes from it.
    answerThreads(factory);
    await flush();

    // The host is asked, not told again.
    const reconnected = factory.last;
    expect(reconnected.framesOf('submit_prompt')).toEqual([]);
    expect(reconnected.framesOf('get_request_status')).toHaveLength(1);
    expect(reconnected.framesOf('get_request_status')[0]).toMatchObject({
      operation: { type: 'get_request_status', target_request_id: requestId },
      thread_id: 'thread-1',
      registration_epoch: 3,
    });

    // The thread is re-attached with the cursor the app held.
    const attach = reconnected.framesOf('attach_thread')[0];
    expect(attach?.operation).toMatchObject({
      type: 'attach_thread',
      resume: {
        gateway_id: 'gw-test',
        instance_id: 'inst-test',
        last_sequence: 10,
        snapshot_id: 'snapshot-1',
      },
    });

    // The host's answer settles the bookkeeping, and nothing else is sent.
    reconnected.receive(
      responseFrame(
        reconnected.requestIdsOf('get_request_status')[0],
        {
          type: 'request_status',
          target_request_id: requestId,
          receipt: 'applied',
          result: { type: 'prompt_accepted', disposition: 'started' },
        },
      ),
    );
    await flush();
    expect(store.getState().outcomes).toEqual([
      { requestId, receipt: 'applied', detail: 'prompt_accepted', at: expect.any(Number) },
    ]);
    expect(reconnected.framesOf('submit_prompt')).toEqual([]);
  });

  it('keeps asking when the terminal has the request but has not decided', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    await authenticate(factory);
    answerThreads(factory);
    await flush();
    await attachThread(target, factory);

    const submitting = target.resolveApproval('thread-1', 'batch-1', 'approve').catch((error) => error);
    await flush();
    const [requestId] = factory.last.requestIdsOf('resolve_approval');
    factory.last.drop();
    await submitting;

    await vi.advanceTimersByTimeAsync(150);
    await authenticate(factory);
    const reconnected = factory.last;
    reconnected.receive(
      responseFrame(reconnected.requestIdsOf('get_request_status')[0], {
        type: 'request_status',
        target_request_id: requestId,
        receipt: 'received',
      }),
    );
    await flush();
    expect(store.getState().outcomes).toEqual([]);

    // Still undecided: the next connection asks again, and still does not send
    // the approval a second time.
    reconnected.drop();
    await vi.advanceTimersByTimeAsync(150);
    await authenticate(factory);
    expect(factory.last.framesOf('resolve_approval')).toEqual([]);
    expect(factory.last.framesOf('get_request_status')).toHaveLength(1);
    expect(factory.last.framesOf('get_request_status')[0]).toMatchObject({
      operation: { target_request_id: requestId },
    });
  });

  it('backs off further on each failed attempt', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);

    // The socket never opens, then closes.
    factory.last.drop('refused');
    expect(store.getState().phase).toBe('reconnecting');
    expect(store.getState().attempt).toBe(1);

    await vi.advanceTimersByTimeAsync(150);
    expect(factory.connections).toHaveLength(2);
    expect(store.getState().attempt).toBe(2);
    factory.last.drop('refused again');
    await vi.advanceTimersByTimeAsync(250);
    expect(factory.connections).toHaveLength(3);
    expect(store.getState().attempt).toBe(3);
  });

  it('stops for good when the device token is rejected', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    factory.last.open();
    await flush();
    factory.last.receive({ type: 'error', code: 'unauthorized', message: 'unknown device' });
    await flush();

    expect(store.getState().phase).toBe('failed');
    expect(store.getState().failure).toMatchObject({ code: 'unauthorized' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(factory.connections).toHaveLength(1);
  });

  it('stops when the host at the address is not the paired one', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start({ ...host, gatewayId: 'gw-other' });
    factory.last.open();
    await flush();
    factory.last.receive(authenticatedFrame({ gateway_id: 'gw-test' }));
    await flush();
    expect(store.getState().phase).toBe('failed');
    expect(store.getState().failure?.kind).toBe('host_changed');
  });

  it('applies an event to the attached thread', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    await authenticate(factory);
    answerThreads(factory);
    await flush();
    await attachThread(target, factory);

    factory.last.receive({
      kind: 'event',
      protocol_version: 1,
      thread_id: 'thread-1',
      registration_epoch: 3,
      sequence: 11,
      generation: 1,
      event: { type: 'text_delta', text: 'The failure comes from the tokenizer.' },
    });
    await flush();
    expect(store.getState().attached?.sequence).toBe(11);
    expect(store.getState().attached?.live?.text).toBe('The failure comes from the tokenizer.');
  });

  it('closes the socket and goes idle on stop', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    await authenticate(factory);
    expect(store.getState().phase).toBe('ready');
    target.stop();
    expect(store.getState().phase).toBe('idle');
    expect(factory.last.closed).toBe(true);
  });
});

describe('attach failures', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A manager that is ready with the list subscribed. */
  async function ready(factory: FakeTransportFactory) {
    const made = manager(factory);
    made.manager.start(host);
    await authenticate(factory);
    answerThreads(factory);
    await flush();
    return made;
  }

  it('lists the threads again and attaches once more when the epoch is stale', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);

    const selecting = target.selectThread('thread-1');
    await flush();
    expect(factory.last.framesOf('attach_thread')).toHaveLength(1);
    refuse(factory.last, 'attach_thread', 'stale_thread', 'the thread was shared again');
    await flush();

    // The epoch the app held is gone: list the threads, which carries the new one.
    expect(factory.last.requestIdsOf('subscribe_threads')).toHaveLength(2);
    answerThreadsWith(factory.last, [threadInfo({ registration_epoch: 9 })]);
    await flush();

    const attaches = factory.last.framesOf('attach_thread');
    expect(attaches).toHaveLength(2);
    expect(attaches[1]).toMatchObject({ thread_id: 'thread-1', registration_epoch: 9 });
    answerAttachAt(factory.last, 9);
    await selecting;

    expect(store.getState().attached?.registrationEpoch).toBe(9);
    expect(store.getState().attachError).toBeUndefined();
    // One retry, not a loop.
    await flush();
    expect(factory.last.framesOf('attach_thread')).toHaveLength(2);
  });

  it('attaches under the epoch the list carries after a re-share, without a cursor', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);
    await attachThread(target, factory);
    expect(store.getState().attached?.registrationEpoch).toBe(3);

    // The thread is shared again while the app is away.
    factory.last.drop('network gone');
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await authenticate(factory);
    answerThreadsWith(factory.last, [threadInfo({ registration_epoch: 4 })]);
    await flush();

    const attaches = factory.last.framesOf('attach_thread');
    expect(attaches).toHaveLength(1);
    expect(attaches[0]).toMatchObject({
      thread_id: 'thread-1',
      registration_epoch: 4,
    });
    // What was held belongs to epoch 3: resuming under 4 would be stale again.
    expect(attaches[0]?.operation).toEqual({ type: 'attach_thread' });
  });

  it('lets the newest selection land when an older attach answers late', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);
    factory.last.receive({
      kind: 'threads',
      protocol_version: 1,
      gateway_id: 'gw-test',
      instance_id: 'inst-test',
      threads: [threadInfo(), threadInfo({ thread_id: 'thread-2', registration_epoch: 5 })],
    });
    await flush();

    const first = target.selectThread('thread-1');
    await flush();
    expect(factory.last.framesOf('attach_thread')).toHaveLength(1);

    // The user goes back and taps another thread before the first answer lands.
    const second = target.selectThread('thread-2');
    await flush();
    expect(factory.last.framesOf('attach_thread')).toHaveLength(2);

    // thread-1 answers late: it is no longer the selection, so it is dropped.
    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('attach_thread')[0], attachedResult()),
    );
    await first;
    await flush();
    expect(store.getState().attached).toBeUndefined();

    factory.last.receive(
      responseFrame(
        factory.last.requestIdsOf('attach_thread')[1],
        attachedResult({
          snapshot: snapshot({
            thread: threadInfo({ thread_id: 'thread-2', registration_epoch: 5 }),
          }),
        }),
      ),
    );
    await second;
    await flush();

    expect(store.getState().attached?.threadId).toBe('thread-2');
    expect(store.getState().selectedThreadId).toBe('thread-2');
  });

  it('does not re-attach a thread the user detached while its new epoch was being read', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);
    await attachThread(target, factory);

    factory.last.receive({
      kind: 'event',
      protocol_version: 1,
      thread_id: 'thread-1',
      registration_epoch: 3,
      sequence: 10,
      generation: 1,
      event: { type: 'thread_closed', reason: 'thread_changed' },
    });
    await flush();
    expect(factory.last.requestIdsOf('subscribe_threads')).toHaveLength(2);

    // The user leaves before the list answer, which is where the re-attach is.
    await target.detachThread();
    answerThreadsWith(factory.last, [threadInfo({ registration_epoch: 9 })]);
    await flush();

    expect(factory.last.framesOf('attach_thread')).toHaveLength(1);
    expect(store.getState().attached).toBeUndefined();
  });

  it('clears the selection when the thread is no longer shared', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);

    const selecting = target.selectThread('thread-1');
    await flush();
    refuse(factory.last, 'attach_thread', 'not_found', 'no thread with this id is shared');
    await selecting;

    expect(store.getState().selectedThreadId).toBeUndefined();
    expect(store.getState().attached).toBeUndefined();
    expect(store.getState().attachError).toBeUndefined();
    // The screen says "no longer shared" from the host's answer, not from the
    // absence of a selection, which a cold start also has.
    expect(store.getState().droppedThreadId).toBe('thread-1');
  });

  it('surfaces any other attach failure in the store', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);

    const selecting = target.selectThread('thread-1');
    await flush();
    refuse(factory.last, 'attach_thread', 'owner_unavailable', 'the terminal did not answer');
    await selecting;

    expect(store.getState().attachError).toEqual({
      kind: 'rejected',
      message: 'the terminal did not answer',
      code: 'owner_unavailable',
    });
    // The selection stands, so the app can try again.
    expect(store.getState().selectedThreadId).toBe('thread-1');
  });

  it('re-attaches with the new epoch when the host reports the thread changed', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);
    await attachThread(target, factory);
    expect(store.getState().attached?.registrationEpoch).toBe(3);

    factory.last.receive({
      kind: 'event',
      protocol_version: 1,
      thread_id: 'thread-1',
      registration_epoch: 3,
      sequence: 10,
      generation: 1,
      event: { type: 'thread_closed', reason: 'thread_changed' },
    });
    await flush();
    expect(store.getState().attached).toBeUndefined();

    expect(factory.last.requestIdsOf('subscribe_threads')).toHaveLength(2);
    answerThreadsWith(factory.last, [threadInfo({ registration_epoch: 9 })]);
    await flush();

    const attaches = factory.last.framesOf('attach_thread');
    expect(attaches).toHaveLength(2);
    expect(attaches[1]).toMatchObject({ thread_id: 'thread-1', registration_epoch: 9 });
    answerAttachAt(factory.last, 9);
    await flush();

    expect(store.getState().attached?.registrationEpoch).toBe(9);
    expect(store.getState().attached?.closed).toBeNull();
  });

  it('drops the attachment when sharing ends or the owner exits', async () => {
    for (const reason of ['sharing_disabled', 'owner_exited']) {
      const factory = new FakeTransportFactory();
      const { manager: target, store } = await ready(factory);
      await attachThread(target, factory);

      factory.last.receive({
        kind: 'event',
        protocol_version: 1,
        thread_id: 'thread-1',
        registration_epoch: 3,
        sequence: 10,
        generation: 1,
        event: { type: 'thread_closed', reason },
      });
      await flush();

      expect(store.getState().attached, reason).toBeUndefined();
      await flush();
      expect(factory.last.framesOf('attach_thread'), reason).toHaveLength(1);
    }
  });

  it('re-attaches when a pushed list carries a new epoch for the attached thread', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);
    await attachThread(target, factory);

    factory.last.receive({
      kind: 'threads',
      protocol_version: 1,
      gateway_id: 'gw-test',
      instance_id: 'inst-test',
      threads: [threadInfo({ registration_epoch: 9 })],
    });
    await flush();

    const attaches = factory.last.framesOf('attach_thread');
    expect(attaches).toHaveLength(2);
    expect(attaches[1]).toMatchObject({ thread_id: 'thread-1', registration_epoch: 9 });
    answerAttachAt(factory.last, 9);
    await flush();
    expect(store.getState().attached?.registrationEpoch).toBe(9);

    // The new epoch is held now, so the next identical push changes nothing.
    factory.last.receive({
      kind: 'threads',
      protocol_version: 1,
      gateway_id: 'gw-test',
      instance_id: 'inst-test',
      threads: [threadInfo({ registration_epoch: 9 })],
    });
    await flush();
    expect(factory.last.framesOf('attach_thread')).toHaveLength(2);
  });
});

describe('reconnect bookkeeping', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records a socket error that happens before the socket opens', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);

    factory.last.fail('ECONNREFUSED');
    await flush();

    expect(store.getState().phase).toBe('reconnecting');
    expect(store.getState().failure).toMatchObject({
      kind: 'socket_error',
      message: 'ECONNREFUSED',
    });
    // One attempt, one scheduled retry: the failed connect does not count twice.
    expect(store.getState().attempt).toBe(1);
    expect(factory.connections).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(150);
    expect(factory.connections).toHaveLength(2);
  });

  it('does not re-attach after the app detached the thread', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    await authenticate(factory);
    answerThreads(factory);
    await flush();
    await attachThread(target, factory);

    const detaching = target.detachThread();
    await flush();
    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('detach_thread')[0], { type: 'detached' }),
    );
    await detaching;
    expect(store.getState().attached).toBeUndefined();

    factory.last.drop('network gone');
    await flush();
    await vi.advanceTimersByTimeAsync(150);
    await authenticate(factory);
    await flush();

    expect(factory.last.framesOf('attach_thread')).toEqual([]);
    expect(store.getState().attached).toBeUndefined();
    expect(store.getState().selectedThreadId).toBe('thread-1');
  });

  it('drops mutations whose outcome is uncertain when the host changes', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = manager(factory);
    target.start(host);
    await authenticate(factory);
    answerThreads(factory);
    await flush();
    await attachThread(target, factory);

    const submitting = target.submitPrompt('thread-1', 'Run the tests').catch((error) => error);
    await flush();
    factory.last.drop('gateway restarted');
    await submitting;

    // A different host cannot answer for the old one's requests.
    target.start({ ...host, address: '10.9.9.9:17879' });
    await authenticate(factory);
    await flush();

    expect(factory.last.framesOf('get_request_status')).toEqual([]);
    expect(factory.last.framesOf('submit_prompt')).toEqual([]);
  });

  it('gives up after eight automatic attempts and takes a manual retry', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      expect(store.getState().attempt).toBe(attempt);
      factory.last.drop('refused');
      await flush();
      if (attempt < 8) await vi.advanceTimersByTimeAsync(2_000);
    }

    expect(store.getState().phase).toBe('failed');
    expect(store.getState().failure).toMatchObject({ kind: 'connection_closed' });
    expect(store.getState().retryAt).toBeUndefined();
    expect(factory.connections).toHaveLength(8);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory.connections).toHaveLength(8);

    // Only the user brings it back.
    target.retry();
    expect(store.getState().phase).toBe('connecting');
    expect(store.getState().attempt).toBe(1);
    expect(factory.connections).toHaveLength(9);
  });
});

describe('session names', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('speaks the v1 session names when the gateway does not confirm thread names', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);
    target.start(host);
    // An older gateway: its answer carries no `wire_names`.
    await authenticate(factory, { wire_names: undefined });
    await flush();

    expect(store.getState().phase).toBe('ready');
    expect(factory.last.framesOf('subscribe_threads')).toEqual([]);
    expect(factory.last.framesOf('subscribe_sessions')).toHaveLength(1);
    answerThreadsWith(factory.last, [threadInfo()]);
    await flush();
    expect(store.getState().threads.threads).toHaveLength(1);

    const selecting = target.selectThread('thread-1');
    await flush();
    const attach = factory.last.framesOf('attach_session')[0];
    expect(attach).toMatchObject({
      session_id: 'thread-1',
      registration_epoch: 3,
      operation: { type: 'attach_session' },
    });
    expect(attach?.thread_id).toBeUndefined();

    const requestId = factory.last.requestIdsOf('attach_session')[0];
    factory.last.receive(responseFrame(requestId, attachedResult()));
    await selecting;
    expect(store.getState().attached?.threadId).toBe('thread-1');
  });
});

/** Answers the newest attach request on the current connection. */
function answerLatestAttach(connection: FakeConnection): void {
  const ids = connection.requestIdsOf('attach_thread');
  const requestId = ids[ids.length - 1];
  if (!requestId) throw new Error('no attach_thread frame was sent');
  connection.receive(responseFrame(requestId, attachedResult()));
}

/** A ready manager attached to `thread-1`, whose snapshot is at sequence 10. */
async function attached(
  factory: FakeTransportFactory,
): Promise<{ manager: ConnectionManager; store: ReturnType<typeof createConnectionStore> }> {
  const made = manager(factory);
  made.manager.start(host);
  await authenticate(factory);
  answerThreads(factory);
  await flush();
  await attachThread(made.manager, factory);
  return made;
}

/** One event of the attached thread, named as the wire names it. */
function eventFrame(sequence: number, event: Record<string, unknown>) {
  return {
    kind: 'event',
    protocol_version: 1,
    thread_id: 'thread-1',
    registration_epoch: 3,
    sequence,
    generation: 1,
    event,
  };
}

describe('tail refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the newest page when a turn ends, so its answer becomes durable', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await attached(factory);

    factory.last.receive(
      eventFrame(11, {
        type: 'turn_started',
        turn_id: 'turn-1',
        prompt: { text: 'Fix it', truncated: false, offset: 0, total_bytes: 6 },
      }),
    );
    factory.last.receive(
      eventFrame(12, {
        type: 'text_delta',
        text: 'the answer',
        timing: { turn_id: 'turn-1' },
      }),
    );
    await flush();
    expect(store.getState().attached?.live?.text).toBe('the answer');

    factory.last.receive(
      eventFrame(13, {
        type: 'turn_finished',
        turn_id: 'turn-1',
        timing: { turn_id: 'turn-1', outcome: 'completed' },
      }),
    );
    await flush();

    // One page request, without a cursor: the transcript tail.
    const history = factory.last.framesOf('get_history');
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      thread_id: 'thread-1',
      registration_epoch: 3,
      operation: { type: 'get_history', limit: 25 },
    });
    // The encoder writes an absent cursor as null; both mean "from the tail".
    expect((history[0]?.operation as { cursor?: string | null }).cursor ?? undefined).toBeUndefined();

    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('get_history')[0], {
        type: 'history',
        history_revision: 'h1',
        messages: [
          {
            message_id: 'm1',
            role: 'user',
            content: { text: 'Fix it', truncated: false, offset: 0, total_bytes: 6 },
          },
          {
            message_id: 'm2',
            role: 'assistant',
            content: { text: 'the answer', truncated: false, offset: 0, total_bytes: 10 },
          },
        ],
        next_cursor: 'm0@h1',
      }),
    );
    await flush();

    expect(store.getState().attached?.transcript.map((message) => message.messageId)).toEqual([
      'm1',
      'm2',
    ]);
    // The pages the user already walked are not moved by a tail read.
    expect(store.getState().attached?.historyCursor).toBe('tail@h1');
  });

  it('leaves the state alone when the app is not attached to that thread', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await attached(factory);
    const before = store.getState().attached;

    await expect(target.refreshTail('thread-other')).resolves.toBeUndefined();
    expect(factory.last.framesOf('get_history')).toEqual([]);
    expect(store.getState().attached).toBe(before);
  });
});

describe('detach and attach ordering', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('calls off a detach when the same thread is selected again before it is sent', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await attached(factory);

    // A screen unmounts (detaching) and the same thread opens again on the
    // next commit, before the deferred detach went out.
    void target.detachThread();
    const selecting = target.selectThread('thread-1');
    await flush();

    expect(factory.last.framesOf('detach_thread')).toEqual([]);
    answerLatestAttach(factory.last);
    await selecting;
    await flush();

    expect(store.getState().attached?.threadId).toBe('thread-1');
  });

  it('waits for a detach that already went out before attaching again', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await attached(factory);

    void target.detachThread();
    await flush();
    expect(factory.last.framesOf('detach_thread')).toHaveLength(1);

    // The user comes back while the detach is still unanswered: the attach
    // waits, so the host cannot apply the two out of order.
    const selecting = target.selectThread('thread-1');
    await flush();
    expect(factory.last.framesOf('attach_thread')).toHaveLength(1);

    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('detach_thread')[0], { type: 'detached' }),
    );
    await flush();
    expect(factory.last.framesOf('attach_thread')).toHaveLength(2);

    answerLatestAttach(factory.last);
    await selecting;
    await flush();

    expect(store.getState().attached?.threadId).toBe('thread-1');
  });
});
