/**
 * The socket-level half of the remote protocol: one connection, one handshake,
 * request/response correlation with timeouts, and the book of requests whose
 * outcome is unknown.
 *
 * It knows nothing about React, the store or reconnecting; the connection
 * manager (`src/connection/manager.ts`) owns those. This follows the split of
 * the iOS app's `LiveRemoteClient` (frames and correlation) and of the
 * upstream mobile client's session layer, without their transports or Effect.
 *
 * The rule that shapes this file: **never blindly retry a mutation**. A
 * mutation whose response was lost (socket gone, timeout) or that was answered
 * `receipt: "unknown"` is recorded as uncertain, and the connection manager
 * asks the host with `get_request_status` after it reconnects instead of
 * sending it again.
 */
import {
  type AuthenticateRequest,
  type HandshakeRequest,
  type HandshakeResponse,
  type PairRequest,
  PROTOCOL_VERSION,
  type RemoteError,
  type RemoteFrame,
  type RemoteOperation,
  type RemoteResponse,
  type RequestId,
  type RegistrationEpoch,
  type ThreadId,
  WIRE_NAMES_THREAD,
  isMutatingOperation,
} from './protocol';
import { sealedTransportFactory } from './sealed';
import {
  type Transport,
  type TransportFactory,
  webSocketTransportFactory,
} from './transport';
import {
  ProtocolError,
  decodeFrame,
  decodeHandshakeResponse,
  encodeHandshake,
  encodeRequest,
} from './wire';

/** Default time to wait for one response before treating it as unanswered. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

/**
 * `create_thread` makes the host start a session owner, which the gateway
 * allows up to 60 seconds; this leaves room around its answer.
 */
export const THREAD_START_TIMEOUT_MS = 75_000;

export type RemoteClientErrorKind =
  | 'not_connected'
  | 'socket_error'
  | 'connection_closed'
  | 'handshake_rejected'
  | 'rejected'
  | 'timeout'
  | 'protocol'
  | 'unsupported_version';

export class RemoteClientError extends Error {
  readonly kind: RemoteClientErrorKind;
  /** The protocol error code, when the host rejected the request. */
  readonly code?: string;
  readonly retryAfterSecs?: number;

  constructor(
    kind: RemoteClientErrorKind,
    message: string,
    details?: { code?: string; retryAfterSecs?: number },
  ) {
    super(message);
    this.name = 'RemoteClientError';
    this.kind = kind;
    this.code = details?.code;
    this.retryAfterSecs = details?.retryAfterSecs;
  }
}

/** A mutation this client sent but cannot account for. */
export interface UncertainMutation {
  requestId: RequestId;
  threadId?: ThreadId;
  registrationEpoch?: RegistrationEpoch;
  operation: RemoteOperation;
  /** Why it is uncertain: for the UI and for logs. */
  cause: 'timeout' | 'disconnected' | 'unknown_receipt';
  /** Epoch milliseconds at which it was sent. */
  sentAt: number;
}

export interface RemoteClientOptions {
  transport?: TransportFactory;
  /**
   * The gateway's static X25519 key (`sealed_key`, 32 bytes): every frame of
   * this connection is then sealed end to end (`sealed.ts`). Absent, the
   * connection is plain, as an older gateway expects.
   */
  sealedKey?: Uint8Array;
  requestTimeoutMs?: number;
  /** Called for every frame after the handshake: events, thread lists, errors. */
  onFrame?: (frame: RemoteFrame) => void;
  /** The socket went away; the manager decides whether and when to reconnect. */
  onClosed?: (error: RemoteClientError) => void;
  newRequestId?: (prefix: string) => string;
  now?: () => number;
}

interface PendingRequest {
  operation: RemoteOperation;
  threadId?: ThreadId;
  registrationEpoch?: RegistrationEpoch;
  resolve: (response: RemoteResponse) => void;
  reject: (error: RemoteClientError) => void;
  timer: ReturnType<typeof setTimeout>;
  /** The host acknowledged with `received`, so a timeout means "still working". */
  acknowledged: boolean;
}

