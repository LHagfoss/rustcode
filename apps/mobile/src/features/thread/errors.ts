/**
 * What to tell the user when a mutation did not reach the host, or the host
 * refused it.
 *
 * The manager throws `ConnectionActionError` for a local precondition and the
 * remote client throws `RemoteClientError` for the host's answer; both carry a
 * `kind` and, for the host, a protocol `code`. The protocol's `message` is
 * written for a client's log, so the codes a user can act on get their own
 * line here and anything else falls back to the host's own words.
 */

const MESSAGES: Record<string, string> = {
  not_connected: 'The app is not connected to a host.',
  unknown_thread: 'That thread is no longer shared by the host.',
  no_turn: 'No turn is running on that thread.',
  no_question: 'That question is no longer pending.',
  busy: 'A turn is already running; steer it or queue the message instead.',
  not_running: 'No turn is running on that thread.',
  stale_turn: 'That turn already ended.',
  stale_question: 'The question was already answered or dismissed.',
  stale_approval: 'The approval was already answered.',
  stale_thread: 'The thread was shared again; open it once more.',
  invalid_answer: 'The host did not accept that answer.',
  owner_unavailable: 'The Mac is not answering for this thread right now.',
  rate_limited: 'The host is busy; try again in a moment.',
  open_elsewhere: 'The thread is open on another device.',
  not_found: 'The host no longer has that thread.',
  receipt_capacity: 'The host cannot record more requests; stop and share the thread again.',
  internal: 'The host hit an internal error.',
  unsupported_operation: 'This host does not support that operation.',
};

const FALLBACK = 'The request did not go through.';

export function actionErrorMessage(failure: unknown): string {
  if (typeof failure === 'string' && failure.trim() !== '') return failure;
  if (failure && typeof failure === 'object') {
    const code = (failure as { code?: unknown }).code;
    if (typeof code === 'string' && MESSAGES[code]) return MESSAGES[code] as string;
    const message = (failure as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim() !== '') return message;
  }
  return FALLBACK;
}
