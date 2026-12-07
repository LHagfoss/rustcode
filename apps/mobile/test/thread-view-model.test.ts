/**
 * The thread screen draws rows, not protocol objects, so these tests check the
 * translation: what a message becomes, where a turn's ending goes, what a tool
 * row says while it is collapsed, and the one case the wire leaves open — the
 * answer streamed through `text_delta` and not yet a transcript message.
 */
import { describe, expect, it } from 'vitest';

import type {
  MessageRole,
  MessageTool,
  ThreadInfo,
  TranscriptMessage,
  TurnTiming,
} from '@/remote/protocol';
import type { AttachedThreadState } from '@/remote/reducer';
import {
  type HeldTurn,
  buildTranscriptRows,
  headerStatus,
  heldTurnMissing,
  messageTime,
  nextHeldTurn,
  projectLabel,
  toolDisplayName,
  toolRow,
  toolStateOf,
  toolTarget,
  toolVerb,
} from '@/features/thread/view-model';

const thread: ThreadInfo = {
  threadId: 'thread-1',
  registrationEpoch: 1,
  title: 'Fix the parser',
  workspace: '/Users/lagos/code/rustcode',
  model: 'gpt-5.5',
  activity: 'idle',
  attention: { approval: false, question: false },
  health: 'live',
};

function attached(overrides: Partial<AttachedThreadState> = {}): AttachedThreadState {
  return {
    threadId: 'thread-1',
    registrationEpoch: 1,
    gatewayId: 'gw-1',
    instanceId: 'instance-1',
    sequence: 10,
    generation: 1,
    snapshotId: 'snapshot-1',
    thread,
    transcript: [],
    live: null,
    pendingPrompts: [],
    subagents: [],
    backgroundTasks: [],
    historyRevision: 'h1',
    capabilities: [],
    awaitingSnapshot: false,
    needsAttach: null,
    closed: null,
    ...overrides,
  };
}

let nextMessageId = 0;
function message(
  role: MessageRole,
  text: string,
  extra: Partial<TranscriptMessage> = {},
): TranscriptMessage {
  nextMessageId += 1;
  return {
    messageId: `m${nextMessageId}`,
    role,
    content: { text, truncated: false, offset: 0, totalBytes: text.length },
    ...extra,
  };
}

