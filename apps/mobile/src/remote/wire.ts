/**
 * Encoders and decoders for the remote protocol v1.
 *
 * Encoding: a frame goes out in the names the *connection* negotiated. The app
 * asks for **thread** names (`thread_id`, `subscribe_threads`, …) in its
 * handshake, and only the gateway's answer decides whether it gets them: one
 * that echoes `wire_names: "thread"` speaks thread names back, an older one
 * leaves it out and the connection keeps the v1 **session** names. So the
 * encoders take that mode (`WireNameMode`), which the client passes from
 * `RemoteClient.usesThreadNames`.
 *
 * Decoding: every reader below accepts both the thread names and the old v1
 * **session** names, so a gateway that ignored `wire_names` still works, and
 * the golden frames under `docs/remote-protocol/v1/golden/` (which stay in v1
 * names) decode as well. Only keys and enum values are translated; text inside
 * a frame is never rewritten.
 *
 * Decoding never fails on something it does not know: an unknown event or
 * result type becomes `unknown`, an unknown enum value becomes `'unknown'`, and
 * unknown fields are ignored. It throws `ProtocolError` only when a frame is
 * not a JSON object or a required identity field of a known shape is missing,
 * which the client treats as a broken connection (it reconnects and
 * resynchronises from a snapshot).
 */
import { parseSealedKey } from './noise';
import { normaliseRelayAddress } from './relay-address';
import {
  type ApprovalBatch,
  type ApprovalChoice,
  type ApprovalAction,
  type Attention,
  type BackgroundTask,
  type BoundedText,
  type ChangedFile,
  type CommandInfo,
  type ContentChunk,
  type DirectoryListing,
  type EventFrame,
  type HandshakeRequest,
  type HandshakeResponse,
  type HistoryPage,
  type MessageRole,
  type ModelOption,
  type Omitted,
  type OutgoingRequest,
  PROTOCOL_VERSION,
  type PendingPrompt,
  type QrPayload,
  type Question,
  type QuestionOption,
  type RemoteEvent,
  type RemoteFrame,
  type RemoteOperation,
  type RemoteResponse,
  type RemoteResult,
  type ReceiptState,
  type SavedThread,
  type HostRoute,
  type Subagent,
  type ThreadChanges,
  type ThreadInfo,
  type ThreadParent,
  type ThreadSnapshot,
  type ThreadsFrame,
  type Tool,
  type TranscriptMessage,
  type Turn,
  type TurnTiming,
  type UsageTotals,
  WIRE_NAMES_THREAD,
} from './protocol';

/** A frame that cannot be decoded at all. The client drops the connection. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

type Json = unknown;
type JsonObject = Record<string, Json>;

// ---------------------------------------------------------------------------
// Wire names
// ---------------------------------------------------------------------------

/**
 * v1 session names → thread names. Only enum values travel through here; keys
 * are read with both spellings by `pick`.
 */
const VALUE_TRANSLATIONS: Record<string, string> = {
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
};

function threadValue(value: Json): string | undefined {
  if (typeof value !== 'string') return undefined;
  return VALUE_TRANSLATIONS[value] ?? value;
}

/** Thread name → v1 session name: the inverse of `VALUE_TRANSLATIONS`. */
const V1_VALUE_NAMES: Record<string, string> = Object.fromEntries(
  Object.entries(VALUE_TRANSLATIONS).map(([v1, thread]) => [thread, v1]),
);

/** Which names a connection speaks. The gateway's handshake answer decides. */
export interface WireNameMode {
  /** Emit thread names; `false` emits the v1 session names. Defaults to true. */
  threadNames?: boolean;
}

/** The name one operation `type` goes out under on this connection. */
function outgoingName(value: Json, threadNames: boolean): Json {
  if (threadNames || typeof value !== 'string') return value;
  return V1_VALUE_NAMES[value] ?? value;
}

// ---------------------------------------------------------------------------
// Reading helpers
// ---------------------------------------------------------------------------

function object(value: Json): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

