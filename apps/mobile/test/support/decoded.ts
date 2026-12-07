/**
 * Small helpers for the golden-frame tests: where the fixtures are, how to read
 * one, and how the v1 session names translate to the thread names this client
 * uses.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const goldenDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'golden');

export type DecodedResultExpectation =
  | { kind: 'threads' }
  | { kind: 'event'; eventType: string }
  | { kind: 'response'; resultType: string };

export function json(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/**
 * v1 name → thread name. Keys and enum values only; a frame's text is never
 * rewritten by the client, and this helper is only used on fixtures.
 */
const NAME_RENAMES: Record<string, string> = {
  session_id: 'thread_id',
  session: 'thread',
  sessions: 'threads',
  saved_sessions: 'saved_threads',
  session_created: 'thread_created',
  session_resumed: 'thread_resumed',
  session_settings_updated: 'thread_settings_updated',
  session_closed: 'thread_closed',
  session_changed: 'thread_changed',
  stale_session: 'stale_thread',
  list_sessions: 'list_threads',
  subscribe_sessions: 'subscribe_threads',
  list_saved_sessions: 'list_saved_threads',
  create_session: 'create_thread',
  attach_session: 'attach_thread',
  detach_session: 'detach_thread',
  resume_session: 'resume_thread',
  set_session_settings: 'set_thread_settings',
  // Golden file names are not protocol values; these two are shapes whose type
  // is named differently from the file.
  attached_resync: 'attached',
  image_upload_progress: 'image_uploaded',
  request_status_received: 'request_status',
  request_status_unknown: 'request_status',
};

/** Renames protocol keys and enum values, recursively. */
export function names(value: unknown): unknown {
  if (typeof value === 'string') return NAME_RENAMES[value] ?? value;
  if (Array.isArray(value)) return value.map(names);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[NAME_RENAMES[key] ?? key] = names(entry);
    }
    return out;
  }
  return value;
}

/**
 * Drops keys whose value is null, recursively. The host omits absent optional
 * fields; this client writes `null` for an absent optional value, which the
 * schema tolerates, so the comparison ignores the difference.
 */
export function onlyNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(onlyNulls);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === null) continue;
      out[key] = onlyNulls(entry);
    }
    return out;
  }
  return value;
}
