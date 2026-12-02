/**
 * What the pairing screen accepts: a scanned QR code, or an address and the
 * eight-digit code the Mac shows.
 *
 * The QR payload is the contract's `QrPayload` (`docs/remote-protocol/
 * v1/pairing-qr.schema.json`): `protocol_version`, `address`, `gateway_id`,
 * a 256-bit `credential`, and optionally `host_name`. A code written by another
 * protocol version is refused with a reason, not parsed as something it is
 * not. The manual code is the host's eight digits, accepted with the separator,
 * spaces, or bare, and stored the way the Mac draws it (`1234-5678`).
 */
import { RemoteClientError, SEALED_REFUSED } from '@/remote/client';
import { UnreachableAddressesError } from '@/remote/dial';
import { PROTOCOL_VERSION, type QrPayload } from '@/remote/protocol';
import { ProtocolError, decodeQrPayload } from '@/remote/wire';

import { PairingAddressError, candidateAddresses, normaliseAddress } from './address';

/** Which secret this input carries: the QR credential, or the manual code. */
export type PairingSource = 'qr' | 'manual';

/** A validated pairing attempt, ready for the `pair` handshake. */
export interface PairingInput {
  source: PairingSource;
  /** `credential`: a QR code. `code`: the eight digits, typed by hand. */
  method: 'credential' | 'code';
  /** Canonical `host:port`, the first address to try. */
  address: string;
  /**
   * More canonical addresses of the same gateway, tried in order when
   * `address` does not answer. Absent when there are none.
   */
  alternates?: string[];
  /** The credential, or the canonical `1234-5678` code. */
  secret: string;
  gatewayId?: string;
  hostName?: string;
  /**
   * The gateway's `sealed_key` (unpadded base64url X25519 public key): every
   * connection to it is sealed end to end. Absent for an older gateway.
   */
  sealedKey?: string;
  /**
   * Relays the host is registered with, `rustcode-relay://host:port`, from
   * the QR code's `relay`. Never used to pair; dialled later, sealed, by key.
   */
  relays?: string[];
}

export type PairingParseErrorReason =
  | 'empty'
  | 'not_json'
  | 'invalid_payload'
  | 'wrong_version'
  | 'invalid_address'
  | 'invalid_code';

export class PairingParseError extends Error {
  readonly reason: PairingParseErrorReason;

  constructor(reason: PairingParseErrorReason, message: string) {
    super(message);
    this.name = 'PairingParseError';
    this.reason = reason;
  }
}

/**
 * Decodes one scanned QR code. Throws a `PairingParseError` whose `reason`
 * says whether the text was not JSON, not a pairing payload, another protocol
 * version, or named an address that cannot be dialled.
 */
export function parsePairingQr(text: string): PairingInput {
  const trimmed = text.trim();
  if (!trimmed) throw new PairingParseError('empty', 'The QR code was empty');

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new PairingParseError('not_json', 'That QR code is not a RustCode pairing code');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PairingParseError('invalid_payload', 'That QR code is not a RustCode pairing code');
  }

  let payload: QrPayload;
  try {
    payload = decodeQrPayload(trimmed);
  } catch (error) {
    throw new PairingParseError(
      'invalid_payload',
      error instanceof ProtocolError
        ? 'That QR code is missing part of a pairing payload'
        : 'That QR code could not be read',
    );
  }

  if (payload.protocolVersion !== PROTOCOL_VERSION) {
    throw new PairingParseError(
      'wrong_version',
      `That code is protocol version ${payload.protocolVersion}; this app speaks ${PROTOCOL_VERSION}. Update the app.`,
    );
  }
  if (!payload.gatewayId) {
    throw new PairingParseError('invalid_payload', 'That QR code does not name a host');
  }
  if (!payload.credential) {
    throw new PairingParseError('invalid_payload', 'That QR code does not carry a pairing credential');
  }

  let address: string;
  try {
    address = normaliseAddress(payload.address);
  } catch (error) {
    throw new PairingParseError(
      'invalid_address',
      error instanceof PairingAddressError ? error.message : 'That QR code names an unusable address',
    );
  }

  // A malformed alternate is dropped: the primary address is the contract,
  // the alternates only a hint from a newer Mac.
  const alternates = candidateAddresses(address, payload.alternates).slice(1);

  return {
    source: 'qr',
    method: 'credential',
    address,
    ...(alternates.length > 0 ? { alternates } : {}),
    secret: payload.credential,
    gatewayId: payload.gatewayId,
    hostName: payload.hostName,
    ...(payload.sealedKey ? { sealedKey: payload.sealedKey } : {}),
    ...(payload.relay ? { relays: [payload.relay] } : {}),
  };
}