/** The first of `keys` that the object has, so both wire spellings are read. */
function pick(source: JsonObject, ...keys: string[]): Json {
  for (const key of keys) {
    const value = source[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function string(source: JsonObject, ...keys: string[]): string | undefined {
  const value = pick(source, ...keys);
  return typeof value === 'string' ? value : undefined;
}

function number(source: JsonObject, ...keys: string[]): number | undefined {
  const value = pick(source, ...keys);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function boolean(source: JsonObject, ...keys: string[]): boolean | undefined {
  const value = pick(source, ...keys);
  return typeof value === 'boolean' ? value : undefined;
}

function array(source: JsonObject, ...keys: string[]): Json[] {
  const value = pick(source, ...keys);
  return Array.isArray(value) ? value : [];
}

function requiredString(source: JsonObject, what: string, ...keys: string[]): string {
  const value = string(source, ...keys);
  if (value === undefined) {
    throw new ProtocolError(`frame is missing ${what}`);
  }
  return value;
}

function requiredNumber(source: JsonObject, what: string, ...keys: string[]): number {
  const value = number(source, ...keys);
  if (value === undefined) {
    throw new ProtocolError(`frame is missing ${what}`);
  }
  return value;
}

function list<T>(source: JsonObject, decode: (value: Json) => T | undefined, ...keys: string[]): T[] {
  const out: T[] = [];
  for (const value of array(source, ...keys)) {
    const decoded = decode(value);
    if (decoded !== undefined) out.push(decoded);
  }
  return out;
}

/** Decodes a known string value, or `'unknown'` for one this version predates. */
function enumValue<T extends string>(value: Json, known: readonly T[]): T | 'unknown' {
  return typeof value === 'string' && (known as readonly string[]).includes(value)
    ? (value as T)
    : 'unknown';
}

function stringsOf(source: JsonObject, ...keys: string[]): string[] {
  return array(source, ...keys).filter((value): value is string => typeof value === 'string');
}

function threadIdOf(source: JsonObject): string {
  return requiredString(source, 'thread_id', 'thread_id', 'session_id');
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export function decodeBoundedText(value: Json): BoundedText | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    text: string(source, 'text') ?? '',
    truncated: boolean(source, 'truncated') ?? false,
    offset: number(source, 'offset') ?? 0,
    totalBytes: number(source, 'total_bytes', 'totalBytes') ?? 0,
    contentId: string(source, 'content_id', 'contentId'),
  };
}

function decodeAttention(value: Json): Attention {
  const source = object(value) ?? {};
  return {
    approval: boolean(source, 'approval') ?? false,
    question: boolean(source, 'question') ?? false,
  };
}

const THREAD_ACTIVITIES = [
  'idle',
  'running',
  'awaiting_approval',
  'awaiting_question',
] as const;
const OWNER_HEALTHS = ['live', 'unresponsive'] as const;
const THREAD_RELATIONSHIPS = ['delegate', 'fork', 'side_chat'] as const;

/**
 * The thread a thread was started from. A field a host does not send decodes
 * as nothing (the thread is top-level), a parent with no id is no parent at
 * all, and a relationship this client does not know decodes as `unknown`,
 * which keeps the thread a row of its own: only `delegate` folds.
 */
function decodeThreadParent(value: Json): ThreadParent | undefined {
  const source = object(value);
  if (!source) return undefined;
  // In thread names the host says `thread_id`; a gateway that ignored the
  // request, and the golden frames, say `session_id`.
  const threadId = string(source, 'thread_id', 'session_id');
  if (threadId === undefined || threadId === '') return undefined;
  return {
    threadId,
    relationship: enumValue(pick(source, 'relationship'), THREAD_RELATIONSHIPS),
  };
}

export function decodeThreadInfo(value: Json): ThreadInfo | undefined {
  const source = object(value);
  if (!source) return undefined;
  const parent = decodeThreadParent(pick(source, 'parent'));
  return {
    threadId: threadIdOf(source),
    registrationEpoch: number(source, 'registration_epoch', 'registrationEpoch') ?? 0,
    title: string(source, 'title') ?? '',
    workspace: string(source, 'workspace'),
    model: string(source, 'model') ?? '',
    harness: string(source, 'harness'),
    activity: enumValue(pick(source, 'activity'), THREAD_ACTIVITIES),
    attention: decodeAttention(pick(source, 'attention')),
    health: enumValue(pick(source, 'health'), OWNER_HEALTHS),
    turnCount: number(source, 'turn_count', 'turnCount'),
    lastActiveAt: string(source, 'last_active_at', 'lastActiveAt'),
    ...(parent === undefined ? {} : { parent }),
  };
}

function decodeModelOption(value: Json): ModelOption | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    id: string(source, 'id') ?? '',
    model: string(source, 'model') ?? '',
    reasoningEfforts: stringsOf(source, 'reasoning_efforts', 'reasoningEfforts'),
  };
}

function decodeThreadSettings(value: Json): ThreadSnapshot['settings'] {
  const source = object(value);
  if (!source) return undefined;
  return {
    models: list(source, decodeModelOption, 'models'),
    selectedModel: string(source, 'selected_model', 'selectedModel') ?? '',
    reasoningEffort: string(source, 'reasoning_effort', 'reasoningEffort') ?? '',
    canChange: boolean(source, 'can_change', 'canChange') ?? false,
  };
}

function decodeCommandInfo(value: Json): CommandInfo | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    name: string(source, 'name') ?? '',
    description: string(source, 'description') ?? '',
    action: string(source, 'action') ?? '',
    insertion: string(source, 'insertion') ?? '',
  };
}

function decodeQuestionOption(value: Json): QuestionOption | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    label: string(source, 'label') ?? '',
    description: string(source, 'description'),
  };
}

export function decodeQuestion(value: Json): Question | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    questionId: string(source, 'question_id', 'questionId') ?? '',
    header: string(source, 'header') ?? '',
    text: string(source, 'text') ?? '',
    options: list(source, decodeQuestionOption, 'options'),
    multiple: boolean(source, 'multiple') ?? false,
    position: number(source, 'position') ?? 0,
    chainLength: number(source, 'chain_length', 'chainLength') ?? 0,
  };
}

function decodeApprovalAction(value: Json): ApprovalAction | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    toolName: string(source, 'tool_name', 'toolName') ?? '',
    summary: string(source, 'summary') ?? '',
    risk: string(source, 'risk') ?? '',
    details: decodeBoundedText(pick(source, 'details')) ?? {
      text: '',
      truncated: false,
      offset: 0,
      totalBytes: 0,
    },
  };
}

export function decodeApprovalBatch(value: Json): ApprovalBatch | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    batchId: string(source, 'batch_id', 'batchId') ?? '',
    actions: list(source, decodeApprovalAction, 'actions'),
  };
}

const TOOL_STATES = ['preparing', 'running', 'succeeded', 'failed'] as const;

function decodeTool(value: Json): Tool | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    id: string(source, 'id') ?? '',
    name: string(source, 'name') ?? '',
    detail: string(source, 'detail'),
    state: enumValue(pick(source, 'state'), TOOL_STATES),
  };
}

const TURN_OUTCOMES = ['completed', 'cancelled', 'failed'] as const;

export function decodeTurnTiming(value: Json): TurnTiming | undefined {
  const source = object(value);
  if (!source) return undefined;
  const outcome = threadValue(pick(source, 'outcome'));
  return {
    turnId: string(source, 'turn_id', 'turnId') ?? '',
    startedAt: string(source, 'started_at', 'startedAt'),
    endedAt: string(source, 'ended_at', 'endedAt'),
    elapsedWorkMs: number(source, 'elapsed_work_ms', 'elapsedWorkMs'),
    outcome: outcome === undefined ? undefined : enumValue(outcome, TURN_OUTCOMES),
  };
}

