/**
 * `Noise_NK_25519_ChaChaPoly_SHA256`, the initiator's side, for sealed gateway
 * connections (`docs/remote-protocol/README.md`, "Sealed connections").
 *
 * The phone knows the gateway's static X25519 key from the pairing QR code, so
 * one handshake message each way gives an encrypted session that only that
 * gateway can complete, on any network. The device still proves itself inside
 * with its token, exactly as on a plain socket.
 *
 * Revision 34 of the Noise specification, with the gateway's one difference:
 * a transport message is not capped at 65535 bytes, because the WebSocket
 * frame around it carries its length. Mirrors
 * `rustcode/engine/src/remote_gateway/noise.rs` and is checked against the
 * same cacophony test vector. Pure TypeScript: the randomness is injected.
 */
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { x25519 } from '@noble/curves/ed25519.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const NOISE_PROTOCOL_NAME = 'Noise_NK_25519_ChaChaPoly_SHA256';

/** Bound into every sealed handshake, so no other transcript completes as one. */
export const SEALED_PROLOGUE = encodeUtf8('rustcode-remote-sealed-v1');

const KEY_BYTES = 32;
const TAG_BYTES = 16;
const MAX_NONCE = 2n ** 64n - 1n;

/** Fills `length` bytes from a CSPRNG. */
export type RandomBytes = (length: number) => Uint8Array;

/**
 * The platform's CSPRNG (`crypto.getRandomValues`; the app installs it from
 * `expo-crypto` where the runtime has none). Never falls back to anything
 * weaker: without one, a sealed connection cannot start.
 */
export const systemRandomBytes: RandomBytes = (length) => {
  const crypto = globalThis.crypto as
    | { getRandomValues?: <T extends Uint8Array>(array: T) => T }
    | undefined;
  if (!crypto?.getRandomValues) {
    throw new Error('no secure random source for a sealed connection');
  }
  return crypto.getRandomValues(new Uint8Array(length));
};

export class NoiseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoiseError';
  }
}