/**
 * Validates the manual form: an address that can be dialled and the eight
 * digits the Mac shows. The host accepts the code with or without its
 * separator; the canonical form is stored so the same pairing is recognised.
 */
export function parseManualPairing(input: {
  address: string;
  code: string;
  /** More addresses of the same Mac, from a Bonjour record. */
  alternates?: readonly string[];
}): PairingInput {
  let address: string;
  try {
    address = normaliseAddress(input.address);
  } catch (error) {
    throw new PairingParseError(
      'invalid_address',
      error instanceof PairingAddressError ? error.message : 'Enter an address like 100.92.13.44:17879',
    );
  }

  const digits = pairingCodeDigits(input.code);
  if (digits.length !== 8) {
    throw new PairingParseError('invalid_code', 'The code is the eight digits shown on the Mac');
  }

  const alternates = candidateAddresses(address, input.alternates).slice(1);

  return {
    source: 'manual',
    method: 'code',
    address,
    ...(alternates.length > 0 ? { alternates } : {}),
    secret: `${digits.slice(0, 4)}-${digits.slice(4)}`,
  };
}

/** The eight digits of a typed code, ignoring the separator and spaces. */
export function pairingCodeDigits(input: string): string {
  return input.replace(/[^0-9]/g, '').slice(0, 8);
}

/** Draws a typed code as `1234-5678`, keeping a partial entry readable. */
export function formatPairingCode(input: string): string {
  const digits = pairingCodeDigits(input);
  if (digits.length <= 4) return digits;
  return `${digits.slice(0, 4)}-${digits.slice(4)}`;
}

/** Whether the field holds all eight digits. */
export function isCompletePairingCode(input: string): boolean {
  return pairingCodeDigits(input).length === 8;
}

/**
 * A message for the form, whatever the pairing step threw. The host answers
 * one `pairing_failed` for a wrong, expired and already-used code on purpose,
 * so the wording is the same for all three and points at a fresh code.
 */
export function pairingErrorMessage(error: unknown): string {
  if (error instanceof UnreachableAddressesError && error.tried.length > 1) {
    return `${baseErrorMessage(error)} Tried ${error.tried.join(', ')}.`;
  }
  return baseErrorMessage(error);
}

function baseErrorMessage(error: unknown): string {
  if (error instanceof RemoteClientError) {
    switch (error.code) {
      case 'pairing_failed':
        return 'That code is wrong, expired, or already used. Ask the Mac for a new one.';
      case 'rate_limited':
        return error.retryAfterSecs
          ? `Too many wrong codes on the Mac. Try again in ${formatWait(error.retryAfterSecs)}.`
          : 'Too many wrong codes on the Mac. Try again shortly.';
      case 'unsupported_version':
        return 'The Mac speaks another protocol version. Update the app and the Mac.';
      case 'busy':
        return 'The Mac is at its connection or device limit. Try again in a moment.';
      case 'unauthorized':
        return 'The Mac no longer accepts this device. Pair it again with a fresh code.';
      case SEALED_REFUSED:
        return error.message;
      default:
        break;
    }
    if (error.kind === 'timeout') {
      return 'The Mac did not answer. Check the address and that remote access is on.';
    }
    if (error.kind === 'socket_error' || error.kind === 'connection_closed') {
      return 'Could not reach the Mac at that address. Check the network, then try again.';
    }
    if (error.message) return error.message;
  }
  if (
    error instanceof PairingParseError ||
    error instanceof PairingAddressError ||
    error instanceof Error
  ) {
    return error.message;
  }
  return 'Pairing failed';
}

/** `240` → `4 minutes`; short enough for the form. */
function formatWait(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} seconds`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}