const MESSAGE_ROLES = ['user', 'assistant', 'tool', 'system'] as const;

function decodeMessageTool(value: Json) {
  const source = object(value);
  if (!source) return undefined;
  return {
    callId: string(source, 'call_id', 'callId'),
    name: string(source, 'name') ?? '',
    detail: string(source, 'detail'),
    success: boolean(source, 'success') ?? false,
    pending: boolean(source, 'pending') ?? false,
  };
}

export function decodeTranscriptMessage(value: Json): TranscriptMessage | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    messageId: string(source, 'message_id', 'messageId') ?? '',
    role: enumValue(pick(source, 'role'), MESSAGE_ROLES) as MessageRole,
    content: decodeBoundedText(pick(source, 'content')) ?? {
      text: '',
      truncated: false,
      offset: 0,
      totalBytes: 0,
    },
    timestamp: string(source, 'timestamp'),
    responseTimeMs: number(source, 'response_time_ms', 'responseTimeMs'),
    thoughtTimeMs: number(source, 'thought_time_ms', 'thoughtTimeMs'),
    thoughtTokens: number(source, 'thought_tokens', 'thoughtTokens'),
    thoughtTokensEstimated: boolean(
      source,
      'thought_tokens_estimated',
      'thoughtTokensEstimated',
    ),
    completedAt: string(source, 'completed_at', 'completedAt'),
    tool: decodeMessageTool(pick(source, 'tool')),
    turn: decodeTurnTiming(pick(source, 'turn')),
  };
}

function decodeTurn(value: Json): Turn | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    turnId: string(source, 'turn_id', 'turnId') ?? '',
    liveResponse: decodeBoundedText(pick(source, 'live_response', 'liveResponse')) ?? {
      text: '',
      truncated: false,
      offset: 0,
      totalBytes: 0,
    },
    tools: list(source, decodeTool, 'tools'),
    canSteer: boolean(source, 'can_steer', 'canSteer') ?? false,
    timing: decodeTurnTiming(pick(source, 'timing')),
    thoughtTimeMs: number(source, 'thought_time_ms', 'thoughtTimeMs'),
    thoughtTokens: number(source, 'thought_tokens', 'thoughtTokens'),
    thoughtTokensEstimated: boolean(
      source,
      'thought_tokens_estimated',
      'thoughtTokensEstimated',
    ),
  };
}

const SUBAGENT_STATUSES = [
  'queued',
  'running',
  'interrupted',
  'completed',
  'failed',
  'cancelled',
] as const;

function decodeSubagent(value: Json): Subagent | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    id: number(source, 'id') ?? 0,
    name: string(source, 'name') ?? '',
    task: decodeBoundedText(pick(source, 'task')) ?? {
      text: '',
      truncated: false,
      offset: 0,
      totalBytes: 0,
    },
    model: string(source, 'model'),
    status: enumValue(pick(source, 'status'), SUBAGENT_STATUSES),
    activeTurn: boolean(source, 'active_turn', 'activeTurn') ?? false,
    depth: number(source, 'depth') ?? 0,
    parentId: number(source, 'parent_id', 'parentId'),
    messageCount: number(source, 'message_count', 'messageCount') ?? 0,
  };
}

function decodeBackgroundTask(value: Json): BackgroundTask | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    id: string(source, 'id') ?? '',
    command: string(source, 'command') ?? '',
    elapsedMs: number(source, 'elapsed_ms', 'elapsedMs') ?? 0,
  };
}

const PENDING_PROMPT_KINDS = ['steer', 'queue'] as const;

function decodePendingPrompt(value: Json): PendingPrompt | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    kind: enumValue(pick(source, 'kind'), PENDING_PROMPT_KINDS),
    text: decodeBoundedText(pick(source, 'text')) ?? {
      text: '',
      truncated: false,
      offset: 0,
      totalBytes: 0,
    },
  };
}

function decodeOmitted(value: Json): Omitted {
  const source = object(value) ?? {};
  return {
    tools: number(source, 'tools') ?? 0,
    subagents: number(source, 'subagents') ?? 0,
    pendingPrompts: number(source, 'pending_prompts', 'pendingPrompts') ?? 0,
    backgroundTasks: number(source, 'background_tasks', 'backgroundTasks') ?? 0,
  };
}

export function decodeSnapshot(value: Json): ThreadSnapshot | undefined {
  const source = object(value);
  if (!source) return undefined;
  const thread = decodeThreadInfo(pick(source, 'thread', 'session', 'session_info'));
  if (!thread) throw new ProtocolError('snapshot is missing its thread');
  return {
    snapshotId: string(source, 'snapshot_id', 'snapshotId'),
    sequence: requiredNumber(source, 'snapshot sequence', 'sequence'),
    generation: number(source, 'generation') ?? 0,
    thread,
    turn: decodeTurn(pick(source, 'turn')),
    lastTurn: decodeTurnTiming(pick(source, 'last_turn', 'lastTurn')),
    transcript: list(source, decodeTranscriptMessage, 'transcript'),
    historyRevision: string(source, 'history_revision', 'historyRevision') ?? '',
    historyCursor: string(source, 'history_cursor', 'historyCursor'),
    pendingApproval: decodeApprovalBatch(pick(source, 'pending_approval', 'pendingApproval')),
    pendingQuestion: decodeQuestion(pick(source, 'pending_question', 'pendingQuestion')),
    pendingPrompts: list(source, decodePendingPrompt, 'pending_prompts', 'pendingPrompts'),
    subagents: list(source, decodeSubagent, 'subagents'),
    backgroundTasks: list(source, decodeBackgroundTask, 'background_tasks', 'backgroundTasks'),
    omitted: decodeOmitted(pick(source, 'omitted')),
    settings: decodeThreadSettings(pick(source, 'settings')),
    commands: list(source, decodeCommandInfo, 'commands'),
    capabilities: stringsOf(source, 'capabilities'),
  };
}