describe('transcript rows', () => {
  it('turns each role into the row that shows it', () => {
    const rows = buildTranscriptRows(
      attached({
        transcript: [
          message('user', 'fix it', { messageId: 'm1' }),
          message('assistant', 'done', { messageId: 'm2' }),
          {
            messageId: 'm3',
            role: 'tool',
            content: { text: 'exit 0', truncated: false, offset: 0, totalBytes: 6 },
            tool: { name: 'exec', detail: 'npm test\nall good', success: true, pending: false },
          },
          message('system', 'compacted', { messageId: 'm4' }),
        ],
      }),
    );

    expect(rows.map((row) => row.kind)).toEqual(['user', 'assistant', 'tool', 'notice']);
    expect(rows[2]).toEqual({
      kind: 'tool',
      key: 'm3',
      tool: {
        name: 'exec',
        verb: 'Ran',
        target: 'npm test',
        detail: 'npm test\nall good',
        state: 'succeeded',
      },
    });
  });

  it('times a sent message on the quiet line under its bubble', () => {
    const at = new Date(2026, 7, 22, 14, 32, 9);
    const rows = buildTranscriptRows(
      attached({
        transcript: [
          message('user', 'fix it', { messageId: 'm1', timestamp: at.toISOString() }),
          message('user', 'and ship it', { messageId: 'm2' }),
        ],
      }),
    );

    expect(rows[0]).toMatchObject({ kind: 'user', meta: '14:32' });
    // No timestamp, no invented time: the line is left out of the row.
    expect(rows[1]).toMatchObject({ kind: 'user', meta: '' });
    expect(messageTime('not a date')).toBe('');
    expect(messageTime(undefined)).toBe('');
  });

  it('skips messages that carry no text', () => {
    expect(
      buildTranscriptRows(
        attached({ transcript: [message('assistant', '   ', { messageId: 'm1' })] }),
      ),
    ).toEqual([]);
  });

  it('draws a failed turn once, though its timing repeats across messages', () => {
    const timing: TurnTiming = {
      turnId: 'turn-1',
      outcome: 'failed',
      elapsedWorkMs: 4200,
    };
    const rows = buildTranscriptRows(
      attached({
        transcript: [
          message('user', 'go', { messageId: 'm1', turn: timing }),
          message('assistant', 'half', { messageId: 'm2', turn: timing }),
        ],
      }),
    );
    expect(rows.filter((row) => row.kind === 'status')).toEqual([
      { kind: 'status', key: 'turn-1-ending', status: 'failed', text: 'The turn failed after 4s' },
    ]);
  });

  it('shows a working row at the end of a live turn, with its tools and text', () => {
    const rows = buildTranscriptRows(
      attached({
        live: {
          turnId: 'turn-2',
          text: 'streaming',
          tools: [{ id: 't1', name: 'exec', detail: 'npm test', state: 'running' }],
          canSteer: true,
          timing: { turnId: 'turn-2', startedAt: '2025-01-01T00:00:00Z' },
        },
      }),
    );

    expect(rows).toEqual([
      {
        kind: 'tool',
        key: 'live-tool-turn-2-t1',
        tool: { name: 'exec', verb: 'Ran', target: 'npm test', detail: 'npm test', state: 'running' },
      },
      { kind: 'assistant', key: 'live-turn-2', text: 'streaming', streaming: true },
      {
        kind: 'status',
        key: 'working-turn-2',
        status: 'working',
        text: 'Working…',
        startedAt: '2025-01-01T00:00:00Z',
      },
    ]);
  });

  it('says why the subscription ended', () => {
    const rows = buildTranscriptRows(attached({ closed: 'owner_exited' }));
    expect(rows).toEqual([
      {
        kind: 'status',
        key: 'closed',
        status: 'closed',
        text: 'The terminal that hosted this thread exited.',
      },
    ]);
  });

  it('shows a stopped turn', () => {
    const rows = buildTranscriptRows(
      attached({ lastTurn: { turnId: 'turn-3', outcome: 'cancelled' } }),
    );
    expect(rows).toEqual([
      {
        kind: 'status',
        key: 'last-turn-turn-3',
        status: 'cancelled',
        text: 'The turn was stopped',
      },
    ]);
  });
});

