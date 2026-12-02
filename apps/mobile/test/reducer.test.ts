/**
 * The reducer is where the protocol's sequencing rules live, so these tests
 * work them: snapshots replace, events advance one by one, a gap is not patched
 * over, and nothing between `resync_required` and its snapshot is applied.
 */
import { describe, expect, it } from 'vitest';

import {
  EMPTY_THREAD_LIST,
  type AttachedThreadState,
  applyEventFrame,
  applyThreads,
  attachedFromSnapshot,
  withHistory,
  withTail,
} from '@/remote/reducer';
import type { EventFrame, RemoteEvent } from '@/remote/protocol';
import { decodeFrame } from '@/remote/wire';

function attachedState(): AttachedThreadState {
  const frame = decodeFrame({
    kind: 'response',
    protocol_version: 1,
    request_id: 'req-1',
    result: {
      type: 'attached',
      gateway_id: 'gw-test',
      instance_id: 'inst-test',
      snapshot: {
        snapshot_id: 'snapshot-1',
        sequence: 10,
        generation: 1,
        thread: {
          thread_id: 'thread-1',
          registration_epoch: 3,
          title: 'Fix the parser',
          model: 'gpt-5.5',
          activity: 'running',
          attention: { approval: false, question: false },
          health: 'live',
        },
        transcript: [],
        history_revision: 'h1',
        history_cursor: 'tail@h1',
        pending_prompts: [],
        subagents: [],
        background_tasks: [],
        omitted: { tools: 0, subagents: 0, pending_prompts: 0, background_tasks: 0 },
      },
    },
  });
  if (frame.kind !== 'response' || frame.response.result.type !== 'attached') {
    throw new Error('fixture did not decode');
  }
  return attachedFromSnapshot(frame.response.result);
}

function eventFrame(sequence: number, event: RemoteEvent): EventFrame {
  return {
    kind: 'event',
    threadId: 'thread-1',
    registrationEpoch: 3,
    sequence,
    generation: 1,
    event,
  };
}

function applied(state: AttachedThreadState, sequence: number, event: RemoteEvent) {
  return applyEventFrame(state, eventFrame(sequence, event));
}

describe('thread list', () => {
  it('is replaced by the list the host pushed', () => {
    const first = applyThreads(undefined, {
      gatewayId: 'gw',
      instanceId: 'inst',
      subscribed: true,
      threads: [
        {
          threadId: 'a',
          registrationEpoch: 1,
          title: 'A',
          model: 'm',
          activity: 'idle',
          attention: { approval: false, question: false },
          health: 'live',
        },
      ],
      capabilities: ['saved_threads'],
    });
    expect(first.threads).toHaveLength(1);
    expect(first.capabilities).toEqual(['saved_threads']);

    const second = applyThreads(first, {
      gatewayId: 'gw',
      threads: [],
      subscribed: true,
    });
    expect(second.threads).toEqual([]);
    // A push carries no capabilities; the held ones stand.
    expect(second.capabilities).toEqual(['saved_threads']);
    expect(second).not.toBe(first);
  });

  it('starts empty', () => {
    expect(EMPTY_THREAD_LIST.threads).toEqual([]);
  });
});