function decodeHistoryPage(source: JsonObject): HistoryPage {
  return {
    historyRevision: string(source, 'history_revision', 'historyRevision') ?? '',
    messages: list(source, decodeTranscriptMessage, 'messages'),
    nextCursor: string(source, 'next_cursor', 'nextCursor'),
  };
}

function decodeContentChunk(source: JsonObject): ContentChunk {
  return {
    contentId: string(source, 'content_id', 'contentId') ?? '',
    offset: number(source, 'offset') ?? 0,
    text: string(source, 'text') ?? '',
    totalBytes: number(source, 'total_bytes', 'totalBytes') ?? 0,
    nextOffset: number(source, 'next_offset', 'nextOffset'),
  };
}

export function decodeDirectoryListing(source: JsonObject): DirectoryListing {
  return {
    path: string(source, 'path') ?? '',
    parent: string(source, 'parent'),
    directories: list(
      source,
      (value) => {
        const entry = object(value);
        if (!entry) return undefined;
        return { name: string(entry, 'name') ?? '', path: string(entry, 'path') ?? '' };
      },
      'directories',
    ),
    truncated: boolean(source, 'truncated') ?? false,
  };
}

const CHANGE_STATUSES = [
  'modified',
  'added',
  'deleted',
  'renamed',
  'untracked',
  'conflicted',
] as const;

function decodeChangedFile(value: Json): ChangedFile | undefined {
  const source = object(value);
  if (!source) return undefined;
  return {
    path: string(source, 'path') ?? '',
    oldPath: string(source, 'old_path', 'oldPath'),
    status: enumValue(pick(source, 'status'), CHANGE_STATUSES),
    additions: number(source, 'additions') ?? 0,
    deletions: number(source, 'deletions') ?? 0,
    binary: boolean(source, 'binary') ?? false,
    diff: string(source, 'diff'),
    diffTruncated: boolean(source, 'diff_truncated', 'diffTruncated') ?? false,
  };
}

function decodeThreadChanges(source: JsonObject): ThreadChanges {
  return {
    capturedAt: string(source, 'captured_at', 'capturedAt') ?? '',
    workspace: string(source, 'workspace') ?? '',
    available: boolean(source, 'available') ?? false,
    reason: string(source, 'reason'),
    head: string(source, 'head'),
    branch: string(source, 'branch'),
    files: list(source, decodeChangedFile, 'files'),
    omittedFiles: number(source, 'omitted_files', 'omittedFiles') ?? 0,
  };
}

const SAVED_THREAD_STATES = ['saved', 'shared', 'open'] as const;
const SAVED_THREAD_HOLDERS = ['app', 'terminal', 'remote'] as const;

function decodeSavedThread(value: Json): SavedThread | undefined {
  const source = object(value);
  if (!source) return undefined;
  const key = string(source, 'sidebar_key');
  const label = string(source, 'sidebar_folder');
  const order = number(source, 'sidebar_order');
  const position = number(source, 'sidebar_position');
  return {
    ...(key && label && order !== undefined && position !== undefined
      ? { sidebarFolder: { key, label, order, position } }
      : {}),
    threadId: threadIdOf(source),
    title: string(source, 'title') ?? '',
    workspace: string(source, 'workspace'),
    updatedAt: string(source, 'updated_at', 'updatedAt'),
    messageCount: number(source, 'message_count', 'messageCount') ?? 0,
    state: enumValue(pick(source, 'state'), SAVED_THREAD_STATES),
    openIn: (() => {
      const holder = pick(source, 'open_in', 'openIn');
      return holder === undefined ? undefined : enumValue(holder, SAVED_THREAD_HOLDERS);
    })(),
  };
}

// ---------------------------------------------------------------------------
// Usage and host settings
// ---------------------------------------------------------------------------

/**
 * One usage group's counts. A field the host did not report (or reported as
 * `null`) stays absent rather than becoming a zero: `cost_usd` is only ever
 * the USD a harness reported.
 */
