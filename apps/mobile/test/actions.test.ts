/**
 * The actions a screen sends to one thread: each names the thread (and the
 * turn, batch or question the host checks), carries the epoch the app holds,
 * and — where the contract has one — matches the golden request frame.
 *
 * The mutation book is `remote/client.ts` and `test/reconnect.test.ts`; here the
 * focus is the shape on the wire, the typed errors, and the capability flags.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ConnectionActionError,
  ConnectionManager,
  type HostCredentials,
} from '@/connection/manager';
import { createConnectionStore } from '@/connection/store';
import { RemoteClientError } from '@/remote/client';
import {
  FakeTransportFactory,
  attachedResult,
  authenticatedFrame,
  flush,
  responseFrame,
  snapshot,
  threadInfo,
  threadsResult,
} from './support/fake-transport';
import { goldenDir, json, names, onlyNulls } from './support/decoded';

const host: HostCredentials = {
  address: '100.92.13.44:17879',
  deviceId: 'device-test',
  token: 'token',
  gatewayId: 'gw-test',
};

const THREAD_ID = '5f0c2d9e-7a41-4c1b-9d55-0b6c1f2a3e44';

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

/** A ready manager whose one shared thread is the golden thread, epoch 3. */
async function ready(factory: FakeTransportFactory) {
  const made = manager(factory);
  made.manager.start(host);
  factory.last.open();
  await flush();
  factory.last.receive(authenticatedFrame());
  await flush();

  const threadsId = factory.last.requestIdsOf('subscribe_threads')[0];
  if (!threadsId) throw new Error('no subscribe_threads frame was sent');
  factory.last.receive(
    responseFrame(
      threadsId,
      threadsResult([
        threadInfo({
          thread_id: THREAD_ID,
          registration_epoch: 3,
          title: 'Fix the parser',
        }),
      ]),
    ),
  );
  await flush();
  return made;
}

/** Attaches the thread with a running turn and a pending question. */
async function attach(
  factory: FakeTransportFactory,
  target: ConnectionManager,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const selecting = target.selectThread(THREAD_ID);
  await flush();
  const attachId = factory.last.requestIdsOf('attach_thread')[0];
  if (!attachId) throw new Error('no attach_thread frame was sent');
  factory.last.receive(
    responseFrame(
      attachId,
      attachedResult({
        snapshot: snapshot({
          thread: threadInfo({ thread_id: THREAD_ID, registration_epoch: 3 }),
          turn: {
            turn_id: 'turn:48213:12',
            live_response: { text: 'working', truncated: false, offset: 0, total_bytes: 7 },
            tools: [],
            can_steer: true,
          },
          pending_question: {
            question_id: 'question:48213:4',
            header: 'Branch',
            text: 'How should the branch be brought up to date?',
            options: [{ label: 'Rebase onto main' }],
            multiple: false,
            position: 0,
            chain_length: 1,
          },
          ...overrides,
        }),
      }),
    ),
  );
  await selecting;
  await flush();
}

/** One golden request, renamed to the thread names this client speaks. */
function goldenRequest(file: string): Record<string, unknown> {
  return names(json(join(goldenDir, 'requests', `${file}.json`))) as Record<string, unknown>;
}

/**
 * One sent request frame against its golden counterpart. The request id is the
 * only field that cannot match a fixture, and the host omits absent optional
 * fields where the encoder writes null (the schema allows both).
 */
function expectGolden(
  frame: Record<string, unknown> | undefined,
  file: string,
): void {
  if (!frame) throw new Error('the request frame was not sent');
  const expected = { ...goldenRequest(file), request_id: frame.request_id };
  expect(onlyNulls(frame)).toEqual(onlyNulls(expected));
}

/**
 * The error an action refuses with, without throwing synchronously: a
 * promise-returning method must reject, so a caller can catch it like any
 * other request.
 */
async function actionError(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('the action did not fail');
}

