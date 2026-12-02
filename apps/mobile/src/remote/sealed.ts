/**
 * Sealed connections: a `Transport` whose text frames are encrypted end to end
 * with a Noise NK session keyed to the gateway's static X25519 key
 * (`noise.ts`). Contract: `docs/remote-protocol/README.md`, "Sealed
 * connections".
 *
 * Right after the socket opens, the first frame is
 * `{"type":"seal","protocol":"Noise_NK_25519_ChaChaPoly_SHA256","message":…}`
 * and the gateway answers `{"type":"sealed","message":…}`. Only then does the
 * wrapper report the socket open, so everything above it (the client, `pair`,
 * `authenticate`, the session) sends and receives the plain JSON frames it
 * always did; each one crosses the wire as the unpadded base64url of one
 * transport message.
 *
 * A gateway that refuses the handshake answers a plain `error` frame (the
 * device holds another install's key and must pair again): that reaches the
 * client as `onRefused`. A frame that does not authenticate closes the
 * connection, since the counters no longer agree.
 */
import {
  NOISE_PROTOCOL_NAME,
  NoiseInitiator,
  type NoiseTransport,
  type RandomBytes,
  decodeBase64Url,
  decodeUtf8,
  encodeBase64Url,
  encodeUtf8,
  systemRandomBytes,
} from './noise';
import type { Transport, TransportFactory, TransportHandlers } from './transport';

/** Wraps `inner` so every connection it opens is sealed to `sealedKey`. */
export function sealedTransportFactory(
  inner: TransportFactory,
  sealedKey: Uint8Array,
  random: RandomBytes = systemRandomBytes,
): TransportFactory {
  return {
    connect(url, handlers) {
      return connectSealed(inner, url, handlers, sealedKey, random);
    },
  };
}

function connectSealed(
  inner: TransportFactory,
  url: string,
  handlers: TransportHandlers,
  sealedKey: Uint8Array,
  random: RandomBytes,
): Transport {
  let initiator: NoiseInitiator | undefined;
  let session: NoiseTransport | undefined;
  /** Set once the connection is unusable; nothing more is reported. */
  let broken = false;
  let socket: Transport | undefined;
  /** An open that arrived before `inner.connect` returned the socket. */
  let openedEarly = false;

  const breakWith = (report: () => void) => {
    if (broken) return;
    broken = true;
    session = undefined;
    report();
    socket?.close();
  };

  const receiveHandshake = (data: string) => {
    let frame: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(data);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        frame = parsed as Record<string, unknown>;
      }
    } catch {
      frame = undefined;
    }
    if (frame?.type === 'error') {
      const code = typeof frame.code === 'string' ? frame.code : 'unknown';
      const message = typeof frame.message === 'string' ? frame.message : '';
      breakWith(() =>
        handlers.onRefused
          ? handlers.onRefused(code, message)
          : handlers.onError(message || 'the gateway refused the sealed connection'),
      );
      return;
    }
    if (frame?.type !== 'sealed' || typeof frame.message !== 'string' || !initiator) {
      breakWith(() => handlers.onError('the gateway did not answer the sealed handshake'));
      return;
    }
    try {
      session = initiator.finish(decodeBase64Url(frame.message)).transport;
      initiator = undefined;
    } catch {
      breakWith(() => handlers.onError('the sealed handshake did not complete'));
      return;
    }
    handlers.onOpen();
  };

  const startHandshake = () => {
    if (broken || !socket) return;
    try {
      initiator = new NoiseInitiator({ remoteStatic: sealedKey, random });
      socket.send(
        JSON.stringify({
          type: 'seal',
          protocol: NOISE_PROTOCOL_NAME,
          message: encodeBase64Url(initiator.message),
        }),
      );
    } catch (error) {
      breakWith(() =>
        handlers.onError(
          error instanceof Error ? error.message : 'the sealed handshake could not start',
        ),
      );
    }
  };

  socket = inner.connect(url, {
    onOpen: () => {
      if (socket) startHandshake();
      else openedEarly = true;
    },
    onMessage: (data) => {
      if (broken) return;
      if (!session) {
        receiveHandshake(data);
        return;
      }
      let plain: string;
      try {
        plain = decodeUtf8(session.receive.decrypt(decodeBase64Url(data)));
      } catch {
        breakWith(() => handlers.onError('a sealed frame did not authenticate'));
        return;
      }
      handlers.onMessage(plain);
    },
    onClose: (reason) => {
      if (broken) return;
      broken = true;
      session = undefined;
      handlers.onClose(reason);
    },
    onError: (message) => {
      if (broken) return;
      handlers.onError(message);
    },
  });

  if (openedEarly) startHandshake();

  return {
    send(data) {
      if (!session || !socket) throw new Error('the socket is not open');
      socket.send(encodeBase64Url(session.send.encrypt(encodeUtf8(data))));
    },
    close() {
      broken = true;
      session = undefined;
      socket?.close();
    },
  };
}