/** An X25519 key pair. */
export interface KeyPair {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

export function keyPairFromPrivate(privateKey: Uint8Array): KeyPair {
  if (privateKey.length !== KEY_BYTES) throw new NoiseError('an X25519 private key is 32 bytes');
  return { privateKey, publicKey: x25519.getPublicKey(privateKey) };
}

export function generateKeyPair(random: RandomBytes = systemRandomBytes): KeyPair {
  return keyPairFromPrivate(random(KEY_BYTES));
}

function agree(key: KeyPair, peer: Uint8Array): Uint8Array {
  if (peer.length !== KEY_BYTES) throw new NoiseError('an X25519 public key is 32 bytes');
  try {
    return x25519.getSharedSecret(key.privateKey, peer);
  } catch {
    throw new NoiseError("the peer's X25519 key is unusable");
  }
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Noise's two-output HKDF over HMAC-SHA-256. */
function hkdf2(chainingKey: Uint8Array, input: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmac(sha256, chainingKey, input);
  const first = hmac(sha256, temp, Uint8Array.of(1));
  const second = hmac(sha256, temp, concat(first, Uint8Array.of(2)));
  return [first, second];
}

/** 4 zero bytes, then the 64-bit counter little-endian. */
function nonceFor(counter: bigint): Uint8Array {
  const nonce = new Uint8Array(12);
  new DataView(nonce.buffer).setBigUint64(4, counter, true);
  return nonce;
}

/** One direction's key and message counter. */
export class CipherState {
  private readonly key: Uint8Array;
  private counter = 0n;

  constructor(key: Uint8Array) {
    this.key = key;
  }

  private nextNonce(): Uint8Array {
    if (this.counter >= MAX_NONCE) {
      throw new NoiseError('the sealed connection used up its nonces');
    }
    const nonce = nonceFor(this.counter);
    this.counter += 1n;
    return nonce;
  }

  seal(associated: Uint8Array, plaintext: Uint8Array): Uint8Array {
    return chacha20poly1305(this.key, this.nextNonce(), associated).encrypt(plaintext);
  }

  open(associated: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (ciphertext.length < TAG_BYTES) throw new NoiseError('a sealed frame is too short');
    const nonce = this.nextNonce();
    try {
      return chacha20poly1305(this.key, nonce, associated).decrypt(ciphertext);
    } catch {
      throw new NoiseError('a sealed frame did not authenticate');
    }
  }

  /** Seals a transport message. */
  encrypt(plaintext: Uint8Array): Uint8Array {
    return this.seal(new Uint8Array(0), plaintext);
  }

  /**
   * Opens a transport message. A failure leaves the connection unusable: the
   * counters no longer agree.
   */
  decrypt(ciphertext: Uint8Array): Uint8Array {
    return this.open(new Uint8Array(0), ciphertext);
  }
}

/** Noise's symmetric state during the handshake. */
class SymmetricState {
  chainingKey: Uint8Array;
  hash: Uint8Array;
  private cipher?: CipherState;

  constructor(prologue: Uint8Array) {
    // The protocol name is exactly 32 bytes, so it is used as is.
    const name = encodeUtf8(NOISE_PROTOCOL_NAME);
    this.chainingKey = name;
    this.hash = name;
    this.mixHash(prologue);
  }

  mixHash(data: Uint8Array): void {
    this.hash = sha256(concat(this.hash, data));
  }

  mixKey(input: Uint8Array): void {
    const [chainingKey, key] = hkdf2(this.chainingKey, input);
    this.chainingKey = chainingKey;
    this.cipher = new CipherState(key);
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher ? this.cipher.seal(this.hash, plaintext) : plaintext.slice();
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher ? this.cipher.open(this.hash, ciphertext) : ciphertext.slice();
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const [first, second] = hkdf2(this.chainingKey, new Uint8Array(0));
    return [new CipherState(first), new CipherState(second)];
  }
}

/** Both directions of a finished handshake. */
export interface NoiseTransport {
  send: CipherState;
  receive: CipherState;
  /** The handshake hash, the same on both ends. */
  handshakeHash: Uint8Array;
}

/** An initiator waiting for the responder's answer. */
export class NoiseInitiator {
  private readonly state: SymmetricState;
  private readonly ephemeral: KeyPair;
  /** The first handshake message, to send. */
  readonly message: Uint8Array;
  private finished = false;

  /**
   * Starts a handshake with the responder whose static key is
   * `remoteStatic`. `ephemeral` is for the test vector; leave it out.
   */
  constructor(options: {
    remoteStatic: Uint8Array;
    prologue?: Uint8Array;
    payload?: Uint8Array;
    random?: RandomBytes;
    ephemeral?: KeyPair;
  }) {
    if (options.remoteStatic.length !== KEY_BYTES) {
      throw new NoiseError('an X25519 public key is 32 bytes');
    }
    this.ephemeral = options.ephemeral ?? generateKeyPair(options.random);
    this.state = new SymmetricState(options.prologue ?? SEALED_PROLOGUE);
    this.state.mixHash(options.remoteStatic);
    this.state.mixHash(this.ephemeral.publicKey);
    this.state.mixKey(agree(this.ephemeral, options.remoteStatic));
    this.message = concat(
      this.ephemeral.publicKey,
      this.state.encryptAndHash(options.payload ?? new Uint8Array(0)),
    );
  }

  /** Reads the responder's answer; returns its payload and the transport. */
  finish(message: Uint8Array): { payload: Uint8Array; transport: NoiseTransport } {
    if (this.finished) throw new NoiseError('the sealed handshake is already finished');
    if (message.length < KEY_BYTES + TAG_BYTES) {
      throw new NoiseError('the sealed handshake answer is too short');
    }
    this.finished = true;
    const responderEphemeral = message.subarray(0, KEY_BYTES);
    this.state.mixHash(responderEphemeral);
    this.state.mixKey(agree(this.ephemeral, responderEphemeral));
    const payload = this.state.decryptAndHash(message.subarray(KEY_BYTES));
    const [toResponder, toInitiator] = this.state.split();
    return {
      payload,
      transport: { send: toResponder, receive: toInitiator, handshakeHash: this.state.hash },
    };
  }
}

/**
 * The responder's side, for tests only: the app never answers a handshake.
 * Kept beside the initiator so both follow the same symmetric state.
 */
export function respondForTest(options: {
  staticKey: KeyPair;
  message: Uint8Array;
  prologue?: Uint8Array;
  payload?: Uint8Array;
  ephemeral?: KeyPair;
  random?: RandomBytes;
}): { payload: Uint8Array; message: Uint8Array; transport: NoiseTransport } {
  const { staticKey, message } = options;
  if (message.length < KEY_BYTES + TAG_BYTES) {
    throw new NoiseError('the sealed handshake message is too short');
  }
  const ephemeral = options.ephemeral ?? generateKeyPair(options.random);
  const state = new SymmetricState(options.prologue ?? SEALED_PROLOGUE);
  state.mixHash(staticKey.publicKey);
  const initiatorEphemeral = message.subarray(0, KEY_BYTES);
  state.mixHash(initiatorEphemeral);
  state.mixKey(agree(staticKey, initiatorEphemeral));
  const received = state.decryptAndHash(message.subarray(KEY_BYTES));
  state.mixHash(ephemeral.publicKey);
  state.mixKey(agree(ephemeral, initiatorEphemeral));
  const answer = concat(
    ephemeral.publicKey,
    state.encryptAndHash(options.payload ?? new Uint8Array(0)),
  );
  const [toResponder, toInitiator] = state.split();
  return {
    payload: received,
    message: answer,
    transport: { send: toInitiator, receive: toResponder, handshakeHash: state.hash },
  };
}

// ---------------------------------------------------------------------------
// Unpadded base64url, without `Buffer` (React Native has none).
// ---------------------------------------------------------------------------

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const LOOKUP = new Map([...ALPHABET].map((char, index) => [char, index]));

export function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!;
    const b = bytes[index + 1];
    const c = bytes[index + 2];
    out += ALPHABET[a >> 2];
    out += ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)];
    if (b !== undefined) out += ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)];
    if (c !== undefined) out += ALPHABET[c & 63];
  }
  return out;
}

