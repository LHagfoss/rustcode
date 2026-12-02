/**
 * The gateway's half of a sealed connection over the fake socket: answers the
 * `seal` frame, opens what the device sends after it, and seals replies.
 */
import { expect } from 'vitest';

import {
  type KeyPair,
  NOISE_PROTOCOL_NAME,
  type NoiseTransport,
  decodeBase64Url,
  decodeUtf8,
  encodeBase64Url,
  encodeUtf8,
  respondForTest,
} from '@/remote/noise';

import type { FakeConnection } from './fake-transport';

/** The gateway's half: answers the `seal` frame and opens what follows. */
export class SealedResponder {
  transport?: NoiseTransport;

  constructor(
    readonly connection: FakeConnection,
    readonly gateway: KeyPair,
  ) {}

  answerSeal(staticKey = this.gateway): void {
    const hello = this.connection.frames[0];
    expect(hello).toEqual({
      type: 'seal',
      protocol: NOISE_PROTOCOL_NAME,
      message: expect.any(String),
    });
    const responded = respondForTest({
      staticKey,
      message: decodeBase64Url(String(hello?.message)),
    });
    this.transport = responded.transport;
    this.connection.receive({ type: 'sealed', message: encodeBase64Url(responded.message) });
  }

  /** Every sealed frame the device sent after the handshake, opened. */
  opened(): Record<string, unknown>[] {
    return this.connection.sent
      .slice(1)
      .map(
        (frame) =>
          JSON.parse(decodeUtf8(this.transport!.receive.decrypt(decodeBase64Url(frame.raw)))) as Record<
            string,
            unknown
          >,
      );
  }

  send(frame: Record<string, unknown>): void {
    const sealed = this.transport!.send.encrypt(encodeUtf8(JSON.stringify(frame)));
    this.connection.receive(encodeBase64Url(sealed));
  }
}