describe('the held turn', () => {
  const liveState = (text: string, snapshotId?: string) =>
    attached({
      snapshotId,
      live: { turnId: 'turn-9', text, tools: [], canSteer: true },
    });

  it('holds what the live turn streamed', () => {
    expect(nextHeldTurn(null, liveState('partial', 'snapshot-1'))).toEqual({
      turnId: 'turn-9',
      text: 'partial',
      snapshotId: 'snapshot-1',
    });
  });

  it('keeps holding it once the turn has ended but no snapshot arrived', () => {
    const held: HeldTurn = { turnId: 'turn-9', text: 'the answer', snapshotId: 'snapshot-1' };
    expect(nextHeldTurn(held, attached({ snapshotId: 'snapshot-1' }))).toBe(held);
  });

  it('drops it when a snapshot replaced the state', () => {
    const held: HeldTurn = { turnId: 'turn-9', text: 'the answer', snapshotId: 'snapshot-1' };
    expect(nextHeldTurn(held, attached({ snapshotId: 'snapshot-2' }))).toBeNull();
  });

  it('drops it once the transcript carries the same answer', () => {
    const held: HeldTurn = { turnId: 'turn-9', text: 'the answer', snapshotId: 'snapshot-1' };
    const state = attached({
      snapshotId: 'snapshot-1',
      transcript: [message('assistant', 'the answer', { messageId: 'm1' })],
    });
    expect(nextHeldTurn(held, state)).toBeNull();
  });

  it('forgets an empty live turn rather than holding nothing', () => {
    expect(nextHeldTurn(null, liveState('   '))).toBeNull();
    expect(nextHeldTurn({ turnId: 'turn-9', text: ' ', snapshotId: 's' }, attached())).toBeNull();
  });

  it('does not draw an answer from a snapshot that was replaced', () => {
    const rows = buildTranscriptRows(attached({ snapshotId: 'snapshot-2' }), {
      heldTurn: { turnId: 'turn-9', text: 'the answer', snapshotId: 'snapshot-1' },
    });
    expect(rows).toEqual([]);
  });

  it('draws the held answer after a turn that has no live text left', () => {
    const rows = buildTranscriptRows(attached(), {
      heldTurn: { turnId: 'turn-9', text: 'the answer', snapshotId: 'snapshot-1' },
    });
    expect(rows).toEqual([
      { kind: 'assistant', key: 'held-turn-9', text: 'the answer', streaming: false },
    ]);
  });

  it('asks for the tail only while the held answer is missing from it', () => {
    const held: HeldTurn = { turnId: 'turn-9', text: 'the answer', snapshotId: 'snapshot-1' };
    // The turn has ended and the transcript does not carry the answer yet.
    expect(heldTurnMissing(attached(), held)).toBe(true);
    // The tail page has arrived: nothing left to ask for.
    expect(
      heldTurnMissing(
        attached({
          transcript: [message('assistant', 'the answer', { messageId: 'm1' })],
        }),
        held,
      ),
    ).toBe(false);
    // Still streaming, or superseded by another snapshot: not this turn's tail.
    expect(heldTurnMissing(liveState('the answer', 'snapshot-1'), held)).toBe(false);
    expect(heldTurnMissing(attached({ snapshotId: 'snapshot-2' }), held)).toBe(false);
    expect(heldTurnMissing(attached(), null)).toBe(false);
  });
});

describe('tool rows', () => {
  it('shows an MCP call by its server and tool', () => {
    expect(toolDisplayName('mcp__rustcode__threads_list')).toBe('rustcode · threads list');
    expect(toolDisplayName('exec')).toBe('exec');
    expect(toolDisplayName('   ')).toBe('Tool');
  });

  it('says what a call did in one verb, and tolerates a tool it does not know', () => {
    expect(toolVerb('exec')).toBe('Ran');
    expect(toolVerb('bash')).toBe('Ran');
    expect(toolVerb('read_file')).toBe('Read');
    expect(toolVerb('apply_patch')).toBe('Edited');
    expect(toolVerb('grep')).toBe('Searched');
    expect(toolVerb('mcp__rustcode__threads_list')).toBe('Threads list');
    expect(toolVerb('mcp__mail__send')).toBe('Send');
    expect(toolVerb('some-new-tool')).toBe('Some-new-tool');
    expect(toolVerb('   ')).toBe('Tool');
  });

  it('names what the call did it to by its first useful line, flattened and clipped', () => {
    expect(toolTarget('\n\n  npm   test \nsecond')).toBe('npm test');
    expect(toolTarget('x'.repeat(400))).toHaveLength(160);
    expect(toolTarget('x'.repeat(400)).endsWith('…')).toBe(true);
    expect(toolTarget(undefined)).toBe('');
    expect(toolTarget('')).toBe('');
  });

  it('builds a row of the verb, the target and the state', () => {
    expect(toolRow('exec', 'npm test', 'running')).toEqual({
      name: 'exec',
      verb: 'Ran',
      target: 'npm test',
      detail: 'npm test',
      state: 'running',
    });
  });

  it('reads a transcript tool call into a state', () => {
    const tool = (pending: boolean, success: boolean): MessageTool => ({
      name: 'exec',
      success,
      pending,
    });
    expect(toolStateOf(tool(true, false))).toBe('running');
    expect(toolStateOf(tool(false, true))).toBe('succeeded');
    expect(toolStateOf(tool(false, false))).toBe('failed');
  });
});

