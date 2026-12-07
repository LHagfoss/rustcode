/**
 * The gateway refuses a WebSocket request that carries no `Origin`, and it
 * accepts exactly one native origin, so this is the one thing about the socket
 * that must not drift.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { NATIVE_ORIGIN, gatewayUrl } from '@/remote/origin';
import { webSocketTransportFactory } from '@/remote/transport';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static args: unknown[][] = [];
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  sent: string[] = [];
  closed = false;

  constructor(...args: unknown[]) {
    FakeWebSocket.args.push(args);
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
}

const original = globalThis.WebSocket;

function installFake(): void {
  FakeWebSocket.instances = [];
  FakeWebSocket.args = [];
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
}

afterEach(() => {
  (globalThis as { WebSocket?: unknown }).WebSocket = original;
});

describe('the socket', () => {
  it('is opened with the native Origin header', () => {
    installFake();
    const seen: string[] = [];
    webSocketTransportFactory.connect('ws://100.92.13.44:17879/', {
      onOpen: () => seen.push('open'),
      onMessage: () => {},
      onClose: () => {},
      onError: () => {},
    });

    expect(NATIVE_ORIGIN).toBe('rustcode-mobile://app');
    const [url, protocols, options] = FakeWebSocket.args[0] as [
      string,
      string | string[] | null | undefined,
      { headers?: Record<string, string> },
    ];
    expect(url).toBe('ws://100.92.13.44:17879/');
    expect(protocols).toBeUndefined();
    expect(options?.headers).toEqual({ Origin: NATIVE_ORIGIN });
  });

  it('delivers text frames and ignores binary ones', () => {
    installFake();
    const received: string[] = [];
    const errors: string[] = [];
    const transport = webSocketTransportFactory.connect('ws://host:1/', {
      onOpen: () => {},
      onMessage: (data) => received.push(data),
      onClose: () => {},
      onError: (message) => errors.push(message),
    });
    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error('no socket');
    socket.open();
    transport.send('{"kind":"sessions"}');
    expect(socket.sent).toEqual(['{"kind":"sessions"}']);

    socket.onmessage?.({ data: '{"kind":"threads"}' });
    socket.onmessage?.({ data: [1, 2, 3] });
    expect(received).toEqual(['{"kind":"threads"}']);
    expect(errors).toEqual(['the gateway sent a binary frame']);
  });

  it('reports a close once', () => {
    installFake();
    const reasons: string[] = [];
    webSocketTransportFactory.connect('ws://host:1/', {
      onOpen: () => {},
      onMessage: () => {},
      onClose: (reason) => reasons.push(reason),
      onError: () => {},
    });
    const socket = FakeWebSocket.instances[0];
    if (!socket) throw new Error('no socket');
    socket.onclose?.({ code: 1006, reason: 'going away' });
    socket.onclose?.({ code: 1006, reason: 'going away' });
    expect(reasons).toEqual(['closed: going away']);
  });
});

describe('the gateway URL', () => {
  it('accepts the address a QR code gives', () => {
    expect(gatewayUrl('100.92.13.44:17879')).toBe('ws://100.92.13.44:17879/');
    expect(gatewayUrl('studio.local')).toBe('ws://studio.local:17879/');
    expect(gatewayUrl('ws://host:17879/')).toBe('ws://host:17879/');
    expect(gatewayUrl('  ws://host:17879  ')).toBe('ws://host:17879');
    expect(gatewayUrl('http://host:17879/')).toBe('ws://host:17879/');
  });
});
