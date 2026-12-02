/**
 * The pairing screen as data: the three steps a person follows on the Mac, and
 * the sentence a failed attempt deserves.
 *
 * The wording lives here rather than in the screen so it can be unit-tested
 * (`test/pairing-onboarding.test.ts`), and so one failure never gets two
 * different explanations: `pairingErrorMessage` says what went wrong,
 * `pairingHint` says what to try, and `PairingHint` says whether the phone can
 * do anything about it.
 */
import { PairingAddressError } from '@/pairing/address';
import { pairingErrorMessage, PairingParseError } from '@/pairing/parse';
import { RemoteClientError } from '@/remote/client';

/** One numbered step of the first-run instructions. */
export interface PairingStep {
  /** The number drawn beside the step. */
  index: number;
  title: string;
  body: string;
}

/**
 * What the Mac has to do before this phone can pair with it, in the order a
 * person does it. The Mac shows a QR code and an eight-digit code once remote
 * access is on; either one pairs.
 */
export const PAIRING_STEPS: PairingStep[] = [
  {
    index: 1,
    title: 'Open RustCode on your Mac',
    body: 'The app, or any terminal running the RustCode CLI.',
  },
  {
    index: 2,
    title: 'Turn on remote access',
    body: 'Settings › Remote access in the app, or run /remote in a terminal. The Mac then shows a QR code and an eight-digit code.',
  },
  {
    index: 3,
    title: 'Scan the code',
    body: 'Point this phone at the Mac’s QR code, or type its address and the eight digits by hand.',
  },
];

/** What the phone can offer a user whose pairing attempt failed. */
export type PairingHintAction = 'retry' | 'scan' | 'none';

export interface PairingHint {
  /** What went wrong, in one sentence. */
  message: string;
  /**
   * What to do next. Shown under the message; omitted when the message already
   * says everything there is to do.
   */
  hint?: string;
  /**
   * The one button that helps: try the same form again, scan a fresh code, or
   * nothing when the message already says it all.
   */
  action: PairingHintAction;
}

/** Both devices on one network, or a tunnel that puts them there. */
export const NETWORK_HINT =
  'This phone must be on the same Wi-Fi as the Mac, or both on NetBird. Check that remote access is still on there.';

/**
 * The sentence for a failed pairing. The message comes from the pairing input
 * and handshake layers, so there is one wording per failure; the hint adds what
 * a person can do about that class of failure.
 */
export function pairingHint(error: unknown): PairingHint {
  const message = pairingErrorMessage(error);

  if (error instanceof PairingParseError) {
    switch (error.reason) {
      case 'wrong_version':
        return { message, hint: 'Update the RustCode app on this phone.', action: 'none' };
      case 'invalid_address':
        return {
          message,
          hint: 'The Mac prints its address under the QR code, with the port after a colon.',
          action: 'none',
        };
      case 'invalid_code':
      case 'empty':
        return {
          message,
          hint: 'The code is eight digits; the Mac shows it under the QR code.',
          action: 'none',
        };
      default:
        return {
          message,
          hint: 'Scan the code again, or type the address and code from the Mac.',
          action: 'retry',
        };
    }
  }

  if (error instanceof PairingAddressError) {
    return {
      message,
      hint: 'It reads like 100.92.13.44:17879: the Mac’s address, then its port.',
      action: 'none',
    };
  }

  if (error instanceof RemoteClientError) {
    switch (error.code) {
      case 'pairing_failed':
        return {
          message,
          hint: 'Every code works once and expires; show a fresh one on the Mac.',
          action: 'scan',
        };
      case 'rate_limited':
        return { message, hint: 'Wait for the Mac to accept another attempt.', action: 'none' };
      case 'busy':
        return {
          message,
          hint: 'Close a pairing on another device, then try again.',
          action: 'retry',
        };
      case 'unauthorized':
      case 'revoked':
      case 'sealed_refused':
        return { message, hint: 'Pair this phone again with a fresh code.', action: 'retry' };
      case 'unsupported_version':
        return { message, hint: 'Update the RustCode app and the Mac.', action: 'none' };
      case 'shutting_down':
        return {
          message,
          hint: 'The Mac’s remote gateway is stopping. Turn remote access on there again.',
          action: 'none',
        };
      case 'internal':
        return {
          message,
          hint: 'The Mac hit an internal error; its gateway log says what happened.',
          action: 'none',
        };
      default:
        break;
    }
    // Only a failure to reach the Mac earns the network hint; a wrong code or
    // a refusal must not send someone to check their Wi-Fi.
    if (isReachabilityFailure(error)) return { message, hint: NETWORK_HINT, action: 'retry' };
    return { message, action: 'none' };
  }

  return { message, action: 'none' };
}

/**
 * Whether a failure is about reaching the Mac at all, which is the case the
 * network hint (same Wi-Fi, or NetBird) answers. Used to keep that hint off
 * failures a wrong code caused.
 */
export function isReachabilityFailure(error: unknown): boolean {
  if (!(error instanceof RemoteClientError)) return false;
  return (
    error.kind === 'timeout' ||
    error.kind === 'socket_error' ||
    error.kind === 'connection_closed' ||
    error.kind === 'handshake_rejected'
  );
}