describe('attached thread', () => {
  it('starts at the snapshot watermark with the snapshot identity', () => {
    const state = attachedState();
    expect(state.sequence).toBe(10);
    expect(state.snapshotId).toBe('snapshot-1');
    expect(state.threadId).toBe('thread-1');
    expect(state.needsAttach).toBeNull();
  });

  it('appends a running turn from its events', () => {
    let state = attachedState();
    state = applied(state, 11, {
      type: 'turn_started',
      turnId: 'turn-1',
      prompt: { text: 'Run the tests', truncated: false, offset: 0, totalBytes: 13 },
    });
    expect(state.live?.turnId).toBe('turn-1');
    expect(state.sequence).toBe(11);

    state = applied(state, 12, { type: 'text_delta', text: 'Looking ' });
    state = applied(state, 13, { type: 'text_delta', text: 'at the parser.' });
    expect(state.live?.text).toBe('Looking at the parser.');

    state = applied(state, 14, {
      type: 'tool_started',
      tool: { id: 'call-1', name: 'view_file', detail: 'src/parser.rs', state: 'running' },
    });
    state = applied(state, 15, {
      type: 'tool_finished',
      id: 'call-1',
      success: true,
      pending: false,
      content: { text: 'ok', truncated: false, offset: 0, totalBytes: 2 },
    });
    expect(state.live?.tools).toEqual([
      { id: 'call-1', name: 'view_file', detail: 'ok', state: 'succeeded' },
    ]);
    expect(state.sequence).toBe(15);
  });

  it('clears the live turn when the turn ends', () => {
    let state = attachedState();
    state = applied(state, 11, {
      type: 'turn_started',
      turnId: 'turn-1',
      prompt: { text: 'go', truncated: false, offset: 0, totalBytes: 2 },
    });
    state = applied(state, 12, { type: 'text_delta', text: 'done' });
    state = applied(state, 13, {
      type: 'turn_finished',
      turnId: 'turn-1',
      timing: { turnId: 'turn-1', startedAt: '2026-01-01T00:00:00Z', outcome: 'completed' },
    });
    expect(state.live).toBeNull();
    expect(state.lastTurn?.outcome).toBe('completed');
  });

  it('tracks pending approvals and questions', () => {
    let state = attachedState();
    state = applied(state, 11, {
      type: 'approval_requested',
      approval: { batchId: 'batch-1', actions: [] },
    });
    expect(state.pendingApproval?.batchId).toBe('batch-1');
    state = applied(state, 12, { type: 'approval_resolved', batchId: 'batch-1' });
    expect(state.pendingApproval).toBeUndefined();

    state = applied(state, 13, {
      type: 'question_requested',
      question: {
        questionId: 'q-1',
        header: 'Branch',
        text: 'Which?',
        options: [{ label: 'main' }],
        multiple: false,
        position: 1,
        chainLength: 1,
      },
    });
    expect(state.pendingQuestion?.questionId).toBe('q-1');
    state = applied(state, 14, { type: 'question_resolved', questionId: 'q-1' });
    expect(state.pendingQuestion).toBeUndefined();
  });

  it('replaces a subagent in place', () => {
    let state = attachedState();
    const subagent = {
      id: 2,
      name: 'explorer',
      task: { text: 'find callers', truncated: false, offset: 0, totalBytes: 12 },
      status: 'running' as const,
      activeTurn: true,
      depth: 1,
      messageCount: 3,
    };
    state = applied(state, 11, { type: 'subagent_updated', subagent });
    state = applied(state, 12, {
      type: 'subagent_updated',
      subagent: { ...subagent, status: 'completed', messageCount: 9 },
    });
    expect(state.subagents).toHaveLength(1);
    expect(state.subagents[0]?.status).toBe('completed');
    expect(state.subagents[0]?.messageCount).toBe(9);
  });

  it('advances the sequence for an event type it does not know', () => {
    const state = applied(attachedState(), 11, { type: 'unknown', rawType: 'thought_streamed' });
    expect(state.sequence).toBe(11);
    expect(state.needsAttach).toBeNull();
    expect(state.live).toBeNull();
  });

  it('ignores a duplicate sequence', () => {
    const state = attachedState();
    const once = applied(state, 11, { type: 'text_delta', text: 'a' });
    const twice = applied(once, 11, { type: 'text_delta', text: 'b' });
    expect(twice).toBe(once);
  });

  it('does not patch over a gap: it asks for a fresh attach', () => {
    const state = attachedState();
    const gap = applied(state, 13, { type: 'text_delta', text: 'lost two events' });
    expect(gap.needsAttach).toBe('sequence_gap');
    expect(gap.sequence).toBe(10);
    expect(gap.live).toBeNull();
  });

  it('holds everything between a resync notice and its snapshot', () => {
    let state = attachedState();
    state = applied(state, 10, { type: 'resync_required', reason: 'lagged' });
    expect(state.awaitingSnapshot).toBe(true);

    const held = applied(state, 11, { type: 'text_delta', text: 'untrusted' });
    expect(held).toBe(state);

    state = applied(state, 11, {
      type: 'snapshot',
      snapshot: {
        snapshotId: 'snapshot-2',
        sequence: 11,
        generation: 1,
        thread: {
          threadId: 'thread-1',
          registrationEpoch: 3,
          title: 'Fix the parser',
          model: 'gpt-5.5',
          activity: 'idle',
          attention: { approval: false, question: false },
          health: 'live',
        },
        transcript: [],
        historyRevision: 'h1',
        pendingPrompts: [],
        subagents: [],
        backgroundTasks: [],
        omitted: { tools: 0, subagents: 0, pendingPrompts: 0, backgroundTasks: 0 },
        capabilities: [],
      },
    });
    expect(state.awaitingSnapshot).toBe(false);
    expect(state.needsAttach).toBeNull();
    expect(state.snapshotId).toBe('snapshot-2');
    expect(state.sequence).toBe(11);
  });

  it('lets a close and a second resync notice through while a snapshot is pending', () => {
    let state = attachedState();
    state = applied(state, 10, { type: 'resync_required', reason: 'lagged' });
    expect(state.awaitingSnapshot).toBe(true);

    // The window the client waits in can lose more events, and the thread can
    // end: both describe the thread itself, so neither is held back.
    state = applied(state, 10, { type: 'resync_required', reason: 'history_changed' });
    expect(state.awaitingSnapshot).toBe(true);
    expect(state.needsAttach).toBe('history_changed');

    state = applied(state, 10, { type: 'thread_closed', reason: 'sharing_disabled' });
    expect(state.closed).toBe('sharing_disabled');
  });

  it('does not consume a sequence for a snapshot, a resync notice or a close', () => {
    const state = applied(attachedState(), 10, { type: 'thread_closed', reason: 'owner_exited' });
    expect(state.closed).toBe('owner_exited');
    expect(state.sequence).toBe(10);
    // A closed thread accepts nothing more.
    expect(applied(state, 11, { type: 'text_delta', text: 'x' })).toBe(state);
  });

  it('ignores events of another thread', () => {
    const state = attachedState();
    const other: EventFrame = { ...eventFrame(11, { type: 'text_delta', text: 'x' }), threadId: 'thread-2' };
    expect(applyEventFrame(state, other)).toBe(state);
  });

  it('puts an older history page in front, without duplicates', () => {
    let state = attachedState();
    state = applied(state, 11, {
      type: 'snapshot',
      snapshot: {
        snapshotId: 'snapshot-1',
        sequence: 11,
        generation: 1,
        thread: state.thread,
        transcript: [
          {
            messageId: 'm3',
            role: 'assistant',
            content: { text: 'newest', truncated: false, offset: 0, totalBytes: 6 },
          },
        ],
        historyRevision: 'h2',
        pendingPrompts: [],
        subagents: [],
        backgroundTasks: [],
        omitted: { tools: 0, subagents: 0, pendingPrompts: 0, backgroundTasks: 0 },
        capabilities: [],
      },
    });

    const next = withHistory(state, {
      historyRevision: 'h2',
      messages: [
        {
          messageId: 'm1',
          role: 'user',
          content: { text: 'oldest', truncated: false, offset: 0, totalBytes: 6 },
        },
        {
          messageId: 'm3',
          role: 'assistant',
          content: { text: 'newest', truncated: false, offset: 0, totalBytes: 6 },
        },
      ],
      nextCursor: 'm1@h2',
    });
    expect(next.transcript.map((message) => message.messageId)).toEqual(['m1', 'm3']);
    expect(next.historyCursor).toBe('m1@h2');
  });

  it('replaces the tail from the newest page and keeps the older-page cursor', () => {
    const oldest = {
      messageId: 'm1',
      role: 'user' as const,
      content: { text: 'go', truncated: false, offset: 0, totalBytes: 2 },
    };
    const answer = {
      messageId: 'm2',
      role: 'assistant' as const,
      content: { text: 'the answer', truncated: false, offset: 0, totalBytes: 10 },
    };
    // The app has walked one older page, so its cursor points at that page.
    let state = withHistory(attachedState(), {
      historyRevision: 'h1',
      messages: [oldest],
      nextCursor: 'm0@h1',
    });

    // The tail page holds the older message the app already has plus the one
    // the turn just made durable.
    state = withTail(state, {
      historyRevision: 'h1',
      messages: [oldest, answer],
      nextCursor: 'm0@h1',
    });

    expect(state.transcript.map((message) => message.messageId)).toEqual(['m1', 'm2']);
    // The new page begins where the app already was: nothing older moved.
    expect(state.historyCursor).toBe('m0@h1');
  });

  it('appends a newest page that starts after everything held', () => {
    const first = withTail(attachedState(), {
      historyRevision: 'h1',
      messages: [
        {
          messageId: 'm1',
          role: 'user',
          content: { text: 'go', truncated: false, offset: 0, totalBytes: 2 },
        },
      ],
    });
    const next = withTail(first, {
      historyRevision: 'h1',
      messages: [
        {
          messageId: 'm2',
          role: 'assistant',
          content: { text: 'done', truncated: false, offset: 0, totalBytes: 4 },
        },
      ],
    });
    expect(next.transcript.map((message) => message.messageId)).toEqual(['m1', 'm2']);
    expect(next.historyCursor).toBe(first.historyCursor);
  });

  it('does not merge a page from another history revision', () => {
    const state = attachedState();
    const next = withTail(state, {
      historyRevision: 'h2',
      messages: [
        {
          messageId: 'm1',
          role: 'assistant',
          content: { text: 'rewritten', truncated: false, offset: 0, totalBytes: 9 },
        },
      ],
    });
    expect(next).toBe(state);
  });
});
