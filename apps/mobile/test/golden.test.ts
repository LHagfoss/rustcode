/**
 * Every golden frame of the remote protocol decodes, and every request shape
 * this client sends matches its golden counterpart.
 *
 * The frames under `test/fixtures/golden/frames` are in the protocol's v1
 * session names; the decoders must accept those as well as the thread names the
 * app asks for. See `test/fixtures/golden/README.md` for where they come from.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { OutgoingRequest } from '@/remote/protocol';
import type { DecodedResultExpectation } from './support/decoded';
import { goldenDir, json, names, onlyNulls } from './support/decoded';
import {
  decodeFrame,
  decodeHandshakeResponse,
  decodeQrPayload,
  encodeHandshake,
  encodeRequest,
} from '@/remote/wire';

const frameFiles = readdirSync(join(goldenDir, 'frames')).filter((file) => file.endsWith('.json'));

describe('golden host frames', () => {
  it('decodes every file in golden/frames', () => {
    expect(frameFiles.length).toBeGreaterThan(50);
    for (const file of frameFiles) {
      const raw = readFileSync(join(goldenDir, 'frames', file), 'utf8');
      const frame = decodeFrame(raw);
      const expected = expectation(file);
      expect(frame.kind, file).toBe(expected.kind);
      if (frame.kind === 'response' && expected.kind === 'response') {
        expect(frame.response.result.type, file).not.toBe('unknown');
        expect(frame.response.result.type, file).toBe(expected.resultType);
        expect(frame.response.requestId, file).not.toBe('');
      }
      if (frame.kind === 'event' && expected.kind === 'event') {
        expect(frame.event.type, file).not.toBe('unknown');
        expect(frame.event.type, file).toBe(expected.eventType);
        expect(frame.threadId, file).not.toBe('');
        expect(typeof frame.sequence, file).toBe('number');
      }
      if (frame.kind === 'threads') {
        expect(frame.threads.length, file).toBeGreaterThan(0);
        expect(frame.gatewayId, file).not.toBe('');
      }
    }
  });

  it('reads a v1 name in an enum as its thread name', () => {
    const sessionClosed = decodeFrame(
      readFileSync(join(goldenDir, 'frames', 'event_session_closed.json'), 'utf8'),
    );
    expect(sessionClosed.kind).toBe('event');
    if (sessionClosed.kind !== 'event') return;
    expect(sessionClosed.event).toEqual({ type: 'thread_closed', reason: 'sharing_disabled' });

    const stale = decodeFrame(
      readFileSync(join(goldenDir, 'frames', 'response_error_stale_session.json'), 'utf8'),
    );
    expect(stale.kind).toBe('response');
    if (stale.kind !== 'response') return;
    expect(stale.response.result).toMatchObject({ type: 'error', code: 'stale_thread' });
  });

  it('keeps the snapshot watermark, its cursor and its identity', () => {
    const frame = decodeFrame(
      readFileSync(join(goldenDir, 'frames', 'response_attached.json'), 'utf8'),
    );
    if (frame.kind !== 'response' || frame.response.result.type !== 'attached') {
      throw new Error('expected an attached result');
    }
    const { snapshot, resync } = frame.response.result;
    expect(resync).toBeUndefined();
    expect(snapshot.sequence).toBe(412);
    expect(snapshot.snapshotId).toBe('snapshot-example');
    expect(snapshot.historyCursor).toBe('60@h2');
    expect(snapshot.thread.threadId).toBe('5f0c2d9e-7a41-4c1b-9d55-0b6c1f2a3e44');
    expect(snapshot.thread.activity).toBe('awaiting_approval');
    expect(snapshot.pendingApproval?.actions).toHaveLength(2);
    expect(snapshot.pendingApproval?.actions[1]?.details.truncated).toBe(true);
  });

  it('decodes the listed threads of a push frame', () => {
    const frame = decodeFrame(readFileSync(join(goldenDir, 'frames', 'sessions.json'), 'utf8'));
    if (frame.kind !== 'threads') throw new Error('expected a threads frame');
    expect(frame.threads.map((thread) => thread.health)).toEqual(['live', 'unresponsive']);
    expect(frame.threads[0]?.attention.approval).toBe(true);
  });

  it('decodes an unknown event type as unknown instead of failing', () => {
    const frame = decodeFrame({
      kind: 'event',
      protocol_version: 1,
      thread_id: 'thread-1',
      registration_epoch: 1,
      sequence: 7,
      generation: 1,
      event: { type: 'thought_streamed', text: 'hmm' },
    });
    expect(frame.kind).toBe('event');
    if (frame.kind !== 'event') return;
    expect(frame.event).toEqual({ type: 'unknown', rawType: 'thought_streamed' });
    expect(frame.sequence).toBe(7);
  });

  it('keeps a harness a newer host names, and leaves it out when it does not', () => {
    const frame = decodeFrame({
      kind: 'threads',
      protocol_version: 1,
      gateway_id: 'gw',
      threads: [
        {
          thread_id: 't1',
          registration_epoch: 1,
          title: 'x',
          model: 'gpt-5.5',
          harness: 'codex',
          activity: 'idle',
          attention: { approval: false, question: false },
          health: 'live',
        },
        {
          thread_id: 't2',
          registration_epoch: 1,
          title: 'y',
          model: 'gpt-5.5',
          activity: 'idle',
          attention: { approval: false, question: false },
          health: 'live',
        },
      ],
    });
    if (frame.kind !== 'threads') throw new Error('expected a threads frame');
    expect(frame.threads[0]?.harness).toBe('codex');
    expect(frame.threads[1]?.harness).toBeUndefined();
  });

  it('decodes an unknown enum value as unknown', () => {
    const frame = decodeFrame({
      kind: 'threads',
      protocol_version: 1,
      gateway_id: 'gw',
      threads: [
        {
          thread_id: 't1',
          registration_epoch: 1,
          title: 'x',
          model: 'm',
          activity: 'dreaming',
          attention: { approval: false, question: false },
          health: 'hibernating',
        },
      ],
    });
    if (frame.kind !== 'threads') throw new Error('expected a threads frame');
    expect(frame.threads[0]?.activity).toBe('unknown');
    expect(frame.threads[0]?.health).toBe('unknown');
  });

  it('rejects a frame that is not an object', () => {
    expect(() => decodeFrame('[]')).toThrow();
    expect(() => decodeFrame('not json')).toThrow();
  });
});

describe('golden handshake frames', () => {
  it('decodes every answer in golden/handshake/responses', () => {
    const files = readdirSync(join(goldenDir, 'handshake', 'responses')).filter((file) =>
      file.endsWith('.json'),
    );
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const response = decodeHandshakeResponse(
        readFileSync(join(goldenDir, 'handshake', 'responses', file), 'utf8'),
      );
      const expectedType = file.startsWith('error_')
        ? 'error'
        : file.startsWith('paired')
          ? 'paired'
          : file.startsWith('described')
            ? 'described'
            : 'authenticated';
      expect(response.type, file).toBe(expectedType);
      if (response.type === 'error' && file !== 'error_rate_limited.json') {
        expect(response.code, file).not.toBe('unknown');
      }
    }
  });

  it('keeps the token of a paired answer and the negotiated names', () => {
    const response = decodeHandshakeResponse(
      readFileSync(join(goldenDir, 'handshake', 'responses', 'paired.json'), 'utf8'),
    );
    if (response.type !== 'paired') throw new Error('expected `paired`');
    expect(response.token).toBe('ZXhhbXBsZS1kZXZpY2UtdG9rZW4tbm90LXJlYWw');
    expect(response.wireNames).toBeUndefined();
    expect(response.expiresAt).toBe('2026-08-22T09:15:00Z');

    const threaded = decodeHandshakeResponse(
      readFileSync(
        join(goldenDir, 'handshake', 'responses', 'authenticated_thread_names.json'),
        'utf8',
      ),
    );
    expect(threaded.type).toBe('authenticated');
    if (threaded.type !== 'authenticated') return;
    expect(threaded.wireNames).toBe('thread');
  });

  it('decodes the pairing QR payload', () => {
    const payload = decodeQrPayload(
      readFileSync(join(goldenDir, 'pairing_qr.json'), 'utf8'),
    );
    expect(payload).toEqual({
      protocolVersion: 1,
      address: '100.92.13.44:17879',
      gatewayId: 'gw-8e1f4b7a',
      credential: 'q0lYc1o3bXJ3T2d5d0l2Rk5kU2tqeTZqZ0Z2ZUo0V2s',
      hostName: 'studio',
      alternates: ['192.168.1.20:17879'],
      sealedKey: 'MeAwP9ZBjS-MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2I',
    });
  });
});

describe('request encoding', () => {
  const cases = readdirSync(join(goldenDir, 'requests'))
    .filter((file) => file.endsWith('.json'))
    .map((file) => ({ file, json: json(join(goldenDir, 'requests', file)) }))
    .map((entry) => ({ ...entry, request: outgoing(entry.json) }))
    .filter((entry): entry is { file: string; json: Record<string, unknown>; request: OutgoingRequest } =>
      entry.request !== undefined,
    );

  it('covers the operations this client sends', () => {
    const covered = cases.map((entry) => entry.request.operation.type);
    for (const operation of [
      'list_threads',
      'subscribe_threads',
      'attach_thread',
      'detach_thread',
      'get_history',
      'get_content',
      'get_changes',
      'submit_prompt',
      'steer',
      'queue',
      'cancel_turn',
      'cancel_question',
      'answer_question',
      'resolve_approval',
      'get_request_status',
      'list_directories',
      'create_thread',
      'get_usage',
      'get_settings',
      'set_settings',
      'pin_thread',
      'unpin_thread',
      'settle_thread',
      'unsettle_thread',
    ]) {
      expect(covered, operation).toContain(operation);
    }
  });

  it('matches the golden request after translating to the thread names', () => {
    for (const entry of cases) {
      const encoded = JSON.parse(
        encodeRequest(entry.request, { threadNames: true }),
      ) as Record<string, unknown>;
      expect(onlyNulls(encoded), entry.file).toEqual(onlyNulls(names(entry.json)));
    }
  });

  it('matches the golden request verbatim in the v1 session names', () => {
    for (const entry of cases) {
      const encoded = JSON.parse(
        encodeRequest(entry.request, { threadNames: false }),
      ) as Record<string, unknown>;
      expect(onlyNulls(encoded), entry.file).toEqual(onlyNulls(entry.json));
    }
  });

  it('names the thread envelope field for the negotiated mode', () => {
    const request = {
      requestId: 'req-1',
      threadId: 'thread-1',
      registrationEpoch: 3,
      operation: { type: 'attach_thread' as const },
    };
    const threaded = JSON.parse(encodeRequest(request, { threadNames: true }));
    expect(threaded).toMatchObject({
      thread_id: 'thread-1',
      operation: { type: 'attach_thread' },
    });
    const v1 = JSON.parse(encodeRequest(request, { threadNames: false }));
    expect(v1).toMatchObject({ session_id: 'thread-1', operation: { type: 'attach_session' } });
    expect(v1.thread_id).toBeUndefined();
  });

  it('asks for thread names and protocol version 1 in a handshake', () => {
    const golden = json(join(goldenDir, 'handshake', 'requests', 'authenticate_thread_names.json'));
    const encoded = JSON.parse(
      encodeHandshake({
        type: 'authenticate',
        protocolVersion: 1,
        deviceId: String(golden.device_id),
        token: String(golden.token),
      }),
    ) as Record<string, unknown>;
    expect(encoded).toEqual(golden);
  });

  it('sends creation options only when the picker produced them', () => {
    const encode = (operation: OutgoingRequest['operation']) =>
      JSON.parse(encodeRequest({ requestId: 'req-1', operation }, { threadNames: true }))
        .operation as Record<string, unknown>;
    expect(encode({ type: 'create_thread', path: '/Users/dev/parser' })).toEqual({
      type: 'create_thread',
      path: '/Users/dev/parser',
    });
    expect(
      encode({
        type: 'create_thread',
        path: '/Users/dev/parser',
        harness: 'codex',
        model: 'gpt-5.5',
      }),
    ).toEqual({
      type: 'create_thread',
      path: '/Users/dev/parser',
      harness: 'codex',
      model: 'gpt-5.5',
    });
  });
});

/** Which kind, result or event each frame file must decode to. */
function expectation(file: string): DecodedResultExpectation {
  const name = file.replace(/\.json$/, '');
  if (name === 'sessions') return { kind: 'threads' };
  if (name.startsWith('event_')) {
    const eventType = name
      .replace(/^event_/, '')
      // The file is named after what it demonstrates; its event type is the
      // clock update that a `text_delta` with empty text carries.
      .replace('clock_update', 'text_delta')
      // A failed logical turn ends with `turn_finished`; `timing.outcome`
      // says it failed.
      .replace('turn_failed', 'turn_finished')
      .replace('session_closed', 'thread_closed');
    return { kind: 'event', eventType };
  }
  const resultFile = name.replace(/^response_/, '');
  if (resultFile.startsWith('error_')) {
    return { kind: 'response', resultType: 'error' };
  }
  if (resultFile.startsWith('request_status')) {
    return { kind: 'response', resultType: 'request_status' };
  }
  const knownResults = [
    'approval_resolved',
    'attached',
    'attached_resync',
    'changes',
    'command_executed',
    'content',
    'detached',
    'directories',
    'history',
    'image_upload_progress',
    'image_uploaded',
    'prompt_accepted',
    'question_answered',
    'question_cancelled',
    'resumed',
    'saved_sessions',
    'session_created',
    'session_resumed',
    'session_settings_updated',
    'sessions',
    'settings',
    'share_accepted',
    'share_denied',
    'share_request_sent',
    'thread_pinned',
    'thread_settled',
    'turn_cancelled',
    'usage',
  ];
  if (!knownResults.includes(resultFile)) {
    throw new Error(`the test table does not know ${file}`);
  }
  const resultType = names(resultFile) as string;
  return { kind: 'response', resultType };
}

