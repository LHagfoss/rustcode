/**
 * The device key: one Ed25519 key pair per install of this app, which signs
 * this phone in to a gateway that lists `key_auth` and proves it to a relay.
 * Contract: `docs/remote-protocol/README.md`, "Device keys", and the relay's
 * `signed_message` (`rustcode/engine/src/remote_relay/protocol.rs`).
 *
 * The public key travels as unpadded base64url of its 32 bytes, a signature
 * as unpadded base64url of its 64 bytes. The private key never leaves the
 * device: it is kept in the secure store (`pairing/device-key.ts`) and is only
 * ever used here, to sign.
 */
import { ed25519 } from '@noble/curves/ed25519.js';

import {
  type RandomBytes,
  decodeBase64Url,
  encodeBase64Url,
  encodeUtf8,
  systemRandomBytes,
} from './noise';

/** What a gateway's `authenticate` signature is domain-separated by. */
export const AUTH_SIGNATURE_DOMAIN = 'rustcode-remote-auth-v1';

/** What a relay dial's signature is domain-separated by. */
export const RELAY_SIGNATURE_DOMAIN = 'rustcode-relay-v1';

/** The gateway capability that takes `public_key` and signatures. */
export const KEY_AUTH_CAPABILITY = 'key_auth';

const SECRET_KEY_BYTES = 32;

export interface DeviceKey {
  /** The raw public key, unpadded base64url. Not a secret. */
  readonly publicKey: string;
  /** Signs `message`; the signature as unpadded base64url. */
  sign(message: Uint8Array): string;
}

/** A device key from its 32-byte secret. */
export function deviceKeyFromSecret(secret: Uint8Array): DeviceKey {
  if (secret.length !== SECRET_KEY_BYTES) {
    throw new Error('a device key secret is 32 bytes');
  }
  const held = Uint8Array.from(secret);
  const publicKey = encodeBase64Url(ed25519.getPublicKey(held));
  return {
    publicKey,
    sign: (message) => encodeBase64Url(ed25519.sign(message, held)),
  };
}

/** A fresh 32-byte secret from the CSPRNG. */
export function generateDeviceKeySecret(random: RandomBytes = systemRandomBytes): Uint8Array {
  const secret = random(SECRET_KEY_BYTES);
  if (secret.length !== SECRET_KEY_BYTES) throw new Error('the CSPRNG returned too few bytes');
  return secret;
}

/** The stored form of a secret: unpadded base64url. */
export function encodeDeviceKeySecret(secret: Uint8Array): string {
  return encodeBase64Url(secret);
}

/** A stored secret, or `undefined` when it is not 32 bytes of base64url. */
export function decodeDeviceKeySecret(text: string): Uint8Array | undefined {
  try {
    const bytes = decodeBase64Url(text.trim());
    return bytes.length === SECRET_KEY_BYTES ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** Each part followed by a zero byte, so no value can shift into another. */
function zeroTerminated(parts: readonly string[]): Uint8Array {
  const encoded = parts.map(encodeUtf8);
  const out = new Uint8Array(encoded.reduce((total, part) => total + part.length + 1, 0));
  let offset = 0;
  for (const part of encoded) {
    out.set(part, offset);
    offset += part.length + 1;
  }
  return out;
}

/**
 * What a device signs to `authenticate` on the socket whose `described`
 * frame gave `challenge`: `rustcode-remote-auth-v1`, the gateway id, the
 * challenge and the device id, each followed by a zero byte.
 */
export function authSignedMessage(
  gatewayId: string,
  challenge: string,
  deviceId: string,
): Uint8Array {
  return zeroTerminated([AUTH_SIGNATURE_DOMAIN, gatewayId, challenge, deviceId]);
}

/**
 * What a device signs to dial `machineId` (the host's gateway id) through the
 * relay `relayId`: `rustcode-relay-v1`, `client`, the relay id, the challenge
 * and the machine id, each followed by a zero byte.
 */
export function relaySignedMessage(
  relayId: string,
  challenge: string,
  machineId: string,
): Uint8Array {
  return zeroTerminated([RELAY_SIGNATURE_DOMAIN, 'client', relayId, challenge, machineId]);
}
