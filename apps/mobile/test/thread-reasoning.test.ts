/**
 * Some harnesses report their reasoning as `<think>…</think>` inside the
 * assistant text rather than as an item of their own, and the wire carries no
 * reasoning field, so the reply has to be split here. These tests hold the
 * splitter down: a closed block, one still open (the live turn), several, an
 * empty one, the `<thinking>` spelling, and tags that are code rather than
 * reasoning.
 */
import { describe, expect, it } from 'vitest';

import type { ThreadInfo } from '@/remote/protocol';
import type { AttachedThreadState } from '@/remote/reducer';
import {
  buildTranscriptRows,
  splitReasoning,
} from '@/features/thread/view-model';

describe('splitReasoning', () => {
  it('leaves text without tags alone', () => {
    expect(splitReasoning('Just the answer')).toEqual([
      { kind: 'text', text: 'Just the answer' },
    ]);
  });

  it('cuts a closed block out where it happened', () => {
    expect(splitReasoning('Before\n<think>Check both paths</think>\nAfter')).toEqual([
      { kind: 'text', text: 'Before' },
      { kind: 'reasoning', text: 'Check both paths', open: false },
      { kind: 'text', text: 'After' },
    ]);
  });

  it('reads a block with no closing tag as open, the turn still writing it', () => {
    expect(splitReasoning('Answer<think>Still thinking')).toEqual([
      { kind: 'text', text: 'Answer' },
      { kind: 'reasoning', text: 'Still thinking', open: true },
    ]);
    expect(splitReasoning('<think>Still thinking')).toEqual([
      { kind: 'reasoning', text: 'Still thinking', open: true },
    ]);
  });

  it('keeps several blocks in order', () => {
    expect(
      splitReasoning('<think>one</think>A<think>two</think>B<thinking>three</thinking>'),
    ).toEqual([
      { kind: 'reasoning', text: 'one', open: false },
      { kind: 'text', text: 'A' },
      { kind: 'reasoning', text: 'two', open: false },
      { kind: 'text', text: 'B' },
      { kind: 'reasoning', text: 'three', open: false },
    ]);
  });

  it('drops a block with nothing in it, as the host does', () => {
    expect(splitReasoning('A<think>\n\n</think>B')).toEqual([{ kind: 'text', text: 'A\nB' }]);
    expect(splitReasoning('<think>  </think>')).toEqual([]);
  });

  it('leaves tags inside a fenced code block alone', () => {
    const answer = ['Use it like this:', '```tsx', 'const a = "<think>not reasoning</think>";', '```'].join(
      '\n',
    );
    expect(splitReasoning(answer)).toEqual([{ kind: 'text', text: answer }]);
  });

  it('leaves tags inside an inline code span alone', () => {
    expect(splitReasoning('Write `<think>x</think>` to open one')).toEqual([
      { kind: 'text', text: 'Write `<think>x</think>` to open one' },
    ]);
  });

  it('still splits a block after a code block', () => {
    expect(splitReasoning('```\n<think>code</think>\n```\n<think>real</think>Done')).toEqual([
      { kind: 'text', text: '```\n<think>code</think>\n```' },
      { kind: 'reasoning', text: 'real', open: false },
      { kind: 'text', text: 'Done' },
    ]);
  });

  it('treats an unclosed fence as code to the end', () => {
    const answer = '```\n<think>code';
    expect(splitReasoning(answer)).toEqual([{ kind: 'text', text: answer }]);
  });

  it('drops a closing tag with nothing open instead of drawing it', () => {
    // A reply the host cut at its start leaves the closing tag of the block it
    // was cut inside; the words on either side of it stay where they were.
    expect(splitReasoning('Answer</think> more')).toEqual([
      { kind: 'text', text: 'Answer more' },
    ]);
  });

  it('does not spill a closing tag out of a nested block', () => {
    expect(splitReasoning('A<think>a<think>b</think>c</think>D')).toEqual([
      { kind: 'text', text: 'A' },
      { kind: 'reasoning', text: 'a<think>b', open: false },
      { kind: 'text', text: 'cD' },
    ]);
  });

  it('keeps a closing tag that is code', () => {
    const answer = 'A `</think>` closes one';
    expect(splitReasoning(answer)).toEqual([{ kind: 'text', text: answer }]);
  });
});