/**
 * Builds the request this client would send for a golden request, or
 * `undefined` for an operation it does not send yet.
 */
function outgoing(golden: Record<string, unknown>): OutgoingRequest | undefined {
  const operation = golden.operation as Record<string, unknown>;
  const threadId = (golden.session_id ?? golden.thread_id) as string | undefined;
  const base = {
    requestId: String(golden.request_id),
    threadId,
    registrationEpoch: golden.registration_epoch as number | undefined,
  };
  const type = names(String(operation.type)) as string;
  switch (type) {
    case 'list_threads':
      return { ...base, operation: { type: 'list_threads' } };
    case 'subscribe_threads':
      return { ...base, operation: { type: 'subscribe_threads' } };
    case 'attach_thread': {
      const resume = operation.resume as Record<string, unknown> | undefined;
      return {
        ...base,
        operation: resume
          ? {
              type: 'attach_thread',
              resume: {
                gatewayId: String(resume.gateway_id),
                instanceId: resume.instance_id as string | undefined,
                lastSequence: resume.last_sequence as number,
                snapshotId: resume.snapshot_id as string | undefined,
              },
            }
          : { type: 'attach_thread' },
      };
    }
    case 'detach_thread':
      return { ...base, operation: { type: 'detach_thread' } };
    case 'get_history':
      return {
        ...base,
        operation: {
          type: 'get_history',
          cursor: (operation.cursor as string | null) ?? undefined,
          limit: operation.limit as number,
        },
      };
    case 'get_content':
      return {
        ...base,
        operation: {
          type: 'get_content',
          contentId: String(operation.content_id),
          offset: operation.offset as number,
          maxBytes: operation.max_bytes as number,
        },
      };
    case 'submit_prompt':
    case 'steer':
    case 'queue':
      return { ...base, operation: { type, prompt: String(operation.prompt) } };
    case 'cancel_turn':
      return { ...base, operation: { type: 'cancel_turn', turnId: String(operation.turn_id) } };
    case 'cancel_question':
      return {
        ...base,
        operation: { type: 'cancel_question', questionId: String(operation.question_id) },
      };
    case 'answer_question': {
      const answer = operation.answer as Record<string, unknown>;
      return {
        ...base,
        operation: {
          type: 'answer_question',
          questionId: String(operation.question_id),
          answer:
            answer.type === 'selected'
              ? { type: 'selected', options: answer.options as string[] }
              : { type: 'custom', text: String(answer.text) },
        },
      };
    }
    case 'resolve_approval':
      return {
        ...base,
        operation: {
          type: 'resolve_approval',
          batchId: String(operation.batch_id),
          choice: operation.choice as 'approve' | 'deny',
        },
      };
    case 'get_changes':
      return { ...base, operation: { type: 'get_changes' } };
    case 'get_usage':
      return { ...base, operation: { type: 'get_usage' } };
    case 'get_settings':
      return { ...base, operation: { type: 'get_settings' } };
    case 'set_settings': {
      const settings = operation.settings as Record<string, unknown>;
      return {
        ...base,
        operation: {
          type: 'set_settings',
          settings: {
            ...(settings.harness === undefined ? {} : { harness: String(settings.harness) }),
            ...(settings.model === undefined ? {} : { model: String(settings.model) }),
            ...(settings.effort === undefined ? {} : { effort: String(settings.effort) }),
          },
        },
      };
    }
    case 'pin_thread':
    case 'unpin_thread':
    case 'settle_thread':
    case 'unsettle_thread':
      // The thread is named in the operation, not the envelope.
      return {
        ...base,
        threadId: undefined,
        operation: { type, threadId: String(operation.session_id ?? '') },
      };
    case 'get_request_status':
      return {
        ...base,
        operation: {
          type: 'get_request_status',
          targetRequestId: String(operation.target_request_id),
        },
      };
    case 'list_directories':
      return { ...base, operation: { type: 'list_directories' } };
    case 'create_thread':
      return { ...base, operation: { type: 'create_thread', path: String(operation.path) } };
    default:
      return undefined;
  }
}
