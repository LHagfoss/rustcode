/**
 * What the composer does with the text it holds.
 *
 * The contract has three ways to send: `submit` starts a turn, `steer`
 * redirects the running one, and `queue` waits for it to end. The desktop
 * defaults to steering and offers queueing; this module is the same rule for
 * the phone, kept out of the component so it can be tested.
 */
export type ComposerMode = 'submit' | 'steer' | 'queue';

export interface ComposerPlan {
  /** Which operation Send would send. */
  mode: ComposerMode;
  canSend: boolean;
  sendLabel: string;
  /** Why Send is inactive, when the app can say so in a line. */
  blocked?: string;
  /** Whether the host said the running turn takes a steer. */
  steerAvailable: boolean;
  /** Whether a toggle between steering and queueing makes sense right now. */
  showQueueToggle: boolean;
  /** Whether a Stop button belongs beside Send. */
  stopAvailable: boolean;
}

export interface ComposerInput {
  /** The connection is `ready`: a request can reach the host. */
  connected: boolean;
  /** A turn is running on the attached thread. */
  live: boolean;
  /** `turn.can_steer` from the snapshot; only the host knows. */
  canSteer: boolean;
  /** The user asked for queueing instead of steering. */
  queueInstead: boolean;
  text: string;
  /** A send is in flight; the composer ignores another. */
  sending?: boolean;
}

export function composerPlan(input: ComposerInput): ComposerPlan {
  const steerAvailable = input.live && input.canSteer;
  const showQueueToggle = steerAvailable;
  // A running turn that takes no steer is queued, not refused.
  const mode: ComposerMode = !input.live
    ? 'submit'
    : input.queueInstead || !input.canSteer
      ? 'queue'
      : 'steer';

  const blocked = !input.connected
    ? 'Not connected to a host.'
    : input.sending
      ? 'Sending…'
      : undefined;

  return {
    mode,
    canSend: blocked === undefined && input.text.trim() !== '',
    sendLabel: mode === 'submit' ? 'Send' : mode === 'queue' ? 'Queue' : 'Steer',
    ...(blocked === undefined ? {} : { blocked }),
    steerAvailable,
    showQueueToggle,
    stopAvailable: input.live && input.connected,
  };
}