export interface RequestOptions {
  threadId?: ThreadId;
  registrationEpoch?: RegistrationEpoch;
  timeoutMs?: number;
  requestId?: RequestId;
}

const OPEN_TIMEOUT_MS = 15_000;

/**
 * The code a refused sealed handshake is reported under: the gateway holds
 * another key than the one this device paired with, so only pairing again
 * helps.
 */
export const SEALED_REFUSED = 'sealed_refused';

/**
 * One connection to one gateway. Not reusable after `close()`; the connection
 * manager creates a new one per attempt.
 */
export class RemoteClient {
  private readonly transportFactory: TransportFactory;
  private readonly requestTimeoutMs: number;
  private readonly onFrame: (frame: RemoteFrame) => void;
  private readonly onClosed: (error: RemoteClientError) => void;
  private readonly newRequestId: (prefix: string) => string;
  private readonly now: () => number;

  private transport?: Transport;
  private pending = new Map<RequestId, PendingRequest>();
  private uncertain = new Map<RequestId, UncertainMutation>();
  private counter = 0;
  private handshake?: {
    resolve: (response: HandshakeResponse) => void;
    reject: (error: RemoteClientError) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  /** Settles `connect()`: it must not hang when the socket fails first. */
  private opening?: {
    resolve: () => void;
    reject: (error: RemoteClientError) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  private opened = false;
  /** Torn down once: the socket is closed and everything waiting has failed. */
  private tornDown = false;
  /** Set once a handshake answer was accepted: frames are session frames now. */
  private authenticated = false;
  private negotiatedThreadNames = false;

  constructor(options: RemoteClientOptions = {}) {
    const transport = options.transport ?? webSocketTransportFactory;
    this.transportFactory = options.sealedKey
      ? sealedTransportFactory(transport, options.sealedKey)
      : transport;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.onFrame = options.onFrame ?? (() => {});
    this.onClosed = options.onClosed ?? (() => {});
    this.now = options.now ?? (() => Date.now());
    this.newRequestId =
      options.newRequestId ?? ((prefix) => `${prefix}-${++this.counter}-${randomSuffix()}`);
  }

  /** Whether the handshake has been accepted on this connection. */
  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  /** Whether the gateway confirmed it speaks thread names on this connection. */
  get usesThreadNames(): boolean {
    return this.negotiatedThreadNames;
  }

  /**
   * Opens the socket. Resolves when it is open; rejects with the real reason
   * when it errors, closes or never opens first, so the manager can say why.
   */
  async connect(url: string, openTimeoutMs: number = OPEN_TIMEOUT_MS): Promise<void> {
    if (this.transport) throw new RemoteClientError('not_connected', 'already connected');
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new RemoteClientError('socket_error', 'the socket did not open in time');
        reject(error);
        this.fail(error);
      }, openTimeoutMs);
      this.opening = { resolve, reject, timer };
      try {
        this.transport = this.transportFactory.connect(url, {
          onOpen: () => {
            const opening = this.opening;
            this.opening = undefined;
            if (opening) clearTimeout(opening.timer);
            this.opened = true;
            opening?.resolve();
          },
          onMessage: (data) => this.receive(data),
          onClose: (reason) => {
            // Before the open this fails the connect promise; after it, the
            // teardown is reported through `onClosed`.
            this.fail(new RemoteClientError('connection_closed', reason));
          },
          onError: (message) => {
            this.fail(new RemoteClientError('socket_error', message));
          },
          onRefused: (code, message) => {
            // Always before the open: like a refused handshake, it settles the
            // connect promise, and the caller decides (pair again), rather
            // than reading as a dropped socket to reconnect.
            this.teardown(
              new RemoteClientError(
                'handshake_rejected',
                message ||
                  `The Mac refused the sealed connection (${code}). Pair this phone again.`,
                { code: SEALED_REFUSED },
              ),
              false,
            );
          },
        });
      } catch (error) {
        this.opening = undefined;
        clearTimeout(timer);
        reject(
          new RemoteClientError(
            'socket_error',
            error instanceof Error ? error.message : 'the socket could not be opened',
          ),
        );
      }
    });
  }

  /** Pairs this device and gets its device token. Leaves the socket usable. */
  async pair(
    input: {
      method: PairRequest['method'];
      secret: string;
      deviceName: string;
      installId?: string;
      /** This install's public key; a `key_auth` gateway answers `key_registered`. */
      publicKey?: string;
    },
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Extract<HandshakeResponse, { type: 'paired' }>> {
    const request: PairRequest = {
      type: 'pair',
      protocolVersion: PROTOCOL_VERSION,
      method: input.method,
      secret: input.secret,
      deviceName: input.deviceName,
      installId: input.installId,
      wireNames: WIRE_NAMES_THREAD,
      ...(input.publicKey ? { publicKey: input.publicKey } : {}),
    };
    const response = await this.sendHandshake(request, timeoutMs);
    this.acceptHandshake(response);
    if (response.type !== 'paired') {
      throw new RemoteClientError(
        'protocol',
        'the host did not answer a pair request with `paired`',
      );
    }
    return response;
  }

  /**
   * Asks who the gateway is, before `authenticate` on the same socket. A
   * gateway that lists `key_auth` answers with this socket's challenge, which
   * a signed `authenticate` must sign. Does not authenticate the connection.
   */
  async describe(
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Extract<HandshakeResponse, { type: 'described' }>> {
    const response = await this.sendHandshake(
      { type: 'describe', protocolVersion: PROTOCOL_VERSION },
      timeoutMs,
    );
    if (response.type === 'error') throw this.handshakeError(response);
    if (response.type !== 'described') {
      throw new RemoteClientError('protocol', 'the host did not answer describe with `described`');
    }
    return response;
  }

  /**
   * Authenticates with a stored device token (and, for a device paired before
   * keys, its public key), or with a signature of this socket's challenge.
   */
  async authenticate(
    input:
      | { deviceId: string; token: string; publicKey?: string }
      | { deviceId: string; signature: string },
    timeoutMs = this.requestTimeoutMs,
  ): Promise<Extract<HandshakeResponse, { type: 'authenticated' }>> {
    const request: AuthenticateRequest = {
      type: 'authenticate',
      protocolVersion: PROTOCOL_VERSION,
      deviceId: input.deviceId,
      wireNames: WIRE_NAMES_THREAD,
      ...('signature' in input
        ? { signature: input.signature }
        : { token: input.token, ...(input.publicKey ? { publicKey: input.publicKey } : {}) }),
    };
    const response = await this.sendHandshake(request, timeoutMs);
    this.acceptHandshake(response);
    if (response.type !== 'authenticated') {
      throw new RemoteClientError(
        'protocol',
        'the host did not answer an authenticate request with `authenticated`',
      );
    }
    return response;
  }

  /**
   * Sends one request and waits for its response. Rejects with a
   * `RemoteClientError`; a protocol-level rejection keeps its `code`, because
   * only the caller knows whether to offer a retry.
   */
  request(operation: RemoteOperation, options: RequestOptions = {}): Promise<RemoteResponse> {
    const transport = this.transport;
    if (!transport || !this.opened) {
      return Promise.reject(new RemoteClientError('not_connected', 'the socket is not open'));
    }
    if (this.tornDown) {
      return Promise.reject(new RemoteClientError('not_connected', 'the connection is closed'));
    }
    const requestId = options.requestId ?? this.newRequestId(operation.type);
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const frame = encodeRequest(
      {
        requestId,
        threadId: options.threadId,
        registrationEpoch: options.registrationEpoch,
        operation,
      },
      { threadNames: this.negotiatedThreadNames },
    );

    return new Promise<RemoteResponse>((resolve, reject) => {
      const timer = setTimeout(() => this.timeOut(requestId), timeoutMs);
      this.pending.set(requestId, {
        operation,
        threadId: options.threadId,
        registrationEpoch: options.registrationEpoch,
        resolve,
        reject,
        timer,
        acknowledged: false,
      });
      try {
        transport.send(frame);
      } catch (error) {
        this.settle(requestId, (pending) => {
          clearTimeout(pending.timer);
          reject(
            new RemoteClientError(
              'socket_error',
              error instanceof Error ? error.message : 'the frame could not be sent',
            ),
          );
        });
      }
    });
  }

  /** Asks the host what became of an earlier request. Applies nothing. */
  requestStatus(
    targetRequestId: RequestId,
    options: RequestOptions = {},
  ): Promise<RemoteResponse> {
    // With a thread id the host asks that thread's terminal; without one it
    // asks every shared thread, and the first that knows the id answers.
    return this.request({ type: 'get_request_status', targetRequestId }, options);
  }

  /** The mutations whose outcome this client cannot vouch for. */
  uncertainMutations(): UncertainMutation[] {
    return [...this.uncertain.values()];
  }

  /** Drops one from the book: its outcome has been resolved. */
  forgetUncertain(requestId: RequestId): void {
    this.uncertain.delete(requestId);
  }

  /** Closes the socket. Called by the manager when it reconnects or gives up. */
  close(): void {
    this.teardown(new RemoteClientError('connection_closed', 'client closed'), false);
  }

  /** Records what the handshake answer says about the rest of the connection. */
  private acceptHandshake(response: HandshakeResponse): void {
    if (response.type === 'error') throw this.handshakeError(response);
    if (response.type === 'unknown') {
      throw new RemoteClientError(
        'protocol',
        `the host sent an unknown handshake answer: ${response.rawType}`,
      );
    }
    if (response.type === 'described') {
      throw new RemoteClientError('protocol', 'the host answered `described` to a handshake');
    }
    this.authenticated = true;
    this.negotiatedThreadNames = response.wireNames === WIRE_NAMES_THREAD;
  }

  private sendHandshake(
    request: HandshakeRequest,
    timeoutMs: number,
  ): Promise<HandshakeResponse> {
    if (!this.transport || !this.opened) {
      return Promise.reject(new RemoteClientError('not_connected', 'the socket is not open'));
    }
    return new Promise<HandshakeResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.handshake = undefined;
        reject(new RemoteClientError('timeout', 'the host did not answer the handshake'));
      }, timeoutMs);
      this.handshake = { resolve, reject, timer };
      try {
        this.transport?.send(encodeHandshake(request));
      } catch (error) {
        clearTimeout(timer);
        this.handshake = undefined;
        reject(
          new RemoteClientError(
            'socket_error',
            error instanceof Error ? error.message : 'the handshake frame could not be sent',
          ),
        );
      }
    });
  }

  private receive(data: string): void {
    if (this.tornDown) return;
    if (this.handshake) {
      this.receiveHandshake(data);
      return;
    }
    let frame: RemoteFrame;
    try {
      frame = decodeFrame(data);
    } catch (error) {
      // A frame outside the schema is not guessed at: drop the connection and
      // let the reconnect resynchronise from a snapshot.
      this.fail(
        new RemoteClientError(
          'protocol',
          error instanceof ProtocolError ? error.message : 'a frame could not be decoded',
        ),
      );
      return;
    }
    if (frame.kind === 'response') {
      this.receiveResponse(frame.response);
      return;
    }
    if (frame.kind === 'connection_error') {
      // The gateway sends this once and then closes.
      this.fail(this.connectionError(frame.error));
      return;
    }
    this.onFrame(frame);
  }

  private receiveHandshake(data: string): void {
    let response: HandshakeResponse;
    try {
      response = decodeHandshakeResponse(data);
    } catch (error) {
      this.handshake = undefined;
      this.fail(
        new RemoteClientError(
          'protocol',
          error instanceof ProtocolError ? error.message : 'the handshake answer could not be read',
        ),
      );
      return;
    }
    const waiter = this.handshake;
    this.handshake = undefined;
    if (!waiter) return;
    clearTimeout(waiter.timer);
    waiter.resolve(response);
    // The manager decides whether to keep the connection: it calls
    // `pair`/`authenticate`, whose `acceptHandshake` records the negotiated
    // names and protocol details.
  }

  private receiveResponse(response: RemoteResponse): void {
    const pending = this.pending.get(response.requestId);
    if (!pending) {
      // A response whose request this client no longer waits for: a late
      // answer after a timeout, or one whose result the manager resolves by id.
      this.onFrame({ kind: 'response', response });
      return;
    }
    // `received` is not the outcome: the terminal has the request but has not
    // decided. Keep waiting; a timeout then means "still running", not "lost".
    if (response.result.type === 'request_status' && response.result.receipt === 'received') {
      pending.acknowledged = true;
      return;
    }
    if (response.receipt === 'unknown') {
      this.markUncertain(pending, response.requestId, 'unknown_receipt');
    }
    this.settle(response.requestId, (entry) => {
      clearTimeout(entry.timer);
      if (response.result.type === 'error') {
        entry.reject(
          new RemoteClientError('rejected', response.result.message, {
            code: response.result.code,
          }),
        );
        return;
      }
      entry.resolve(response);
    });
  }

  private timeOut(requestId: RequestId): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    if (pending.acknowledged) {
      // The host has it and is working: report that rather than "lost".
      this.settle(requestId, (entry) => {
        clearTimeout(entry.timer);
        entry.reject(
          new RemoteClientError('timeout', 'the host has the request but has not answered yet'),
        );
      });
      return;
    }
    if (isMutatingOperation(pending.operation)) {
      this.markUncertain(pending, requestId, 'timeout');
    }
    this.settle(requestId, (entry) => {
      clearTimeout(entry.timer);
      entry.reject(new RemoteClientError('timeout', 'the host did not answer in time'));
    });
  }

  private settle(requestId: RequestId, finish: (pending: PendingRequest) => void): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    finish(pending);
  }

  private markUncertain(
    pending: PendingRequest,
    requestId: RequestId,
    cause: UncertainMutation['cause'],
  ): void {
    if (!isMutatingOperation(pending.operation)) return;
    this.uncertain.set(requestId, {
      requestId,
      threadId: pending.threadId,
      registrationEpoch: pending.registrationEpoch,
      operation: pending.operation,
      cause,
      sentAt: this.now(),
    });
  }

  private handshakeError(response: Extract<HandshakeResponse, { type: 'error' }>) {
    return new RemoteClientError(
      response.code === 'unsupported_version' ? 'unsupported_version' : 'handshake_rejected',
      response.message || `the host refused the handshake (${response.code})`,
      { code: response.code, retryAfterSecs: response.retryAfterSecs },
    );
  }

  private connectionError(error: RemoteError): RemoteClientError {
    return new RemoteClientError('connection_closed', error.message || error.code, {
      code: error.code,
    });
  }

  /** Tears the connection down once and fails everything waiting on it. */
  private fail(error: RemoteClientError): void {
    this.teardown(error, true);
  }

  private teardown(error: RemoteClientError, notify: boolean): void {
    if (this.tornDown) return;
    this.tornDown = true;
    const opening = this.opening;
    this.opening = undefined;
    if (opening) {
      // The socket failed before it opened: the connect promise settles with
      // the real reason instead of waiting for its timeout.
      clearTimeout(opening.timer);
      opening.reject(error);
    }
    const handshake = this.handshake;
    this.handshake = undefined;
    if (handshake) {
      clearTimeout(handshake.timer);
      handshake.reject(error);
    }
    for (const [requestId, pending] of [...this.pending]) {
      if (isMutatingOperation(pending.operation)) {
        this.markUncertain(pending, requestId, 'disconnected');
      }
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      pending.reject(error);
    }
    // Close the socket itself, so a connection the manager gave up on cannot
    // linger after its last reference is dropped.
    const transport = this.transport;
    this.transport = undefined;
    try {
      transport?.close();
    } catch {
      // A socket that cannot be closed is already gone.
    }
    if (notify) this.onClosed(error);
  }
}

function randomSuffix(): string {
  const crypto = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (crypto?.randomUUID) return crypto.randomUUID().slice(0, 8);
  return Math.random().toString(36).slice(2, 10);
}
