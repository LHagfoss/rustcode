/**
 * The folder picker's own rules: what to say when the Mac refuses a listing or
 * a new thread, and whether a typed first prompt is really there.
 *
 * The host refuses a folder outside the user's home or a configured root with
 * `invalid_request` and a message that says why (docs/remote-protocol, "Folder
 * browsing"), so that message is shown as it is; the codes below are the ones
 * where the host's message would tell the user nothing to do.
 */
import { ConnectionActionError } from '@/connection/manager';
import { RemoteClientError } from '@/remote/client';

/**
 * The host capability that would let the phone choose a new thread's harness
 * and model. No gateway advertises it yet: v1's `create_thread` carries the
 * folder only, so the picker stays hidden until a host names this flag. The
 * options are sent only to a host that advertised it, because until then they
 * would be fields the contract does not define.
 */
export const THREAD_CREATE_OPTIONS = 'thread_create_options';

/** The harness and model to send with `create_thread`, when a host takes them. */
export interface NewThreadOptions {
  harness?: string;
  model?: string;
}

/** Whether the gateway advertises the creation options a picker needs. */
export function createOptionsOffered(capabilities: readonly string[]): boolean {
  return capabilities.includes(THREAD_CREATE_OPTIONS);
}

/**
 * The options to send, or `undefined` when the host does not take them or no
 * harness was chosen. A model belongs to a harness, so a model without one is
 * left out too: the Mac's default harness would then be sent a name it may not
 * know.
 */
export function newThreadOptions(
  offered: boolean,
  input: { harness: string; model: string },
): NewThreadOptions | undefined {
  if (!offered) return undefined;
  const harness = input.harness.trim();
  if (harness === '') return undefined;
  const model = input.model.trim();
  return { harness, ...(model === '' ? {} : { model }) };
}

/** Where the screen goes once the host has created the thread. */
export interface CreatedThreadRoute {
  pathname: '/thread/[id]';
  params: { id: string; notice?: string; draft?: string };
}

/** The part of `ConnectionManager.createThread`'s answer the route needs. */
export interface CreatedThreadOutcome {
  threadId: string;
  promptError?: unknown;
}

/**
 * The route to open after `createThread`. The thread exists whatever happened
 * to its first prompt, so it is always opened; a prompt that did not reach the
 * host becomes a notice on that screen, and its text goes back in the composer
 * so it is not retyped.
 */
export function createdThreadRoute(
  created: CreatedThreadOutcome,
  sentPrompt?: string,
): CreatedThreadRoute {
  const params: CreatedThreadRoute['params'] = { id: created.threadId };
  if (created.promptError !== undefined) {
    params.notice = `The thread was created, but its first prompt was not sent. ${newThreadMessage(
      created.promptError,
    )}`;
    if (sentPrompt !== undefined && sentPrompt !== '') params.draft = sentPrompt;
  }
  return { pathname: '/thread/[id]', params };
}

/** The prompt to send, or `undefined` when the field is blank. */
export function firstPrompt(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** A sentence for whatever the picker's request threw. */
export function newThreadMessage(error: unknown): string {
  if (error instanceof RemoteClientError) {
    switch (error.code) {
      case 'invalid_request':
        // The host explains which folder it refuses and why.
        if (error.message) return error.message;
        return 'The Mac refused that folder. Pick one inside your home folder.';
      case 'unsupported_operation':
        return 'This Mac’s RustCode cannot start threads remotely. Update RustCode on the Mac.';
      case 'busy':
        return 'The Mac is busy. Try again in a moment.';
      case 'owner_unavailable':
        return 'The Mac could not start the thread in time. Try again.';
      case 'unauthorized':
      case 'revoked':
        return 'The Mac no longer accepts this device. Pair it again with a fresh code.';
      default:
        break;
    }
    if (error.kind === 'timeout') {
      return 'The Mac did not answer in time. Check that it is awake, then try again.';
    }
    if (error.kind === 'connection_closed' || error.kind === 'socket_error') {
      return 'The connection to the Mac dropped. Reconnect on the home screen, then try again.';
    }
    if (error.kind === 'not_connected') {
      return 'The app is not connected to the Mac. Reconnect on the home screen.';
    }
    return error.message || 'The Mac refused the request.';
  }
  if (error instanceof ConnectionActionError) {
    if (error.kind === 'not_connected') {
      return 'The app is not connected to the Mac. Reconnect on the home screen.';
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return 'The Mac did not answer. Try again.';
}