const thread: ThreadInfo = {
  threadId: 'thread-1',
  registrationEpoch: 1,
  title: 'Fix the parser',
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

describe('reasoning rows', () => {
  it('draws a thinking row between the prose of one reply', () => {
    const rows = buildTranscriptRows(
      attached({
        transcript: [
          {
            messageId: 'm1',
            role: 'assistant',
            content: {
              text: 'I will check.\n<think>Two paths, one cache</think>\nBoth pass.',
              truncated: false,
              offset: 0,
              totalBytes: 0,
            },
            thoughtTimeMs: 4200,
          },
        ],
      }),
    );

    expect(rows.map((row) => row.kind)).toEqual(['assistant', 'reasoning', 'assistant']);
    expect(rows[1]).toEqual({
      kind: 'reasoning',
      key: 'm1-1',
      text: 'Two paths, one cache',
      streaming: false,
      durationMs: 4200,
    });
    expect(rows[2]).toMatchObject({ kind: 'assistant', text: 'Both pass.', streaming: false });
  });

  it('gives a reply the same rows whether it streams or arrives finished', () => {
    // The split behind these two is remembered and shared; the rows it makes
    // are not, so a streamed row keeps its own streaming flag.
    const text = 'Working<think>Still reasoning';
    const liveRows = buildTranscriptRows(
      attached({ live: { turnId: 'turn-1', text, tools: [], canSteer: true } }),
    ).filter((row) => row.kind !== 'status');
    const finishedRows = buildTranscriptRows(
      attached({
        transcript: [
          { messageId: 'm1', role: 'assistant', content: { text, truncated: false, offset: 0, totalBytes: 0 } },
        ],
      }),
    );

    expect(liveRows.map((row) => row.kind)).toEqual(finishedRows.map((row) => row.kind));
    expect(liveRows[1]).toMatchObject({ kind: 'reasoning', streaming: true });
    expect(finishedRows[1]).toMatchObject({ kind: 'reasoning', streaming: false });
    expect(liveRows[1]).not.toBe(finishedRows[1]);
  });

  it('shows an open block of a live turn as still streaming', () => {
    const rows = buildTranscriptRows(
      attached({
        live: {
          turnId: 'turn-1',
          text: 'Working<think>Still reasoning',
          tools: [],
          canSteer: true,
        },
      }),
    );

    expect(rows[0]).toEqual({ kind: 'assistant', key: 'live-turn-1-0', text: 'Working', streaming: true });
    expect(rows[1]).toEqual({
      kind: 'reasoning',
      key: 'live-turn-1-1',
      text: 'Still reasoning',
      streaming: true,
    });
  });

  it('does not call a closed block streaming, even mid-turn', () => {
    const rows = buildTranscriptRows(
      attached({
        live: {
          turnId: 'turn-1',
          text: '<think>Done thinking</think>Answer',
          tools: [],
          canSteer: true,
        },
      }),
    );

    expect(rows[0]).toMatchObject({ kind: 'reasoning', streaming: false });
    expect(rows[1]).toMatchObject({ kind: 'assistant', text: 'Answer', streaming: true });
  });

  it('keeps a thinking row of a streaming reply on one key', () => {
    // The row holds the reader's tap in a `useState`, so the key has to stay
    // put while the deltas land, or the block closes under their fingers.
    const text =
      'I will check.\n<think>Two paths, one cache</think>\nBoth pass.\n<think>And again</think>Done';
    const keysAt = (live: string) =>
      buildTranscriptRows(
        attached({ live: { turnId: 'turn-1', text: live, tools: [], canSteer: true } }),
      )
        .filter((row) => row.kind === 'reasoning')
        .map((row) => row.key);

    let seen: string[] = [];
    for (let end = 1; end <= text.length; end += 1) {
      const keys = keysAt(text.slice(0, end));
      // A block keeps the key it opened with; a new one only adds to the end.
      expect(keys.slice(0, seen.length)).toEqual(seen);
      seen = keys;
    }
    expect(seen).toEqual(['live-turn-1-1', 'live-turn-1-3']);
  });

  it('holds back a tag the stream is only half-way through writing', () => {
    const live = (text: string) =>
      buildTranscriptRows(
        attached({ live: { turnId: 'turn-1', text, tools: [], canSteer: true } }),
      ).filter((row) => row.kind !== 'status');

    // A chunk boundary can fall inside the tag, and the half-tag is not prose.
    expect(live('Answer <thi')).toEqual([
      { kind: 'assistant', key: 'live-turn-1', text: 'Answer', streaming: true },
    ]);
    expect(live('Answer <think>plan</thi')).toEqual([
      { kind: 'assistant', key: 'live-turn-1-0', text: 'Answer', streaming: true },
      { kind: 'reasoning', key: 'live-turn-1-1', text: 'plan', streaming: true },
    ]);
    // A finished message is whole text: nothing of it is held back.
    expect(splitReasoning('Answer <thi')).toEqual([{ kind: 'text', text: 'Answer <thi' }]);
  });
});
