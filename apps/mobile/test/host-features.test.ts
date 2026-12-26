/**
 * The host-wide features a newer Mac adds for the paired phone: usage, the
 * host's default harness/model/effort, and a thread's pin and settled state.
 *
 * The golden frames and requests come from the RustCode repository
 * (`docs/remote-protocol/v1/golden/`), in the protocol's v1 session names; the
 * client asks for thread names, so the request comparison renames the golden
 * one the same way `wire.ts` does.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConnectionManager, type HostCredentials } from '@/connection/manager';
import { createConnectionStore, withMark } from '@/connection/store';
import { threadRow } from '@/features/thread-list/thread-list';
import {
  formatCost,
  formatTokens,
  harnessBars,
  harnessName,
  modelBars,
  peakTokens,
  reportedTokens,
  usageBars,
  usageDays,
} from '@/features/usage/usage';
import type { UsageResult } from '@/remote/protocol';
import { decodeFrame, encodeRequest } from '@/remote/wire';
import { goldenDir, json, names, onlyNulls } from './support/decoded';
import {
  FakeTransportFactory,
  authenticatedFrame,
  flush,
  responseFrame,
  threadInfo,
  threadsResult,
} from './support/fake-transport';

const host: HostCredentials = {
  address: '100.92.13.44:17879',
  deviceId: 'device-test',
  token: 'token',
  gatewayId: 'gw-test',
};

const THREAD_ID = '20260714-091502-3fa2c1';

function goldenFrame(file: string) {
  return decodeFrame(readFileSync(join(goldenDir, 'frames', `${file}.json`), 'utf8'));
}

function goldenRequest(file: string, threadNames: boolean): Record<string, unknown> {
  const raw = json(join(goldenDir, 'requests', `${file}.json`));
  const expected = threadNames ? (names(raw) as Record<string, unknown>) : raw;
  return onlyNulls(expected) as Record<string, unknown>;
}

describe('the host-wide golden frames', () => {
  it('decodes a usage summary, keeping unreported fields absent', () => {
    const frame = goldenFrame('response_usage');
    if (frame.kind !== 'response' || frame.response.result.type !== 'usage') {
      throw new Error('expected a usage result');
    }
    const usage = frame.response.result;
    expect(usage.since).toBe('2026-06-15');
    expect(usage.until).toBe('2026-07-14');
    expect(usage.totals).toEqual({
      inputTokens: 120_000,
      outputTokens: 9_000,
      cachedTokens: 40_000,
      cacheWriteTokens: 8_000,
      costUsd: 1.42,
      turns: 12,
    });
    expect(usage.byDay[0]?.day).toBe('2026-07-14');
    expect(usage.byHarness[0]?.harness).toBe('codex');
    expect(usage.byModel[0]?.model).toBe('gpt-5.5');
  });

  it('leaves a token field the host did not report absent, not zero', () => {
    const frame = decodeFrame({
      kind: 'response',
      protocol_version: 1,
      request_id: 'req-usage',
      result: {
        type: 'usage',
        since: '2026-06-15',
        until: '2026-07-14',
        totals: { turns: 3, input_tokens: 100 },
        by_day: [],
        by_harness: [{ harness: 'claude-code', usage: { turns: 1 } }],
        by_model: [],
      },
    });
    if (frame.kind !== 'response' || frame.response.result.type !== 'usage') {
      throw new Error('expected a usage result');
    }
    expect(frame.response.result.totals).toEqual({ turns: 3, inputTokens: 100 });
    expect(frame.response.result.byHarness[0]?.usage.cachedTokens).toBeUndefined();
    expect(reportedTokens(frame.response.result.byHarness[0]?.usage)).toBeUndefined();
  });

  it('decodes the settings answer and the pin and settle answers', () => {
    const settings = goldenFrame('response_settings');
    if (settings.kind !== 'response') throw new Error('expected a response');
    expect(settings.response.result).toEqual({
      type: 'settings',
      harness: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
    });

    const pinned = goldenFrame('response_thread_pinned');
    if (pinned.kind !== 'response') throw new Error('expected a response');
    expect(pinned.response.result).toEqual({
      type: 'thread_pinned',
      threadId: THREAD_ID,
      pinned: true,
    });
    expect(pinned.response.receipt).toBe('applied');

    const settled = goldenFrame('response_thread_settled');
    if (settled.kind !== 'response') throw new Error('expected a response');
    expect(settled.response.result).toEqual({
      type: 'thread_settled',
      threadId: THREAD_ID,
      settled: true,
    });
  });
});

describe('the host-wide requests', () => {
  const cases: {
    file: string;
    operation: Parameters<typeof encodeRequest>[0]['operation'];
    requestId: string;
  }[] = [
    { file: 'get_usage', operation: { type: 'get_usage' }, requestId: 'req-usage' },
    { file: 'get_settings', operation: { type: 'get_settings' }, requestId: 'req-settings' },
    {
      file: 'set_settings',
      operation: {
        type: 'set_settings',
        settings: { harness: 'codex', model: 'gpt-5.5', effort: 'high' },
      },
      requestId: 'req-set-settings',
    },
    {
      file: 'pin_thread',
      operation: { type: 'pin_thread', threadId: THREAD_ID },
      requestId: 'req-pin',
    },
    {
      file: 'unpin_thread',
      operation: { type: 'unpin_thread', threadId: THREAD_ID },
      requestId: 'req-unpin',
    },
    {
      file: 'settle_thread',
      operation: { type: 'settle_thread', threadId: THREAD_ID },
      requestId: 'req-settle',
    },
    {
      file: 'unsettle_thread',
      operation: { type: 'unsettle_thread', threadId: THREAD_ID },
      requestId: 'req-unsettle',
    },
  ];

  it('matches each golden request in thread names', () => {
    for (const entry of cases) {
      const encoded = JSON.parse(
        encodeRequest({ requestId: entry.requestId, operation: entry.operation }, {
          threadNames: true,
        }),
      ) as Record<string, unknown>;
      expect(encoded, entry.file).toEqual(goldenRequest(entry.file, true));
    }
  });

  it('matches each golden request verbatim in the v1 session names', () => {
    for (const entry of cases) {
      const encoded = JSON.parse(
        encodeRequest({ requestId: entry.requestId, operation: entry.operation }, {
          threadNames: false,
        }),
      ) as Record<string, unknown>;
      expect(encoded, entry.file).toEqual(goldenRequest(entry.file, false));
    }
  });

  it('sends only the settings the user changed', () => {
    const encoded = JSON.parse(
      encodeRequest(
        {
          requestId: 'req-set',
          operation: { type: 'set_settings', settings: { effort: 'high' } },
        },
        { threadNames: true },
      ),
    ) as Record<string, unknown>;
    expect(encoded.operation).toEqual({ type: 'set_settings', settings: { effort: 'high' } });
  });
});

describe('usage as the screen reads it', () => {
  const usage: UsageResult = {
    type: 'usage',
    since: '2026-07-12',
    until: '2026-07-14',
    totals: {
      inputTokens: 1_000,
      outputTokens: 200,
      costUsd: 0.5,
      turns: 2,
    },
    byDay: [
      { day: '2026-07-14', usage: { inputTokens: 600, turns: 1 } },
      { day: '2026-07-12', usage: { inputTokens: 400, outputTokens: 200, turns: 1 } },
    ],
    byHarness: [
      { harness: 'codex', usage: { inputTokens: 900, costUsd: 0.5, turns: 1 } },
      { harness: 'claude-code', usage: { turns: 1 } },
    ],
    byModel: [
      { harness: 'codex', model: 'gpt-5.5', usage: { inputTokens: 900, turns: 1 } },
      { harness: 'claude-code', model: '', usage: { turns: 1 } },
    ],
  };

  it('counts reported input and output without adding cache counters again', () => {
    const cached = { turns: 1, inputTokens: 1_000, outputTokens: 100, cachedTokens: 700 };
    expect(reportedTokens(cached)).toBe(1_100);
    expect(reportedTokens({ ...cached, cacheWriteTokens: 50 })).toBe(1_100);
    expect(reportedTokens({ turns: 1, cachedTokens: 700 })).toBeUndefined();
    expect(reportedTokens({ turns: 1, outputTokens: 100 })).toBe(100);
    expect(reportedTokens(usage.totals)).toBe(1_200);
    expect(reportedTokens({ turns: 2 })).toBeUndefined();
    expect(reportedTokens({ turns: 1, inputTokens: 0 })).toBe(0);
  });

  it('formats a count and a cost, and omits what nobody reported', () => {
    expect(formatTokens(980)).toBe('980');
    expect(formatTokens(12_400)).toBe('12.4K');
    expect(formatTokens(1_240_000)).toBe('1.2M');
    expect(formatTokens(120_000)).toBe('120K');
    expect(formatTokens(undefined)).toBeUndefined();
    expect(formatCost(1.42)).toBe('$1.42');
    expect(formatCost(0)).toBe('$0');
    expect(formatCost(0.004)).toBe('<$0.01');
    expect(formatCost(undefined)).toBeUndefined();
  });

  it('draws the whole window oldest first, with a gap for a day without a turn', () => {
    const days = usageDays(usage);
    expect(days.map((day) => day.day)).toEqual(['2026-07-12', '2026-07-13', '2026-07-14']);
    expect(days[0]?.tokens).toBe(600);
    expect(days[1]?.tokens).toBeUndefined();
    expect(days[2]?.tokens).toBe(600);
    expect(peakTokens(days)).toBe(600);
  });

  it('scales each group against the largest, and gives no bar to a group with no counts', () => {
    const [codex, claude] = usageBars(usage.byHarness.map((entry) => ({
      key: entry.harness,
      label: entry.harness,
      usage: entry.usage,
    })));
    expect(codex?.share).toBe(1);
    expect(codex?.text).toBe('900');
    expect(codex?.cost).toBe('$0.50');
    expect(claude?.share).toBeUndefined();
    expect(claude?.text).toBeUndefined();
    expect(claude?.turns).toBe(1);
  });

  it('names a harness and a model group for the phone', () => {
    expect(harnessName('claude-code')).toBe('Claude Code');
    expect(harnessName('codex')).toBe('Codex');
    expect(harnessName('')).toBe('Unknown harness');
    expect(harnessBars(usage).map((bar) => bar.label)).toEqual(['Codex', 'Claude Code']);
    expect(modelBars(usage).map((bar) => bar.label)).toEqual(['gpt-5.5', 'No model reported']);
    expect(modelBars(usage)[1]?.detail).toBe('Claude Code');
  });

  it('marks a thread row from the phone’s own pin and settle record', () => {
    const thread = {
      threadId: THREAD_ID,
      registrationEpoch: 1,
      title: 'Fix the parser',
      model: 'gpt-5.5',
      activity: 'idle' as const,
      attention: { approval: false, question: false },
      health: 'live' as const,
    };
    expect(threadRow(thread, Date.now()).pinned).toBe(false);
    const marks = withMark(withMark({}, THREAD_ID, { pinned: true }), THREAD_ID, {
      settled: true,
    });
    const row = threadRow(thread, Date.now(), marks);
    expect(row.pinned).toBe(true);
    expect(row.settled).toBe(true);
    const cleared = withMark(marks, THREAD_ID, { pinned: undefined });
    expect(cleared[THREAD_ID]).toEqual({ settled: true });
  });
});

describe('the connection manager’s host-wide actions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function ready(
    factory: FakeTransportFactory,
    capabilities: string[] = [
      'saved_threads',
      'usage_summary',
      'settings_get',
      'settings_set',
      'thread_pin',
      'thread_unpin',
      'thread_settle',
      'thread_unsettle',
    ],
  ) {
    const store = createConnectionStore();
    const manager = new ConnectionManager({
      store,
      transport: factory,
      requestTimeoutMs: 5_000,
      reconnect: { baseDelayMs: 100, maxDelayMs: 2_000 },
      random: () => 0,
    });
    manager.start(host);
    factory.last.open();
    await flush();
    factory.last.receive(authenticatedFrame());
    await flush();
    const threadsId = factory.last.requestIdsOf('subscribe_threads')[0];
    if (!threadsId) throw new Error('no subscribe_threads frame was sent');
    factory.last.receive(
      responseFrame(
        threadsId,
        threadsResult([threadInfo({ thread_id: THREAD_ID, registration_epoch: 1 })], capabilities),
      ),
    );
    await flush();
    return { manager, store };
  }

  it('pins optimistically, sends the thread in the operation, and keeps the host’s answer', async () => {
    const factory = new FakeTransportFactory();
    const { manager, store } = await ready(factory);

    const pinning = manager.setThreadPinned(THREAD_ID, true);
    // The row answers at once, before the Mac has replied.
    expect(store.getState().threadMarks[THREAD_ID]).toEqual({ pinned: true });
    await flush();

    const frame = factory.last.framesOf('pin_thread')[0];
    expect(frame).toMatchObject({ operation: { type: 'pin_thread', thread_id: THREAD_ID } });
    expect(frame?.thread_id).toBeUndefined();
    expect(frame?.session_id).toBeUndefined();

    factory.last.receive(
      responseFrame(
        String(frame?.request_id),
        { type: 'thread_pinned', session_id: THREAD_ID, pinned: true },
        'applied',
      ),
    );
    await expect(pinning).resolves.toBe(true);
    expect(store.getState().threadMarks[THREAD_ID]).toEqual({ pinned: true });
  });

  it('takes the optimistic mark back when the Mac refuses it', async () => {
    const factory = new FakeTransportFactory();
    const { manager, store } = await ready(factory);

    const settling = manager.setThreadSettled(THREAD_ID, true);
    expect(store.getState().threadMarks[THREAD_ID]).toEqual({ settled: true });
    await flush();
    const frame = factory.last.framesOf('settle_thread')[0];
    factory.last.receive(
      responseFrame(
        String(frame?.request_id),
        { type: 'error', code: 'invalid_request', message: 'no such thread' },
        'rejected',
      ),
    );
    await expect(settling).rejects.toThrow('no such thread');
    expect(store.getState().threadMarks[THREAD_ID]).toBeUndefined();
  });

  it('reads usage and the settings, and writes only what changed', async () => {
    const factory = new FakeTransportFactory();
    const { manager } = await ready(factory);

    const usage = manager.getUsage();
    await flush();
    const usageId = factory.last.requestIdsOf('get_usage')[0];
    factory.last.receive(
      responseFrame(usageId, {
        type: 'usage',
        since: '2026-07-12',
        until: '2026-07-14',
        totals: { turns: 0 },
        by_day: [],
        by_harness: [],
        by_model: [],
      }),
    );
    await expect(usage).resolves.toMatchObject({ type: 'usage', totals: { turns: 0 } });

    const reading = manager.getSettings();
    await flush();
    const settingsId = factory.last.requestIdsOf('get_settings')[0];
    factory.last.receive(
      responseFrame(settingsId, { type: 'settings', harness: 'codex', effort: 'high' }),
    );
    await expect(reading).resolves.toEqual({
      type: 'settings',
      harness: 'codex',
      effort: 'high',
    });

    const writing = manager.setSettings({ model: 'gpt-5.5' });
    await flush();
    const write = factory.last.framesOf('set_settings')[0];
    expect(write?.operation).toEqual({ type: 'set_settings', settings: { model: 'gpt-5.5' } });
    factory.last.receive(
      responseFrame(
        String(write?.request_id),
        { type: 'settings', harness: 'codex', model: 'gpt-5.5', effort: 'high' },
        'applied',
      ),
    );
    await expect(writing).resolves.toMatchObject({ model: 'gpt-5.5' });
  });

  it('refuses an action the Mac does not advertise, without sending it', async () => {
    const factory = new FakeTransportFactory();
    const { manager } = await ready(factory, ['saved_threads']);
    const before = factory.last.frames.length;

    await expect(manager.getUsage()).rejects.toMatchObject({ kind: 'unsupported' });
    await expect(manager.setThreadPinned(THREAD_ID, true)).rejects.toMatchObject({
      kind: 'unsupported',
    });
    await expect(manager.setThreadSettled(THREAD_ID, true)).rejects.toMatchObject({
      kind: 'unsupported',
    });
    await expect(manager.setSettings({ model: 'gpt-5.5' })).rejects.toMatchObject({
      kind: 'unsupported',
    });
    await flush();
    expect(factory.last.frames.length).toBe(before);
  });
});