/** Decodes unpadded base64url; throws a `NoiseError` on anything else. */
export function decodeBase64Url(text: string): Uint8Array {
  const input = text.trim();
  if (input.length % 4 === 1) throw new NoiseError('not base64url');
  const out = new Uint8Array(Math.floor((input.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let offset = 0;
  for (const char of input) {
    const digit = LOOKUP.get(char);
    if (digit === undefined) throw new NoiseError('not base64url');
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[offset++] = (value >> bits) & 0xff;
    }
  }
  // The leftover bits of a canonical encoding are zero.
  if ((value & ((1 << bits) - 1)) !== 0) throw new NoiseError('not base64url');
  return out;
}

/**
 * The gateway's `sealed_key` as 32 bytes, or undefined when it is not one
 * (absent, not base64url, the wrong length).
 */
export function parseSealedKey(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const bytes = decodeBase64Url(value);
    return bytes.length === KEY_BYTES ? bytes : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// UTF-8, without relying on `TextDecoder` (not every Hermes has one).
// ---------------------------------------------------------------------------

export function encodeUtf8(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text) {
    const point = char.codePointAt(0)!;
    if (point < 0x80) {
      out.push(point);
    } else if (point < 0x800) {
      out.push(0xc0 | (point >> 6), 0x80 | (point & 63));
    } else if (point < 0x10000) {
      // A lone surrogate becomes U+FFFD, as `TextEncoder` does.
      const code = point >= 0xd800 && point <= 0xdfff ? 0xfffd : point;
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    } else {
      out.push(
        0xf0 | (point >> 18),
        0x80 | ((point >> 12) & 63),
        0x80 | ((point >> 6) & 63),
        0x80 | (point & 63),
      );
    }
  }
  return Uint8Array.from(out);
}

/** Strict UTF-8: a malformed sequence throws a `NoiseError`. */
export function decodeUtf8(bytes: Uint8Array): string {
  let out = '';
  let chunk: number[] = [];
  const flush = () => {
    out += String.fromCodePoint(...chunk);
    chunk = [];
  };
  for (let index = 0; index < bytes.length; ) {
    const first = bytes[index]!;
    let length: number;
    let point: number;
    let min: number;
    if (first < 0x80) {
      length = 1;
      point = first;
      min = 0;
    } else if (first >= 0xc2 && first < 0xe0) {
      length = 2;
      point = first & 31;
      min = 0x80;
    } else if (first >= 0xe0 && first < 0xf0) {
      length = 3;
      point = first & 15;
      min = 0x800;
    } else if (first >= 0xf0 && first < 0xf5) {
      length = 4;
      point = first & 7;
      min = 0x10000;
    } else {
      throw new NoiseError('a sealed frame is not UTF-8');
    }
    if (index + length > bytes.length) throw new NoiseError('a sealed frame is not UTF-8');
    for (let offset = 1; offset < length; offset += 1) {
      const next = bytes[index + offset]!;
      if ((next & 0xc0) !== 0x80) throw new NoiseError('a sealed frame is not UTF-8');
      point = (point << 6) | (next & 63);
    }
    if (point < min || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) {
      throw new NoiseError('a sealed frame is not UTF-8');
    }
    chunk.push(point);
    if (chunk.length >= 4096) flush();
    index += length;
  }
  flush();
  return out;
}
