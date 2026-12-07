/**
 * A transport the tests drive by hand: it records every frame the client sends
 * and lets the test open the socket, push frames, and drop the connection.
 */
import type { Transport, TransportFactory, TransportHandlers } from '@/remote/transport';

export interface SentFrame {
  raw: string;
  json: Record<string, unknown>;
}

export class FakeConnection implements Transport {
  readonly sent: SentFrame[] = [];
  closed = false;
  openCount = 0;

  constructor(
    readonly url: string,
    private readonly handlers: TransportHandlers,
  ) {}

  /** The socket came up. */
  open(): void {
    this.openCount += 1;
    this.handlers.onOpen();
  }

  /** A text frame arrived from the host. */
  receive(frame: string | Record<string, unknown>): void {
    this.handlers.onMessage(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  /** The socket closed (or the network dropped). */
  drop(reason = 'closed by test'): void {
    if (this.closed) return;
    this.closed = true;
    this.handlers.onClose(reason);
  }

  fail(message = 'socket error'): void {
    this.handlers.onError(message);
  }

  send(data: string): void {
    if (this.closed) throw new Error('sent on a closed socket');
    // A sealed connection sends base64url, not JSON; its `json` is empty.
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(data) as Record<string, unknown>;
    } catch {
      json = {};
    }
    this.sent.push({ raw: data, json });
  }

  close(): void {
    this.closed = true;
  }

  /** Parsed frames sent so far. */
  get frames(): Record<string, unknown>[] {
    return this.sent.map((frame) => frame.json);
  }

  /** Frames whose `operation.type` (or handshake `type`) matches. */
  framesOf(type: string): Record<string, unknown>[] {
    return this.frames.filter((frame) => {
      const operation = frame.operation as { type?: string } | undefined;
      return operation?.type === type;
    });
  }

  /** Request ids of the frames of one operation. */
  requestIdsOf(type: string): string[] {
    return this.framesOf(type).map((frame) => String(frame.request_id));
  }
}

export class FakeTransportFactory implements TransportFactory {
  readonly connections: FakeConnection[] = [];

  connect(url: string, handlers: TransportHandlers): FakeConnection {
    const connection = new FakeConnection(url, handlers);
    this.connections.push(connection);
    return connection;
  }

  get last(): FakeConnection {
    const connection = this.connections[this.connections.length - 1];
    if (!connection) throw new Error('no connection was opened');
    return connection;
  }
}

export function authenticatedFrame(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'authenticated',
    protocol_version: 1,
    gateway_id: 'gw-test',
    instance_id: 'inst-test',
    device_id: 'device-test',
    device_name: 'Test iPhone',
    host_name: 'studio',
    expires_at: '2026-08-22T09:15:00Z',
    wire_names: 'thread',
    ...overrides,
  };
}

export function responseFrame(
  requestId: string,
  result: Record<string, unknown>,
  receipt?: string,
): Record<string, unknown> {
  const frame: Record<string, unknown> = {
    kind: 'response',
    protocol_version: 1,
    request_id: requestId,
    result,
  };
  if (receipt !== undefined) frame.receipt = receipt;
  return frame;
}

export function threadsResult(
  threads: Record<string, unknown>[] = [threadInfo()],
  capabilities: string[] = ['saved_threads', 'session_changes'],
) {
  return {
    type: 'threads',
    gateway_id: 'gw-test',
    instance_id: 'inst-test',
    subscribed: true,
    threads,
    capabilities,
  };
}

export function threadInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    thread_id: 'thread-1',
    registration_epoch: 3,
    title: 'Fix the parser',
    workspace: '/Users/dev/parser',
    model: 'gpt-5.5',
    activity: 'idle',
    attention: { approval: false, question: false },
    health: 'live',
    ...overrides,
  };
}

export function snapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    snapshot_id: 'snapshot-1',
    sequence: 10,
    generation: 1,
    thread: threadInfo(),
    transcript: [],
    history_revision: 'h1',
    history_cursor: 'tail@h1',
    pending_prompts: [],
    subagents: [],
    background_tasks: [],
    omitted: { tools: 0, subagents: 0, pending_prompts: 0, background_tasks: 0 },
    capabilities: [],
    ...overrides,
  };
}

export function attachedResult(overrides: Record<string, unknown> = {}) {
  return {
    type: 'attached',
    gateway_id: 'gw-test',
    instance_id: 'inst-test',
    snapshot: snapshot(),
    ...overrides,
  };
}

/** Lets every pending promise chain in the manager run. */
export async function flush(times = 25): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
  }
}