describe('thread actions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends a prompt as submit, steer or queue, matching each golden request', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    void target.submitPrompt(THREAD_ID, 'Run the test suite and fix what fails');
    await flush();
    expectGolden(factory.last.framesOf('submit_prompt')[0], 'submit_prompt');

    void target.submitPrompt(THREAD_ID, 'Skip the flaky network test', 'steer');
    await flush();
    expectGolden(factory.last.framesOf('steer')[0], 'steer');

    void target.submitPrompt(THREAD_ID, 'Then open a pull request', 'queue');
    await flush();
    expectGolden(factory.last.framesOf('queue')[0], 'queue');
  });

  it('names the thread envelope and its epoch on every action', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    void target.resolveApproval(THREAD_ID, 'controller:48213:7', 'approve');
    await flush();
    const frame = factory.last.framesOf('resolve_approval')[0];
    expect(frame).toMatchObject({
      thread_id: THREAD_ID,
      registration_epoch: 3,
      operation: { type: 'resolve_approval' },
    });
    expect(frame?.session_id).toBeUndefined();
  });

  it('cancels the turn the attachment holds', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);
    await attach(factory, target);

    void target.cancelTurn(THREAD_ID);
    await flush();
    expectGolden(factory.last.framesOf('cancel_turn')[0], 'cancel_turn');
  });

  it('answers the pending question when no id is given, and a named one otherwise', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);
    await attach(factory, target);

    void target.answerQuestion(THREAD_ID, { type: 'selected', options: ['Rebase onto main'] });
    await flush();
    expectGolden(factory.last.framesOf('answer_question')[0], 'answer_question_selected');

    void target.answerQuestion(
      THREAD_ID,
      { type: 'custom', text: 'Leave the branch as it is' },
      'question:48213:4',
    );
    await flush();
    const frames = factory.last.framesOf('answer_question');
    expectGolden(frames[frames.length - 1], 'answer_question_custom');
  });

  it('resolves an approval batch by its id, matching the golden request', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    void target.resolveApproval(THREAD_ID, 'controller:48213:7', 'approve');
    await flush();
    expectGolden(factory.last.framesOf('resolve_approval')[0], 'resolve_approval');
  });

  it('lists directories, with and without a path', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    void target.listDirectories();
    await flush();
    expectGolden(factory.last.framesOf('list_directories')[0], 'list_directories');

    void target.listDirectories('~/projects');
    await flush();
    const frames = factory.last.framesOf('list_directories');
    expect(frames[1]).toMatchObject({ operation: { type: 'list_directories', path: '~/projects' } });
  });

  it('creates a thread, and prompts the created thread when a prompt is given', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    const created = target.createThread('~/projects');
    await flush();
    expectGolden(factory.last.framesOf('create_thread')[0], 'create_session');

    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('create_thread')[0], {
        type: 'thread_created',
        thread: threadInfo({ thread_id: 'thread-new', registration_epoch: 1 }),
      }),
    );
    await created;
    await flush();
    // No prompt: only the create request left.
    expect(factory.last.framesOf('submit_prompt')).toEqual([]);

    const withPrompt = target.createThread(undefined, 'Fix the parser');
    await flush();
    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('create_thread')[1], {
        type: 'thread_created',
        thread: threadInfo({ thread_id: 'thread-new', registration_epoch: 1 }),
      }),
    );
    await flush();
    // The created thread's prompt is a second request, on the new thread.
    factory.last.receive(
      responseFrame(
        factory.last.requestIdsOf('submit_prompt')[0],
        { type: 'prompt_accepted', disposition: 'started' },
        'applied',
      ),
    );
    await withPrompt;
    await flush();
    const prompt = factory.last.framesOf('submit_prompt')[0];
    expect(prompt).toMatchObject({
      thread_id: 'thread-new',
      registration_epoch: 1,
      operation: { type: 'submit_prompt', prompt: 'Fix the parser' },
    });
  });

  it('answers the created thread when its first prompt never reached the host', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    const creating = target.createThread(undefined, 'Fix the parser');
    await flush();
    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('create_thread')[0], {
        type: 'thread_created',
        thread: threadInfo({ thread_id: 'thread-new', registration_epoch: 1 }),
      }),
    );
    await flush();
    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('submit_prompt')[0], {
        type: 'error',
        code: 'busy',
        message: 'a turn is already running on this thread',
      }),
    );

    // The thread exists: the screen still opens it, with the failure to show.
    const created = await creating;
    expect(created.threadId).toBe('thread-new');
    expect(created.response.result).toMatchObject({ type: 'thread_created' });
    expect(created.promptError).toBeInstanceOf(RemoteClientError);
    expect(created.promptError).toMatchObject({ code: 'busy' });
  });

  it('refuses a thread the host does not share', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    const error = await actionError(() => target.submitPrompt('thread-unknown', 'hello'));
    expect(error).toBeInstanceOf(ConnectionActionError);
    expect(error).toMatchObject({ kind: 'unknown_thread' });
    expect(factory.last.framesOf('submit_prompt')).toEqual([]);
  });

  it('refuses to cancel or answer before the thread is attached', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    expect(await actionError(() => target.cancelTurn(THREAD_ID))).toMatchObject({
      kind: 'no_turn',
    });
    expect(
      await actionError(() =>
        target.answerQuestion(THREAD_ID, { type: 'custom', text: 'yes' }),
      ),
    ).toMatchObject({ kind: 'no_question' });
    expect(factory.last.framesOf('cancel_turn')).toEqual([]);
    expect(factory.last.framesOf('answer_question')).toEqual([]);
  });

  it('refuses every action while not connected', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = manager(factory);

    const error = await actionError(() => target.submitPrompt(THREAD_ID, 'hello'));
    expect(error).toBeInstanceOf(ConnectionActionError);
    expect(error).toMatchObject({ name: 'ConnectionActionError', kind: 'not_connected' });
    expect(factory.connections).toHaveLength(0);
  });

  it('keeps the host refusal typed with its protocol code', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    const submitted = target.submitPrompt(THREAD_ID, 'hello').catch((error) => error);
    await flush();
    factory.last.receive(
      responseFrame(
        factory.last.requestIdsOf('submit_prompt')[0],
        { type: 'error', code: 'busy', message: 'a turn is already running' },
        'rejected',
      ),
    );
    const error = await submitted;
    expect(error).toBeInstanceOf(RemoteClientError);
    expect(error).toMatchObject({ kind: 'rejected', code: 'busy' });
  });

  it('reports the host capabilities from its thread list', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);

    expect(store.getState().capabilities).toEqual(['saved_threads', 'session_changes']);
    expect(target.supports('saved_threads')).toBe(true);
    expect(target.supports('session_changes')).toBe(true);
    expect(target.supports('teleportation')).toBe(false);
  });

  it('reads the attached thread’s changes only from a host that shares them', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);
    await attach(factory, target);

    void target.getChanges(THREAD_ID);
    await flush();
    expectGolden(factory.last.framesOf('get_changes')[0], 'get_changes');

    // A gateway that lists no `session_changes` is not asked at all.
    store.setState({ capabilities: [] });
    const refused = await actionError(() => target.getChanges(THREAD_ID));
    expect(refused).toBeInstanceOf(ConnectionActionError);
    expect(refused).toMatchObject({ kind: 'unsupported' });
    expect(factory.last.framesOf('get_changes')).toHaveLength(1);
  });

  it('refuses to read changes for a thread it has not attached', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);
    const error = await actionError(() => target.getChanges(THREAD_ID));
    expect(error).toBeInstanceOf(Error);
    expect(factory.last.framesOf('get_changes')).toEqual([]);
  });

  it('pairs on a short-lived socket and returns the token without keeping it', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = manager(factory);

    const paired = target.pair({
      address: '100.92.13.44:17879',
      method: 'credential',
      secret: 'q0lYc1o3bXJ3T2d5d0l2Rk5kU2tqeTZqZ0Z2ZUo0V2s',
      deviceName: "Lars's iPhone",
      installId: '6F9619FF-8B86-D011-B42D-00C04FC964FF',
    });
    await flush();
    const connection = factory.last;
    expect(connection.url).toBe('ws://100.92.13.44:17879/');
    connection.open();
    await flush();

    // The pair handshake: the golden `pair` frame, plus the negotiated names.
    expect(connection.frames[0]).toMatchObject({
      type: 'pair',
      protocol_version: 1,
      method: 'credential',
      secret: 'q0lYc1o3bXJ3T2d5d0l2Rk5kU2tqeTZqZ0Z2ZUo0V2s',
      device_name: "Lars's iPhone",
      install_id: '6F9619FF-8B86-D011-B42D-00C04FC964FF',
      wire_names: 'thread',
    });

    connection.receive(
      json(join(goldenDir, 'handshake', 'responses', 'paired.json')),
    );
    const answer = await paired;
    expect(answer).toMatchObject({
      type: 'paired',
      gatewayId: 'gw-8e1f4b7a',
      deviceId: '0011223344556677',
      token: 'ZXhhbXBsZS1kZXZpY2UtdG9rZW4tbm90LXJlYWw',
      hostName: 'studio',
    });
    // Pairing does not become the app's connection, and the socket is closed.
    expect(store.getState().phase).toBe('idle');
    expect(connection.closed).toBe(true);
  });

  it('dismisses a question only when the snapshot lists cancel_question', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);
    await attach(factory, target);

    // The default snapshot carries no capabilities: the action is refused
    // here, not sent and refused by the host.
    const refused = await actionError(() => target.cancelQuestion(THREAD_ID));
    expect(refused).toMatchObject({ kind: 'unsupported' });
    expect(factory.last.framesOf('cancel_question')).toEqual([]);

    const second = new FakeTransportFactory();
    const supported = await ready(second);
    await attach(second, supported.manager, {
      capabilities: ['cancel_question'],
      pending_question: {
        question_id: 'question-1',
        header: 'Branch',
        text: 'How should the branch be brought up to date?',
        options: [{ label: 'Rebase onto main' }],
        multiple: false,
        position: 0,
        chain_length: 1,
      },
    });

    void supported.manager.cancelQuestion(THREAD_ID);
    await flush();
    expectGolden(second.last.framesOf('cancel_question')[0], 'cancel_question');
  });

  it('holds a created thread in the list so it can be attached with its epoch', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target, store } = await ready(factory);

    const creating = target.createThread('~/projects');
    await flush();
    factory.last.receive(
      responseFrame(factory.last.requestIdsOf('create_thread')[0], {
        type: 'thread_created',
        thread: threadInfo({ thread_id: 'thread-new', registration_epoch: 2 }),
      }),
    );
    await creating;
    await flush();

    // The list push may still be on its way; the created thread is held now.
    expect(store.getState().threads.threads.map((entry) => entry.threadId)).toContain(
      'thread-new',
    );

    const selecting = target.selectThread('thread-new');
    await flush();
    const attach = factory.last.framesOf('attach_thread')[0];
    expect(attach).toMatchObject({ thread_id: 'thread-new', registration_epoch: 2 });
    // No epochless attach, and no extra list read for an epoch already held.
    expect(factory.last.requestIdsOf('subscribe_threads')).toHaveLength(1);

    factory.last.receive(
      responseFrame(
        factory.last.requestIdsOf('attach_thread')[0],
        attachedResult({
          snapshot: snapshot({
            thread: threadInfo({ thread_id: 'thread-new', registration_epoch: 2 }),
          }),
        }),
      ),
    );
    await selecting;
    expect(store.getState().attached?.threadId).toBe('thread-new');
  });

  it('reads the list and waits instead of attaching a thread without an epoch', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = await ready(factory);

    const selecting = target.selectThread('thread-2');
    await flush();
    // Neither the attachment nor the list names it yet: ask the host again.
    expect(factory.last.framesOf('attach_thread')).toEqual([]);
    expect(factory.last.requestIdsOf('subscribe_threads')).toHaveLength(2);

    factory.last.receive(
      responseFrame(
        factory.last.requestIdsOf('subscribe_threads')[1],
        threadsResult([
          threadInfo({ thread_id: THREAD_ID, registration_epoch: 3 }),
          threadInfo({ thread_id: 'thread-2', registration_epoch: 7 }),
        ]),
      ),
    );
    await flush();

    const attach = factory.last.framesOf('attach_thread')[0];
    expect(attach).toMatchObject({ thread_id: 'thread-2', registration_epoch: 7 });

    factory.last.receive(
      responseFrame(
        factory.last.requestIdsOf('attach_thread')[0],
        attachedResult({
          snapshot: snapshot({
            thread: threadInfo({ thread_id: 'thread-2', registration_epoch: 7 }),
          }),
        }),
      ),
    );
    await selecting;
  });

  it('rejects instead of throwing synchronously', async () => {
    const factory = new FakeTransportFactory();
    const { manager: target } = manager(factory);

    const calls: (() => Promise<unknown>)[] = [
      () => target.submitPrompt(THREAD_ID, 'hello'),
      () => target.cancelTurn(THREAD_ID),
      () => target.resolveApproval(THREAD_ID, 'batch-1', 'approve'),
      () => target.answerQuestion(THREAD_ID, { type: 'custom', text: 'yes' }),
      () => target.cancelQuestion(THREAD_ID),
      () => target.listDirectories(),
    ];

    for (const call of calls) {
      let promise: Promise<unknown> | undefined;
      expect(() => {
        promise = call();
      }).not.toThrow();
      await expect(promise).rejects.toBeInstanceOf(ConnectionActionError);
    }

    // The attachment's own precondition rejects too, with its plain error.
    let content: Promise<unknown> | undefined;
    expect(() => {
      content = target.getContent('content-1', 0, 10);
    }).not.toThrow();
    await expect(content).rejects.toThrow('no thread is attached');
    expect(factory.connections).toHaveLength(0);
  });
});
