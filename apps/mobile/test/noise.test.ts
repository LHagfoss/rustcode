/**
 * `Noise_NK_25519_ChaChaPoly_SHA256` as the gateway speaks it
 * (`rustcode/engine/src/remote_gateway/noise.rs`): the cacophony test vector
 * the Rust tests embed, byte for byte, and the properties a sealed connection
 * relies on.
 */
import { describe, expect, it } from 'vitest';

import {
  NoiseInitiator,
  SEALED_PROLOGUE,
  decodeBase64Url,
  decodeUtf8,
  encodeBase64Url,
  encodeUtf8,
  generateKeyPair,
  keyPairFromPrivate,
  parseSealedKey,
  respondForTest,
} from '@/remote/noise';

function bytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

function hex(value: Uint8Array): string {
  return [...value].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function handshake(prologue = SEALED_PROLOGUE) {
  const gateway = generateKeyPair();
  const initiator = new NoiseInitiator({ remoteStatic: gateway.publicKey, prologue });
  const responded = respondForTest({ staticKey: gateway, message: initiator.message });
  const device = initiator.finish(responded.message).transport;
  return { device, host: responded.transport };
}

describe('Noise NK', () => {
  it('matches the cacophony vector for Noise_NK_25519_ChaChaPoly_SHA256', () => {
    const prologue = bytes('4a6f686e2047616c74');
    const responderStatic = keyPairFromPrivate(
      bytes('4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893'),
    );
    const initiatorEphemeral = keyPairFromPrivate(
      bytes('893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a'),
    );
    const responderEphemeral = keyPairFromPrivate(
      bytes('bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b'),
    );
    expect(hex(responderStatic.publicKey)).toBe(
      '31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62',
    );

    const initiator = new NoiseInitiator({
      remoteStatic: responderStatic.publicKey,
      prologue,
      payload: bytes('4c756477696720766f6e204d69736573'),
      ephemeral: initiatorEphemeral,
    });
    expect(hex(initiator.message)).toBe(
      'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79448134d00711fdb390a0d178fa008f6d47d2891e5ea18ae136c3b4c23ac384efb0',
    );

    const responded = respondForTest({
      staticKey: responderStatic,
      ephemeral: responderEphemeral,
      prologue,
      message: initiator.message,
      payload: bytes('4d757272617920526f746862617264'),
    });
    expect(hex(responded.payload)).toBe('4c756477696720766f6e204d69736573');
    expect(hex(responded.message)).toBe(
      '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088438ea16e3701bc0d77744f117bee22451c9afa7f4cdbbcff00c04a8ee0913c88',
    );

    const { payload, transport: device } = initiator.finish(responded.message);
    expect(hex(payload)).toBe('4d757272617920526f746862617264');
    const host = responded.transport;
    const handshakeHash = '2efa38a9c7c93ac98f3a097af25c2f58b9e7673787717bc27e98827118c2c1a5';
    expect(hex(device.handshakeHash)).toBe(handshakeHash);
    expect(hex(host.handshakeHash)).toBe(handshakeHash);

    const third = device.send.encrypt(bytes('462e20412e20486179656b'));
    expect(hex(third)).toBe('a62de29ce27cb80245d440d986ed816c156e9d757d7008df2198b0');
    expect(hex(host.receive.decrypt(third))).toBe('462e20412e20486179656b');

    const fourth = host.send.encrypt(bytes('4361726c204d656e676572'));
    expect(hex(fourth)).toBe('174a35f11c689f4530d7208618e0564ae12f2f50ba8eb4df5382ff');
    expect(hex(device.receive.decrypt(fourth))).toBe('4361726c204d656e676572');
  });

  it('round-trips frames both ways, larger than one Noise message', () => {
    const { device, host } = handshake();
    const big = encodeUtf8(`{"type":"prompt","text":"${'é'.repeat(70_000)}"}`);
    for (let index = 0; index < 3; index += 1) {
      expect(decodeUtf8(host.receive.decrypt(device.send.encrypt(big)))).toBe(decodeUtf8(big));
      const answer = encodeUtf8(`{"n":${index}}`);
      expect(decodeUtf8(device.receive.decrypt(host.send.encrypt(answer)))).toBe(`{"n":${index}}`);
    }
  });

  it('refuses a tampered, replayed or reordered frame', () => {
    const tampered = handshake();
    const frame = tampered.device.send.encrypt(encodeUtf8('{"type":"pair"}'));
    const flipped = frame.slice();
    flipped[0] = flipped[0]! ^ 1;
    expect(() => tampered.host.receive.decrypt(flipped)).toThrow(/authenticate/);

    const replayed = handshake();
    const one = replayed.device.send.encrypt(encodeUtf8('one'));
    expect(decodeUtf8(replayed.host.receive.decrypt(one))).toBe('one');
    expect(() => replayed.host.receive.decrypt(one)).toThrow();

    const reordered = handshake();
    reordered.device.send.encrypt(encodeUtf8('first'));
    const second = reordered.device.send.encrypt(encodeUtf8('second'));
    expect(() => reordered.host.receive.decrypt(second)).toThrow();
  });

  it('completes only with the holder of the static key and the same prologue', () => {
    const gateway = generateKeyPair();
    const impostor = generateKeyPair();
    const initiator = new NoiseInitiator({ remoteStatic: gateway.publicKey });
    expect(() => respondForTest({ staticKey: impostor, message: initiator.message })).toThrow();

    const other = new NoiseInitiator({
      remoteStatic: gateway.publicKey,
      prologue: encodeUtf8('something else'),
    });
    expect(() => respondForTest({ staticKey: gateway, message: other.message })).toThrow();

    // An answer that was tampered with does not finish the handshake.
    const honest = new NoiseInitiator({ remoteStatic: gateway.publicKey });
    const answer = respondForTest({ staticKey: gateway, message: honest.message }).message;
    answer[answer.length - 1] = answer[answer.length - 1]! ^ 1;
    expect(() => honest.finish(answer)).toThrow();
  });
});

describe('encodings', () => {
  it('reads the golden sealed_key as the cacophony responder key', () => {
    const key = parseSealedKey('MeAwP9ZBjS-MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2I');
    expect(key && hex(key)).toBe('31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62');
    expect(parseSealedKey('MeAwP9ZBjS-MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2I=')).toBeUndefined();
    expect(parseSealedKey('MeAwP9ZBjS+MDni5HyLoyu0Pvkhlbc9HZ-SDT3Abj2I')).toBeUndefined();
    expect(parseSealedKey('AAAA')).toBeUndefined();
    expect(parseSealedKey(undefined)).toBeUndefined();
  });

  it('round-trips unpadded base64url of every length', () => {
    for (let length = 0; length < 70; length += 1) {
      const value = Uint8Array.from({ length }, (_, index) => (index * 37 + length) & 0xff);
      const text = encodeBase64Url(value);
      expect(text).not.toMatch(/[=+/]/);
      expect(text).toBe(Buffer.from(value).toString('base64url'));
      expect(decodeBase64Url(text)).toEqual(value);
    }
  });

  it('encodes UTF-8 as TextEncoder does and refuses a malformed sequence', () => {
    const text = 'plain, ünïcödé, 中文, 🦀, \u{10FFFF}';
    expect(encodeUtf8(text)).toEqual(new TextEncoder().encode(text));
    expect(decodeUtf8(encodeUtf8(text))).toBe(text);
    expect(() => decodeUtf8(Uint8Array.of(0xc3))).toThrow();
    expect(() => decodeUtf8(Uint8Array.of(0xc0, 0x80))).toThrow();
    expect(() => decodeUtf8(Uint8Array.of(0xed, 0xa0, 0x80))).toThrow();
  });
});