export function decodeUsageTotals(value: Json): UsageTotals {
  const source = object(value) ?? {};
  const totals: UsageTotals = { turns: number(source, 'turns') ?? 0 };
  const fields = [
    ['inputTokens', 'input_tokens', 'inputTokens'],
    ['outputTokens', 'output_tokens', 'outputTokens'],
    ['cachedTokens', 'cached_tokens', 'cachedTokens'],
    ['cacheWriteTokens', 'cache_write_tokens', 'cacheWriteTokens'],
    ['costUsd', 'cost_usd', 'costUsd'],
  ] as const;
  for (const [field, ...keys] of fields) {
    const reported = number(source, ...keys);
    if (reported !== undefined) totals[field] = reported;
  }
  return totals;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const RECEIPT_STATES = ['applied', 'rejected', 'received', 'unknown'] as const;
const PROMPT_DISPOSITIONS = ['started', 'queued', 'steered'] as const;
const RESYNC_REASONS = [
  'gateway_restarted',
  'lagged',
  'sequence_gap',
  'history_changed',
] as const;

function decodeResyncReason(value: Json) {
  return enumValue(value, RESYNC_REASONS);
}

function decodeReceipt(value: Json): RemoteResponse['receipt'] {
  if (value === undefined) return undefined;
  // `unknown` is a receipt state of its own: the host cannot say what happened.
  if (value === 'unknown') return 'unknown';
  return enumValue(value, RECEIPT_STATES) === 'unknown' ? undefined : (value as ReceiptState);
}

/**
 * One result object. `type` is translated through the thread names, and an
 * unknown type (or one of an unknown event) becomes `{ type: 'unknown' }`.
 */
export function decodeResult(value: Json): RemoteResult {
  const source = object(value);
  const rawType = source ? threadValue(pick(source, 'type')) : undefined;
  if (!source || rawType === undefined) {
    return { type: 'unknown', rawType: typeof rawType === 'string' ? rawType : '' };
  }
  switch (rawType) {
    case 'threads':
      return {
        type: 'threads',
        gatewayId: string(source, 'gateway_id', 'gatewayId') ?? '',
        instanceId: string(source, 'instance_id', 'instanceId'),
        subscribed: boolean(source, 'subscribed') ?? false,
        threads: list(source, decodeThreadInfo, 'threads', 'sessions'),
        capabilities: stringsOf(source, 'capabilities'),
      };
    case 'attached': {
      const snapshot = decodeSnapshot(pick(source, 'snapshot'));
      if (!snapshot) throw new ProtocolError('attached result is missing its snapshot');
      const resync = pick(source, 'resync');
      return {
        type: 'attached',
        gatewayId: string(source, 'gateway_id', 'gatewayId') ?? '',
        instanceId: string(source, 'instance_id', 'instanceId'),
        resync: resync === undefined ? undefined : decodeResyncReason(resync),
        snapshot,
      };
    }
    case 'resumed':
      return {
        type: 'resumed',
        gatewayId: string(source, 'gateway_id', 'gatewayId') ?? '',
        instanceId: string(source, 'instance_id', 'instanceId'),
        nextSequence: number(source, 'next_sequence', 'nextSequence') ?? 0,
      };
    case 'detached':
      return { type: 'detached' };
    case 'history':
      return { type: 'history', ...decodeHistoryPage(source) };
    case 'content':
      return { type: 'content', ...decodeContentChunk(source) };
    case 'prompt_accepted':
      return {
        type: 'prompt_accepted',
        disposition: enumValue(pick(source, 'disposition'), PROMPT_DISPOSITIONS),
      };
    case 'turn_cancelled':
      return { type: 'turn_cancelled', turnId: string(source, 'turn_id', 'turnId') ?? '' };
    case 'question_answered':
      return {
        type: 'question_answered',
        questionId: string(source, 'question_id', 'questionId') ?? '',
      };
    case 'question_cancelled':
      return {
        type: 'question_cancelled',
        questionId: string(source, 'question_id', 'questionId') ?? '',
      };
    case 'approval_resolved':
      return {
        type: 'approval_resolved',
        batchId: string(source, 'batch_id', 'batchId') ?? '',
        choice: enumValue(pick(source, 'choice'), ['approve', 'deny'] as const) as ApprovalChoice,
      };
    case 'command_executed':
      return {
        type: 'command_executed',
        command: string(source, 'command') ?? '',
        title: string(source, 'title') ?? '',
        output: string(source, 'output') ?? '',
      };
    case 'thread_settings_updated': {
      const settings = decodeThreadSettings(pick(source, 'settings'));
      if (!settings) throw new ProtocolError('settings result is missing its settings');
      return { type: 'thread_settings_updated', settings };
    }
    case 'directories':
      return { type: 'directories', ...decodeDirectoryListing(source) };
    case 'thread_created': {
      const thread = decodeThreadInfo(pick(source, 'thread', 'session'));
      if (!thread) throw new ProtocolError('thread_created is missing its thread');
      return { type: 'thread_created', thread };
    }
    case 'thread_resumed': {
      const thread = decodeThreadInfo(pick(source, 'thread', 'session'));
      if (!thread) throw new ProtocolError('thread_resumed is missing its thread');
      return { type: 'thread_resumed', thread };
    }
    case 'changes':
      return { type: 'changes', ...decodeThreadChanges(source) };
    case 'usage':
      return {
        type: 'usage',
        since: string(source, 'since') ?? '',
        until: string(source, 'until') ?? '',
        totals: decodeUsageTotals(pick(source, 'totals')),
        byDay: list(
          source,
          (value) => {
            const entry = object(value);
            if (!entry) return undefined;
            return {
              day: string(entry, 'day') ?? '',
              usage: decodeUsageTotals(pick(entry, 'usage')),
            };
          },
          'by_day',
          'byDay',
        ),
        byHarness: list(
          source,
          (value) => {
            const entry = object(value);
            if (!entry) return undefined;
            return {
              harness: string(entry, 'harness') ?? '',
              usage: decodeUsageTotals(pick(entry, 'usage')),
            };
          },
          'by_harness',
          'byHarness',
        ),
        byModel: list(
          source,
          (value) => {
            const entry = object(value);
            if (!entry) return undefined;
            return {
              harness: string(entry, 'harness') ?? '',
              model: string(entry, 'model') ?? '',
              usage: decodeUsageTotals(pick(entry, 'usage')),
            };
          },
          'by_model',
          'byModel',
        ),
      };
    case 'settings':
      return {
        type: 'settings',
        harness: string(source, 'harness'),
        model: string(source, 'model'),
        effort: string(source, 'effort'),
      };
    case 'thread_pinned':
      return {
        type: 'thread_pinned',
        threadId: threadIdOf(source),
        pinned: boolean(source, 'pinned') ?? false,
      };
    case 'thread_settled':
      return {
        type: 'thread_settled',
        threadId: threadIdOf(source),
        settled: boolean(source, 'settled') ?? false,
      };
    case 'saved_threads':
      return {
        type: 'saved_threads',
        threads: list(source, decodeSavedThread, 'threads', 'sessions'),
        nextCursor: string(source, 'next_cursor', 'nextCursor'),
      };
    case 'share_request_sent':
      return {
        type: 'share_request_sent',
        pendingId: string(source, 'pending_id', 'pendingId') ?? '',
      };
    case 'share_accepted': {
      const thread = decodeThreadInfo(pick(source, 'thread', 'session'));
      if (!thread) throw new ProtocolError('share_accepted is missing its thread');
      return { type: 'share_accepted', thread };
    }
    case 'share_denied':
      return { type: 'share_denied', reason: string(source, 'reason') ?? '' };
    case 'request_status':
      return {
        type: 'request_status',
        targetRequestId:
          string(source, 'target_request_id', 'targetRequestId') ?? '',
        receipt: (enumValue(pick(source, 'receipt'), [
          'applied',
          'rejected',
          'received',
        ] as const) as RemoteResponse['receipt']) ?? 'unknown',
        result: (() => {
          const inner = pick(source, 'result');
          return inner === undefined ? undefined : decodeResult(inner);
        })(),
      };
    case 'image_uploaded':
      return {
        type: 'image_uploaded',
        attachmentId: string(source, 'attachment_id', 'attachmentId') ?? '',
        nextOffset: number(source, 'next_offset', 'nextOffset') ?? 0,
        totalBytes: number(source, 'total_bytes', 'totalBytes') ?? 0,
        complete: boolean(source, 'complete') ?? false,
        promptReference: string(source, 'prompt_reference', 'promptReference'),
      };
    case 'error':
      return {
        type: 'error',
        code: threadValue(pick(source, 'code')) ?? 'unknown',
        message: string(source, 'message') ?? '',
        supportedVersions: array(source, 'supported_versions', 'supportedVersions').filter(
          (version): version is number => typeof version === 'number',
        ),
      };
    default:
      return { type: 'unknown', rawType };
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

const CLOSE_REASONS = [
  'sharing_disabled',
  'owner_exited',
  'device_revoked',
  'thread_changed',
] as const;

/** One event object. An unknown type still yields `{ type: 'unknown' }`. */
export function decodeEvent(value: Json): RemoteEvent {
  const source = object(value);
  const rawType = source ? threadValue(pick(source, 'type')) : undefined;
  if (!source || rawType === undefined) {
    return { type: 'unknown', rawType: typeof rawType === 'string' ? rawType : '' };
  }
  switch (rawType) {
    case 'turn_started':
      return {
        type: 'turn_started',
        turnId: string(source, 'turn_id', 'turnId'),
        prompt: decodeBoundedText(pick(source, 'prompt')) ?? {
          text: '',
          truncated: false,
          offset: 0,
          totalBytes: 0,
        },
        timing: decodeTurnTiming(pick(source, 'timing')),
      };
    case 'text_delta':
      return {
        type: 'text_delta',
        text: string(source, 'text') ?? '',
        timing: decodeTurnTiming(pick(source, 'timing')),
        thoughtTimeMs: number(source, 'thought_time_ms', 'thoughtTimeMs'),
        thoughtTokens: number(source, 'thought_tokens', 'thoughtTokens'),
        thoughtTokensEstimated: boolean(
          source,
          'thought_tokens_estimated',
          'thoughtTokensEstimated',
        ),
      };
    case 'tool_started': {
      const tool = decodeTool(pick(source, 'tool'));
      if (!tool) throw new ProtocolError('tool_started is missing its tool');
      return { type: 'tool_started', tool };
    }
    case 'tool_finished':
      return {
        type: 'tool_finished',
        id: string(source, 'id') ?? '',
        success: boolean(source, 'success') ?? false,
        pending: boolean(source, 'pending') ?? false,
        content: decodeBoundedText(pick(source, 'content')) ?? {
          text: '',
          truncated: false,
          offset: 0,
          totalBytes: 0,
        },
      };
    case 'subagent_updated': {
      const subagent = decodeSubagent(pick(source, 'subagent'));
      if (!subagent) throw new ProtocolError('subagent_updated is missing its subagent');
      return { type: 'subagent_updated', subagent };
    }
    case 'approval_requested': {
      const approval = decodeApprovalBatch(pick(source, 'approval'));
      if (!approval) throw new ProtocolError('approval_requested is missing its batch');
      return { type: 'approval_requested', approval };
    }
    case 'approval_resolved':
      return { type: 'approval_resolved', batchId: string(source, 'batch_id', 'batchId') ?? '' };
    case 'question_requested': {
      const question = decodeQuestion(pick(source, 'question'));
      if (!question) throw new ProtocolError('question_requested is missing its question');
      return { type: 'question_requested', question };
    }
    case 'question_resolved':
      return {
        type: 'question_resolved',
        questionId: string(source, 'question_id', 'questionId') ?? '',
      };
    case 'turn_finished':
      return {
        type: 'turn_finished',
        turnId: string(source, 'turn_id', 'turnId'),
        timing: decodeTurnTiming(pick(source, 'timing')),
      };
    case 'turn_cancelled':
      return {
        type: 'turn_cancelled',
        turnId: string(source, 'turn_id', 'turnId'),
        timing: decodeTurnTiming(pick(source, 'timing')),
      };
    case 'snapshot': {
      const snapshot = decodeSnapshot(pick(source, 'snapshot'));
      if (!snapshot) throw new ProtocolError('snapshot event is missing its snapshot');
      return { type: 'snapshot', snapshot };
    }
    case 'resync_required':
      return { type: 'resync_required', reason: decodeResyncReason(pick(source, 'reason')) };
    case 'thread_closed':
      return { type: 'thread_closed', reason: enumValue(pick(source, 'reason'), CLOSE_REASONS) };
    default:
      return { type: 'unknown', rawType };
  }
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/** Decodes one host → client frame after the handshake. */
export function decodeFrame(raw: string | Json): RemoteFrame {
  let value: Json = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ProtocolError('frame is not JSON');
    }
  }
  const source = object(value);
  if (!source) throw new ProtocolError('frame is not a JSON object');

  // The list push frame's `kind` is `sessions` in v1 names.
  const kind = threadValue(pick(source, 'kind'));
  switch (kind) {
    case 'response': {
      const requestId = string(source, 'request_id', 'requestId') ?? '';
      const receipt = decodeReceipt(pick(source, 'receipt'));
      const result = decodeResult(pick(source, 'result'));
      const response: RemoteResponse = { requestId, result };
      if (receipt !== undefined) response.receipt = receipt;
      return { kind: 'response', response };
    }
    case 'event':
      return decodeEventFrame(source);
    case 'threads':
      return decodeThreadsFrame(source);
    case undefined:
      // The only frame without a `kind` is the bare connection-level error.
      if (threadValue(pick(source, 'type')) === 'error') {
        return {
          kind: 'connection_error',
          error: {
            code: threadValue(pick(source, 'code')) ?? 'unknown',
            message: string(source, 'message') ?? '',
          },
        };
      }
      return { kind: 'unknown' };
    default:
      return { kind: 'unknown', rawKind: typeof kind === 'string' ? kind : undefined };
  }
}

function decodeThreadsFrame(source: JsonObject): ThreadsFrame {
  return {
    kind: 'threads',
    gatewayId: string(source, 'gateway_id', 'gatewayId') ?? '',
    instanceId: string(source, 'instance_id', 'instanceId'),
    threads: list(source, decodeThreadInfo, 'threads', 'sessions'),
  };
}

function decodeEventFrame(source: JsonObject): EventFrame {
  return {
    kind: 'event',
    threadId: threadIdOf(source),
    registrationEpoch: number(source, 'registration_epoch', 'registrationEpoch') ?? 0,
    sequence: requiredNumber(source, 'sequence', 'sequence'),
    generation: number(source, 'generation') ?? 0,
    event: decodeEvent(pick(source, 'event')),
  };
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

/**
 * The first frame this client sends: `authenticate`, or `pair` before that;
 * `describe` first when the device will sign its `authenticate`.
 */
export function encodeHandshake(request: HandshakeRequest): string {
  if (request.type === 'describe') {
    return JSON.stringify({ type: 'describe', protocol_version: request.protocolVersion });
  }
  const base = { protocol_version: request.protocolVersion, wire_names: WIRE_NAMES_THREAD };
  if (request.type === 'pair') {
    const payload: Record<string, Json> = {
      type: 'pair',
      ...base,
      method: request.method,
      secret: request.secret,
      device_name: request.deviceName,
    };
    if (request.installId !== undefined) payload.install_id = request.installId;
    if (request.publicKey !== undefined) payload.public_key = request.publicKey;
    return JSON.stringify(payload);
  }
  const payload: Record<string, Json> = {
    type: 'authenticate',
    ...base,
    device_id: request.deviceId,
  };
  // A signature replaces the token; the two are never sent together.
  if (request.signature !== undefined) {
    payload.signature = request.signature;
  } else {
    payload.token = request.token ?? '';
    if (request.publicKey !== undefined) payload.public_key = request.publicKey;
  }
  return JSON.stringify(payload);
}

const ROUTE_KINDS = ['lan', 'vpn', 'hostname', 'public', 'relay'] as const;

/** The host's routes, keeping only entries with an address. */
function decodeRoutes(value: Json): HostRoute[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const routes = value.flatMap((entry): HostRoute[] => {
    const source = object(entry);
    const address = source ? string(source, 'address') : undefined;
    if (!address) return [];
    const received = source ? pick(source, 'kind') : undefined;
    const kind = ROUTE_KINDS.find((known) => known === received) ?? 'unknown';
    return [{ address, kind }];
  });
  return routes.length > 0 ? routes : undefined;
}

/** Decodes the answer to a handshake frame. */
export function decodeHandshakeResponse(raw: string | Json): HandshakeResponse {
  let value: Json = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ProtocolError('handshake answer is not JSON');
    }
  }
  const source = object(value);
  if (!source) throw new ProtocolError('handshake answer is not a JSON object');
  const type = pick(source, 'type');
  switch (type) {
    case 'paired':
      return {
        type: 'paired',
        gatewayId: string(source, 'gateway_id', 'gatewayId') ?? '',
        instanceId: string(source, 'instance_id', 'instanceId') ?? '',
        deviceId: string(source, 'device_id', 'deviceId') ?? '',
        deviceName: string(source, 'device_name', 'deviceName') ?? '',
        token: string(source, 'token') ?? '',
        hostName: string(source, 'host_name', 'hostName'),
        expiresAt: string(source, 'expires_at', 'expiresAt'),
        wireNames: string(source, 'wire_names', 'wireNames'),
        routes: decodeRoutes(pick(source, 'routes')),
        keyRegistered: pick(source, 'key_registered', 'keyRegistered') === true || undefined,
      };
    case 'authenticated':
      return {
        type: 'authenticated',
        gatewayId: string(source, 'gateway_id', 'gatewayId') ?? '',
        instanceId: string(source, 'instance_id', 'instanceId') ?? '',
        deviceId: string(source, 'device_id', 'deviceId') ?? '',
        deviceName: string(source, 'device_name', 'deviceName') ?? '',
        hostName: string(source, 'host_name', 'hostName'),
        expiresAt: string(source, 'expires_at', 'expiresAt'),
        wireNames: string(source, 'wire_names', 'wireNames'),
        routes: decodeRoutes(pick(source, 'routes')),
        keyRegistered: pick(source, 'key_registered', 'keyRegistered') === true || undefined,
      };
    case 'described':
      return {
        type: 'described',
        gatewayId: string(source, 'gateway_id', 'gatewayId') ?? '',
        instanceId: string(source, 'instance_id', 'instanceId'),
        hostName: string(source, 'host_name', 'hostName'),
        capabilities: stringList(pick(source, 'capabilities')) ?? [],
        challenge: string(source, 'challenge'),
      };
    case 'error':
      return {
        type: 'error',
        code: threadValue(pick(source, 'code')) ?? 'unknown',
        message: string(source, 'message') ?? '',
        retryAfterSecs: number(source, 'retry_after_secs', 'retryAfterSecs'),
      };
    default:
      return { type: 'unknown', rawType: typeof type === 'string' ? type : '' };
  }
}

/** Decodes what a pairing QR code encodes. */
export function decodeQrPayload(raw: string): QrPayload {
  let value: Json;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ProtocolError('QR payload is not JSON');
  }
  const source = object(value);
  if (!source) throw new ProtocolError('QR payload is not a JSON object');
  return {
    protocolVersion: requiredNumber(source, 'protocol_version', 'protocol_version'),
    address: requiredString(source, 'address', 'address'),
    gatewayId: requiredString(source, 'gateway_id', 'gateway_id'),
    credential: requiredString(source, 'credential', 'credential'),
    hostName: string(source, 'host_name', 'hostName'),
    alternates: stringList(source.alternates),
    sealedKey: parseSealedKey(source.sealed_key) ? (source.sealed_key as string) : undefined,
    relay:
      typeof source.relay === 'string' && normaliseRelayAddress(source.relay)
        ? normaliseRelayAddress(source.relay)
        : undefined,
  };
}

