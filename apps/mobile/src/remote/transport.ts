/**
 * The socket the connection manager talks to, behind a small interface so the
 * manager and the tests do not depend on `WebSocket` or on React Native.
 *
 * One implementation here: the React Native `WebSocket`, opened with the
 * gateway's required `Origin` header (`origin.ts`). Tests substitute a fake.
 */
import { NATIVE_ORIGIN } from './origin';

export interface TransportHandlers {
  onOpen(): void;
  onMessage(data: string): void;
  /** The socket closed; `reason` is for logs and diagnostics, not decisions. */
  onClose(reason: string): void;
  /** The socket failed before or instead of closing. */
  onError(message: string): void;
  /**
   * The gateway refused a sealed handshake with an `error` frame (`sealed.ts`):
   * the device holds another key than the gateway's and must pair again.
   */
  onRefused?(code: string, message: string): void;
}

export interface Transport {
  send(data: string): void;
  /** Closes the socket; safe to call twice, and after a close. */
  close(): void;
}

export interface TransportFactory {
  connect(url: string, handlers: TransportHandlers): Transport;
}

type WebSocketOptions = { headers?: Record<string, string> };
type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null;
};

type WebSocketCtor = new (
  url: string,
  protocols?: string | string[] | null,
  options?: WebSocketOptions,
) => WebSocketLike;

const OPEN = 1;

/**
 * The React Native WebSocket, opened with `Origin: rustcode-mobile://app`.
 * The gateway rejects a socket without it (HTTP 403), which is why the header
 * is not optional.
 */
export const webSocketTransportFactory: TransportFactory = {
  connect(url, handlers) {
    const socket = new (globalThis.WebSocket as unknown as WebSocketCtor)(url, undefined, {
      headers: { Origin: NATIVE_ORIGIN },
    });
    let closed = false;
    socket.onopen = () => handlers.onOpen();
    socket.onmessage = (event) => {
      if (typeof event?.data === 'string') handlers.onMessage(event.data);
      else handlers.onError('the gateway sent a binary frame');
    };
    socket.onerror = () => handlers.onError('socket error');
    socket.onclose = (event) => {
      if (closed) return;
      closed = true;
      handlers.onClose(event?.reason ? `closed: ${event.reason}` : 'closed');
    };
    return {
      send(data) {
        if (socket.readyState !== OPEN) {
          throw new Error('the socket is not open');
        }
        socket.send(data);
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          socket.close(1000, 'client closed');
        } catch {
          // Closing a socket that is already gone is not an error.
        }
      },
    };
  },
};