describe('the header', () => {
  const base = {
    phase: 'ready' as const,
    closed: null,
    live: false,
    attention: { approval: false, question: false },
    thread,
  };

  it('says what needs the user before what the thread is doing', () => {
    expect(headerStatus({ ...base, attention: { approval: true, question: true } })).toEqual({
      label: 'Needs you',
      tone: 'warn',
    });
    expect(headerStatus(base)).toEqual({ label: 'Waiting', tone: 'neutral' });
  });

  it('follows the connection when it is not ready', () => {
    expect(headerStatus({ ...base, phase: 'reconnecting' })).toEqual({
      label: 'Reconnecting',
      tone: 'warn',
    });
    expect(headerStatus({ ...base, phase: 'failed' })).toEqual({
      label: 'Connection failed',
      tone: 'bad',
    });
  });

  it("prefers a live turn over the shared row's activity", () => {
    expect(headerStatus({ ...base, live: true })).toEqual({ label: 'Working', tone: 'accent' });
    expect(headerStatus({ ...base, thread: { ...thread, activity: 'running' } })).toEqual({
      label: 'Working',
      tone: 'accent',
    });
  });

  it('says how the last turn ended once nothing is running', () => {
    const lastTurn = (outcome: TurnTiming['outcome']): TurnTiming => ({
      turnId: 't1',
      outcome,
    });
    expect(headerStatus({ ...base, lastTurn: lastTurn('completed') })).toEqual({
      label: 'Done',
      tone: 'ok',
    });
    expect(headerStatus({ ...base, lastTurn: lastTurn('failed') })).toEqual({
      label: 'Failed',
      tone: 'bad',
    });
    expect(headerStatus({ ...base, lastTurn: lastTurn('cancelled') })).toEqual({
      label: 'Stopped',
      tone: 'warn',
    });
  });

  it('reports an attach that failed', () => {
    expect(headerStatus({ ...base, attachError: { message: 'nope' } })).toEqual({
      label: 'Failed',
      tone: 'bad',
    });
  });

  it('reports a thread that closed', () => {
    expect(headerStatus({ ...base, closed: 'sharing_disabled' })).toEqual({
      label: 'Closed',
      tone: 'warn',
    });
  });
});

describe('project label', () => {
  it('takes the last path segment, whatever the separator', () => {
    expect(projectLabel('/Users/lagos/code/rustcode')).toBe('rustcode');
    expect(projectLabel('/Users/lagos/code/rustcode/')).toBe('rustcode');
    expect(projectLabel('C:\\work\\rustcode')).toBe('rustcode');
    expect(projectLabel('rustcode')).toBe('rustcode');
    expect(projectLabel(undefined)).toBe('');
    expect(projectLabel('   ')).toBe('');
  });
});

 describe('delegate wake rows', () => {
  it.each(['finished', 'stalled', 'failed', 'asks'])('classifies marked %s wakes', (status) => {
    const text = `Delegate ${status}: Fix parser\n\nDetails\n\n<!-- rustcode:wake -->`;
    const rows = buildTranscriptRows(attached({ transcript: [message('user', text)] }));
    expect(rows[0]).toMatchObject({kind: 'delegate', title: `Delegate ${status}: Fix parser`});
    expect(rows[0]).toHaveProperty('text', `Delegate ${status}: Fix parser\n\nDetails`);
  });
  it('keeps unmarked lookalikes as user messages', () => {
    expect(buildTranscriptRows(attached({ transcript: [message('user', 'Delegate finished: my example')] }))[0]?.kind).toBe('user');
  });
});