/** The strings of an optional array; anything else in it is ignored. */
function stringList(value: Json): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((entry): entry is string => typeof entry === 'string');
  return strings.length > 0 ? strings : undefined;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * One operation, in thread names. `encodeOperation` renames its `type` when the
 * connection speaks v1 names; nothing else in an operation names a thread.
 */
function encodeOperationNamed(operation: RemoteOperation): JsonObject {
  switch (operation.type) {
    case 'attach_thread':
      return operation.resume
        ? {
            type: 'attach_thread',
            resume: {
              gateway_id: operation.resume.gatewayId,
              instance_id: operation.resume.instanceId ?? null,
              last_sequence: operation.resume.lastSequence,
              snapshot_id: operation.resume.snapshotId ?? null,
            },
          }
        : { type: 'attach_thread' };
    case 'get_history':
      return {
        type: 'get_history',
        cursor: operation.cursor ?? null,
        limit: operation.limit,
      };
    case 'get_content':
      return {
        type: 'get_content',
        content_id: operation.contentId,
        offset: operation.offset,
        max_bytes: operation.maxBytes,
      };
    case 'get_changes':
      return { type: 'get_changes' };
    case 'get_usage':
      return { type: 'get_usage' };
    case 'get_settings':
      return { type: 'get_settings' };
    case 'set_settings': {
      const settings: JsonObject = {};
      // A field that is absent keeps its current value on the host.
      if (operation.settings.harness !== undefined) settings.harness = operation.settings.harness;
      if (operation.settings.model !== undefined) settings.model = operation.settings.model;
      if (operation.settings.effort !== undefined) settings.effort = operation.settings.effort;
      return { type: 'set_settings', settings };
    }
    case 'pin_thread':
    case 'unpin_thread':
    case 'settle_thread':
    case 'unsettle_thread':
      // The thread is named in the operation itself: these are host-wide, so
      // the envelope needs no session or registration epoch. The key is
      // `thread_id` in thread names and `session_id` in the v1 names, which
      // `encodeOperation` writes for the connection's mode.
      return { type: operation.type, thread_id: operation.threadId };
    case 'list_saved_threads': {
      const payload: JsonObject = { type: 'list_saved_threads' };
      if (operation.cursor !== undefined) payload.cursor = operation.cursor;
      if (operation.limit !== undefined) payload.limit = operation.limit;
      if (operation.query !== undefined) payload.query = operation.query;
      return payload;
    }
    case 'resume_thread':
      return { type: 'resume_thread' };
    case 'submit_prompt':
    case 'steer':
    case 'queue':
      return { type: operation.type, prompt: operation.prompt };
    case 'cancel_turn':
      return { type: 'cancel_turn', turn_id: operation.turnId };
    case 'cancel_question':
      return { type: 'cancel_question', question_id: operation.questionId };
    case 'answer_question':
      return {
        type: 'answer_question',
        question_id: operation.questionId,
        answer: operation.answer,
      };
    case 'resolve_approval':
      return {
        type: 'resolve_approval',
        batch_id: operation.batchId,
        choice: operation.choice,
      };
    case 'get_request_status':
      return { type: 'get_request_status', target_request_id: operation.targetRequestId };
    case 'list_directories':
      return { type: 'list_directories', path: operation.path ?? null };
    case 'create_thread': {
      const payload: JsonObject = { type: 'create_thread', path: operation.path ?? null };
      // Only a host that advertised `thread_create_options` ever receives these.
      if (operation.harness !== undefined) payload.harness = operation.harness;
      if (operation.model !== undefined) payload.model = operation.model;
      return payload;
    }
    default:
      return { type: operation.type };
  }
}

/** One operation, in the names of the connection's mode. */
function encodeOperation(operation: RemoteOperation, threadNames: boolean): JsonObject {
  const payload = encodeOperationNamed(operation);
  if (threadNames) return payload;
  // The tagging key keeps its place, so the frame stays the shape the host
  // expects and only the name changes. A thread named inside the operation
  // (`pin_thread`) moves to the v1 spelling with the envelope's.
  const v1: JsonObject = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'type') {
      v1.type = outgoingName(value, false);
      continue;
    }
    v1[key === 'thread_id' ? 'session_id' : key] = value;
  }
  return v1;
}

/** Serialises one request frame in the names the connection negotiated. */
export function encodeRequest(request: OutgoingRequest, mode: WireNameMode = {}): string {
  const threadNames = mode.threadNames ?? true;
  const payload: JsonObject = {
    protocol_version: PROTOCOL_VERSION,
    request_id: request.requestId,
    operation: encodeOperation(request.operation, threadNames),
  };
  if (request.threadId !== undefined) {
    payload[threadNames ? 'thread_id' : 'session_id'] = request.threadId;
  }
  if (request.registrationEpoch !== undefined) {
    payload.registration_epoch = request.registrationEpoch;
  }
  return JSON.stringify(payload);
}
