/**
 * Types of the RustCode remote protocol v1.
 *
 * Source of truth: `docs/remote-protocol/README.md` and the JSON Schemas under
 * `docs/remote-protocol/v1/` in the RustCode repository. The Rust types in
 * `rustcode/engine/src/remote/protocol.rs` generate those schemas.
 *
 * The model here is written in the protocol's **thread** names: this client
 * always asks for them with `wire_names: "thread"` in its handshake, and the
 * gateway then speaks them for the rest of the connection. A frame may still
 * arrive in the old v1 **session** names (a gateway that ignored the request),
 * so every decoder accepts both spellings and produces these types. See
 * `wire.ts`.
 *
 * Compatibility rules (README, "Compatibility"): unknown fields are ignored,
 * and an unknown `type`, `kind`, `code`, `reason` or other enum value decodes
 * into an explicit unknown case instead of failing the frame. An unknown event
 * of an attached thread still advances its `sequence`; an unknown error code is
 * still an error.
 *
 * Numbers on the wire are `uint64`; JavaScript numbers are used here, which is
 * exact below 2^53 — far above any sequence, epoch or byte count a client sees.
 */

/** The only protocol version this client speaks. */
export const PROTOCOL_VERSION = 1;

/** What a client sends to ask for thread names on the wire. */
export const WIRE_NAMES_THREAD = 'thread';

export type RequestId = string;
export type ThreadId = string;
/** Sequence of an attached thread's event stream. */
export type Sequence = number;
/** A thread's registration epoch; a re-shared thread gets a new one. */
export type RegistrationEpoch = number;

/** Explicit "this client does not know the value" case for every enum. */
export type Unknown = 'unknown';

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

/** Text that may have been cut to fit a frame; the rest is `get_content`. */
export interface BoundedText {
  text: string;
  truncated: boolean;
  offset: number;
  totalBytes: number;
  contentId?: string;
}

export interface Attention {
  approval: boolean;
  question: boolean;
}

/** `activity` of a shared thread. */
export type ThreadActivity =
  | 'idle'
  | 'running'
  | 'awaiting_approval'
  | 'awaiting_question'
  | Unknown;

/** How responsive the terminal that owns a shared thread is. */
export type OwnerHealth = 'live' | 'unresponsive' | Unknown;

/**
 * Why a thread was started from another (`_meta.rustcode.parent`): the agent
 * it delegated to, a fork of it, or a side chat beside it. `side_chat` is the
 * wire's own spelling; a value a later release writes is `unknown`.
 */
export type ThreadRelationship = 'delegate' | 'fork' | 'side_chat' | Unknown;

/**
 * The thread a thread was started from, as the host recorded it. Only a
 * `delegate` is folded under its parent by the list: a fork and a side chat are
 * the user's own threads, and keep a row of their own.
 */
export interface ThreadParent {
  /** The parent's thread id. */
  threadId: ThreadId;
  relationship: ThreadRelationship;
}

/** One row of the shared thread list. */
export interface SidebarFolder {
  key: string;
  label: string;
  order: number;
  position: number;
}

export interface ThreadInfo {
  sidebarFolder?: SidebarFolder;
  threadId: ThreadId;
  registrationEpoch: RegistrationEpoch;
  title: string;
  workspace?: string;
  model: string;
  /**
   * The harness that runs the thread (`claude-code`, `codex`, …). Version 1
   * does not carry it, so it is absent from today's hosts and a client shows
   * it only when a newer gateway sends it.
   */
  harness?: string;
  activity: ThreadActivity;
  attention: Attention;
  health: OwnerHealth;
  /** Counted across the full host transcript; absent when unanswerable. */
  turnCount?: number;
  /** RFC 3339 timestamp of the newest transcript message. */
  lastActiveAt?: string;
  /**
   * The thread this one was started from. Absent for a top-level thread, and
   * from a host that predates the field.
   */
  parent?: ThreadParent;
}

/** What a client may retry, and how long a rejection should be respected. */
export type ReceiptState = 'applied' | 'rejected' | 'received' | 'unknown';

/** How a host accepted a prompt. */
export type PromptDisposition = 'started' | 'queued' | 'steered' | Unknown;

export type ApprovalChoice = 'approve' | 'deny';

/** Which snapshot the client held when it reconnected. */
export interface ResumeCursor {
  gatewayId: string;
  instanceId?: string;
  lastSequence: Sequence;
  snapshotId?: string;
}

/** Why a requested replay was not offered; the client starts from the snapshot. */
export type ResyncReason =
  | 'gateway_restarted'
  | 'lagged'
  | 'sequence_gap'
  | 'history_changed'
  | Unknown;

/** Why an attached thread's subscription ended. */
export type ThreadCloseReason =
  | 'sharing_disabled'
  | 'owner_exited'
  | 'device_revoked'
  | 'thread_changed'
  | Unknown;

// ---------------------------------------------------------------------------
// Strings, errors, pending interactions
// ---------------------------------------------------------------------------

/** Error codes of the v1 contract. Any other string is still an error. */
export type KnownErrorCode =
  | 'incompatible_version'
  | 'invalid_request'
  | 'frame_too_large'
  | 'unsupported_operation'
  | 'not_found'
  | 'stale_thread'
  | 'rate_limited'
  | 'owner_unavailable'
  | 'request_conflict'
  | 'receipt_capacity'
  | 'open_elsewhere'
  | 'internal'
  | 'busy'
  | 'not_running'
  | 'invalid_answer'
  | 'stale_cursor'
  | 'stale_turn'
  | 'stale_question'
  | 'stale_approval'
  | 'unauthorized';

/**
 * An error code. `KnownErrorCode` for autocomplete; a newer host may send one
 * this client does not know, and it is still an error with a `message`.
 */
export type RemoteErrorCode = KnownErrorCode | (string & {});

/** The `error` result of a response, and the code carried by a bare error. */
export interface RemoteError {
  code: RemoteErrorCode;
  message: string;
  supportedVersions?: number[];
}

export interface PendingPrompt {
  kind: 'steer' | 'queue' | Unknown;
  text: BoundedText;
}

export interface QuestionOption {
  label: string;
  description?: string;
}

export interface Question {
  questionId: string;
  header: string;
  text: string;
  options: QuestionOption[];
  multiple: boolean;
  position: number;
  chainLength: number;
}

export interface ApprovalAction {
  toolName: string;
  summary: string;
  risk: string;
  details: BoundedText;
}

export interface ApprovalBatch {
  batchId: string;
  actions: ApprovalAction[];
}

/** What the user picked for a question. */
export type QuestionAnswer =
  | { type: 'selected'; options: string[] }
  | { type: 'custom'; text: string };

// ---------------------------------------------------------------------------
// Transcript, tools, turns
// ---------------------------------------------------------------------------

export type MessageRole = 'user' | 'assistant' | 'tool' | 'system' | Unknown;

export interface MessageTool {
  callId?: string;
  name: string;
  detail?: string;
  success: boolean;
  pending: boolean;
}

export type ToolState = 'preparing' | 'running' | 'succeeded' | 'failed' | Unknown;

export interface Tool {
  id: string;
  name: string;
  detail?: string;
  state: ToolState;
}

export type TurnOutcome = 'completed' | 'cancelled' | 'failed';

export interface TurnTiming {
  turnId: string;
  startedAt?: string;
  endedAt?: string;
  elapsedWorkMs?: number;
  outcome?: TurnOutcome | Unknown;
}

export interface TranscriptMessage {
  messageId: string;
  role: MessageRole;
  content: BoundedText;
  timestamp?: string;
  responseTimeMs?: number;
  thoughtTimeMs?: number;
  thoughtTokens?: number;
  thoughtTokensEstimated?: boolean;
  completedAt?: string;
  tool?: MessageTool;
  turn?: TurnTiming;
}

/** The turn that is running right now. */
export interface Turn {
  turnId: string;
  liveResponse: BoundedText;
  tools: Tool[];
  canSteer: boolean;
  timing?: TurnTiming;
  thoughtTimeMs?: number;
  thoughtTokens?: number;
  thoughtTokensEstimated?: boolean;
}

export type SubagentStatus =
  | 'queued'
  | 'running'
  | 'interrupted'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | Unknown;

export interface Subagent {
  id: number;
  name: string;
  task: BoundedText;
  model?: string;
  status: SubagentStatus;
  activeTurn: boolean;
  depth: number;
  parentId?: number;
  messageCount: number;
}

export interface BackgroundTask {
  id: string;
  command: string;
  elapsedMs: number;
}

/** How many items of a list the snapshot left out. */
export interface Omitted {
  tools: number;
  subagents: number;
  pendingPrompts: number;
  backgroundTasks: number;
}

// ---------------------------------------------------------------------------
// Snapshots and thread-level results
// ---------------------------------------------------------------------------

export interface ModelOption {
  /** Configured profile ID, never a URL or a credential. */
  id: string;
  model: string;
  reasoningEfforts: string[];
}

export interface ThreadSettings {
  models: ModelOption[];
  selectedModel: string;
  reasoningEffort: string;
  canChange: boolean;
}

export interface CommandInfo {
  name: string;
  description: string;
  action: string;
  insertion: string;
}

/** The authoritative state of one attached thread. */
export interface ThreadSnapshot {
  snapshotId?: string;
  sequence: Sequence;
  generation: number;
  thread: ThreadInfo;
  turn?: Turn;
  lastTurn?: TurnTiming;
  transcript: TranscriptMessage[];
  historyRevision: string;
  historyCursor?: string;
  pendingApproval?: ApprovalBatch;
  pendingQuestion?: Question;
  pendingPrompts: PendingPrompt[];
  subagents: Subagent[];
  backgroundTasks: BackgroundTask[];
  omitted: Omitted;
  settings?: ThreadSettings;
  commands?: CommandInfo[];
  capabilities: string[];
}

/** One older page of the transcript, newest page first. */
export interface HistoryPage {
  historyRevision: string;
  messages: TranscriptMessage[];
  nextCursor?: string;
}

/** One chunk of content that another frame cut short. */
export interface ContentChunk {
  contentId: string;
  offset: number;
  text: string;
  totalBytes: number;
  nextOffset?: number;
}

export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent?: string;
  directories: DirectoryEntry[];
  truncated: boolean;
}

export type ChangedFileStatus =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted'
  | Unknown;

export interface ChangedFile {
  path: string;
  oldPath?: string;
  status: ChangedFileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  diff?: string;
  diffTruncated: boolean;
}

/** The attached thread's uncommitted changes (`get_changes`). */
export interface ThreadChanges {
  capturedAt: string;
  workspace: string;
  available: boolean;
  reason?: string;
  head?: string;
  branch?: string;
  files: ChangedFile[];
  omittedFiles: number;
}

export type SavedThreadState = 'saved' | 'shared' | 'open' | Unknown;
export type SavedThreadHolder = 'app' | 'terminal' | 'remote' | Unknown;

export interface SavedThread {
  sidebarFolder?: SidebarFolder;
  threadId: ThreadId;
  title: string;
  workspace?: string;
  updatedAt?: string;
  messageCount: number;
  state: SavedThreadState;
  openIn?: SavedThreadHolder;
}

// ---------------------------------------------------------------------------
// Host-wide features: usage, defaults, pin and settle
// ---------------------------------------------------------------------------

/**
 * Tokens and the cost a harness reported, over one window and one group
 * (`get_usage`). A value no turn reported is absent, never a made-up zero:
 * `cost_usd` is only ever the USD a harness reported.
 */
export interface UsageTotals {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  turns: number;
}

/** One day of `get_usage`; a day without a turn is absent from the list. */
export interface UsageDay {
  /** `YYYY-MM-DD` in UTC. */
  day: string;
  usage: UsageTotals;
}

/** One harness of `get_usage`, largest token total first. */
export interface UsageHarness {
  harness: string;
  usage: UsageTotals;
}

/** One harness and model pair of `get_usage`, largest token total first. */
export interface UsageModel {
  harness: string;
  /** Empty when the harness did not report a model. */
  model: string;
  usage: UsageTotals;
}

/**
 * The host's default harness, model and effort: the whole allowlist a paired
 * device may read and write. Every other setting stays on the Mac.
 */
export interface HostSettings {
  harness?: string;
  model?: string;
  effort?: string;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

export interface ImageUploadResult {
  type: 'image_uploaded';
  attachmentId: string;
  nextOffset: number;
  totalBytes: number;
  complete: boolean;
  promptReference?: string;
}

export interface ThreadsResult {
  type: 'threads';
  gatewayId: string;
  instanceId?: string;
  subscribed: boolean;
  threads: ThreadInfo[];
  capabilities: string[];
}

export interface AttachedResult {
  type: 'attached';
  gatewayId: string;
  instanceId?: string;
  /** Present when the cursor could not be replayed: start from the snapshot. */
  resync?: ResyncReason;
  snapshot: ThreadSnapshot;
}

export interface ResumedResult {
  type: 'resumed';
  gatewayId: string;
  instanceId?: string;
  /** The replay starts at this sequence. */
  nextSequence: Sequence;
}

export interface DetachedResult {
  type: 'detached';
}

export interface HistoryResult extends HistoryPage {
  type: 'history';
}

export interface ContentResult extends ContentChunk {
  type: 'content';
}

export interface PromptAcceptedResult {
  type: 'prompt_accepted';
  disposition: PromptDisposition;
}

export interface TurnCancelledResult {
  type: 'turn_cancelled';
  turnId: string;
}

export interface QuestionAnsweredResult {
  type: 'question_answered';
  questionId: string;
}

export interface QuestionCancelledResult {
  type: 'question_cancelled';
  questionId: string;
}

export interface ApprovalResolvedResult {
  type: 'approval_resolved';
  batchId: string;
  choice: ApprovalChoice;
}

export interface CommandExecutedResult {
  type: 'command_executed';
  command: string;
  title: string;
  output: string;
}

export interface ThreadSettingsUpdatedResult {
  type: 'thread_settings_updated';
  settings: ThreadSettings;
}

export interface DirectoriesResult extends DirectoryListing {
  type: 'directories';
}

export interface ThreadCreatedResult {
  type: 'thread_created';
  thread: ThreadInfo;
}

export interface ThreadResumedResult {
  type: 'thread_resumed';
  thread: ThreadInfo;
}

export interface ChangesResult extends ThreadChanges {
  type: 'changes';
}

export interface SavedThreadsResult {
  type: 'saved_threads';
  threads: SavedThread[];
  nextCursor?: string;
}

/** The answer to `get_usage`: the last 30 days, inclusive of today. */
export interface UsageResult {
  type: 'usage';
  /** First day included, `YYYY-MM-DD` in UTC. */
  since: string;
  /** Last day included, `YYYY-MM-DD` in UTC. */
  until: string;
  /** Every turn in the window, ungrouped. */
  totals: UsageTotals;
  /** Newest day first; days without a turn are absent. */
  byDay: UsageDay[];
  /** Largest token total first. */
  byHarness: UsageHarness[];
  /** Largest token total first. */
  byModel: UsageModel[];
}

/** The answer to `get_settings` and `set_settings`. */
export interface SettingsResult extends HostSettings {
  type: 'settings';
}

/** `pin_thread` and `unpin_thread`. */
export interface ThreadPinnedResult {
  type: 'thread_pinned';
  threadId: ThreadId;
  pinned: boolean;
}

/** `settle_thread` and `unsettle_thread`; settling stores `done`. */
export interface ThreadSettledResult {
  type: 'thread_settled';
  threadId: ThreadId;
  settled: boolean;
}

export interface ShareRequestSentResult {
  type: 'share_request_sent';
  pendingId: string;
}

export interface ShareAcceptedResult {
  type: 'share_accepted';
  thread: ThreadInfo;
}

export interface ShareDeniedResult {
  type: 'share_denied';
  reason: string;
}

export interface RequestStatusResult {
  type: 'request_status';
  targetRequestId: RequestId;
  receipt: ReceiptState;
  result?: RemoteResult;
}

export interface ErrorResult extends RemoteError {
  type: 'error';
}

/** A result type or enum value this client does not know. */
export interface UnknownResult {
  type: 'unknown';
  rawType: string;
}

export type RemoteResult =
  | ImageUploadResult
  | ThreadsResult
  | AttachedResult
  | ResumedResult
  | DetachedResult
  | HistoryResult
  | ContentResult
  | PromptAcceptedResult
  | TurnCancelledResult
  | QuestionAnsweredResult
  | QuestionCancelledResult
  | ApprovalResolvedResult
  | CommandExecutedResult
  | ThreadSettingsUpdatedResult
  | DirectoriesResult
  | ThreadCreatedResult
  | ThreadResumedResult
  | ChangesResult
  | SavedThreadsResult
  | UsageResult
  | SettingsResult
  | ThreadPinnedResult
  | ThreadSettledResult
  | ShareRequestSentResult
  | ShareAcceptedResult
  | ShareDeniedResult
  | RequestStatusResult
  | ErrorResult
  | UnknownResult;

/** The answer to one request; `receipt` only on mutations. */
export interface RemoteResponse {
  requestId: RequestId;
  receipt?: ReceiptState;
  result: RemoteResult;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export interface TurnStartedEvent {
  type: 'turn_started';
  turnId?: string;
  prompt: BoundedText;
  timing?: TurnTiming;
}

export interface TextDeltaEvent {
  type: 'text_delta';
  text: string;
  timing?: TurnTiming;
  thoughtTimeMs?: number;
  thoughtTokens?: number;
  thoughtTokensEstimated?: boolean;
}

export interface ToolStartedEvent {
  type: 'tool_started';
  tool: Tool;
}

export interface ToolFinishedEvent {
  type: 'tool_finished';
  id: string;
  success: boolean;
  pending: boolean;
  content: BoundedText;
}

export interface SubagentUpdatedEvent {
  type: 'subagent_updated';
  subagent: Subagent;
}

export interface ApprovalRequestedEvent {
  type: 'approval_requested';
  approval: ApprovalBatch;
}

export interface ApprovalResolvedEvent {
  type: 'approval_resolved';
  batchId: string;
}

export interface QuestionRequestedEvent {
  type: 'question_requested';
  question: Question;
}

export interface QuestionResolvedEvent {
  type: 'question_resolved';
  questionId: string;
}

export interface TurnFinishedEvent {
  type: 'turn_finished';
  turnId?: string;
  timing?: TurnTiming;
}

export interface TurnCancelledEvent {
  type: 'turn_cancelled';
  turnId?: string;
  timing?: TurnTiming;
}

export interface SnapshotEvent {
  type: 'snapshot';
  snapshot: ThreadSnapshot;
}

export interface ResyncRequiredEvent {
  type: 'resync_required';
  reason: ResyncReason;
}

export interface ThreadClosedEvent {
  type: 'thread_closed';
  reason: ThreadCloseReason;
}

/** An event type this client does not know; it still advances `sequence`. */
export interface UnknownEvent {
  type: 'unknown';
  rawType: string;
}

export type RemoteEvent =
  | TurnStartedEvent
  | TextDeltaEvent
  | ToolStartedEvent
  | ToolFinishedEvent
  | SubagentUpdatedEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent
  | QuestionRequestedEvent
  | QuestionResolvedEvent
  | TurnFinishedEvent
  | TurnCancelledEvent
  | SnapshotEvent
  | ResyncRequiredEvent
  | ThreadClosedEvent
  | UnknownEvent;

/** A sequenced event of the attached thread. */
export interface EventFrame {
  kind: 'event';
  threadId: ThreadId;
  registrationEpoch: RegistrationEpoch;
  sequence: Sequence;
  generation: number;
  event: RemoteEvent;
}

/** The live thread list, pushed after `subscribe_threads` whenever it changes. */
export interface ThreadsFrame {
  kind: 'threads';
  gatewayId: string;
  instanceId?: string;
  threads: ThreadInfo[];
}

/**
 * The bare `error` frame: connection-level, sent once before the gateway
 * closes the connection. It is never the answer to a request.
 */
export interface ConnectionErrorFrame {
  kind: 'connection_error';
  error: RemoteError;
}

export interface UnknownFrame {
  kind: 'unknown';
  rawKind?: string;
}

/** Anything the host sends after the handshake. */
export type RemoteFrame =
  | { kind: 'response'; response: RemoteResponse }
  | EventFrame
  | ThreadsFrame
  | ConnectionErrorFrame
  | UnknownFrame;

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

export type PairingMethod = 'credential' | 'code';

export interface PairRequest {
  type: 'pair';
  protocolVersion: number;
  method: PairingMethod;
  /** The pairing credential from the QR code, or the short manual code. */
  secret: string;
  deviceName: string;
  /** Generated once per install; pairing again replaces that install's device. */
  installId?: string;
  wireNames?: string;
  /**
   * This install's Ed25519 public key (`device-key.ts`). A gateway that lists
   * `key_auth` stores it and answers `key_registered`, and hands out no
   * token; an older one ignores it.
   */
  publicKey?: string;
}

/**
 * Signs in with a stored token, or, once the gateway took this device's key,
 * with a signature of the socket's `described` challenge and no token.
 */
export interface AuthenticateRequest {
  type: 'authenticate';
  protocolVersion: number;
  deviceId: string;
  token?: string;
  /** With a token: registers this key for a device paired before keys. */
  publicKey?: string;
  /** Instead of a token: valid only after `describe` on the same socket. */
  signature?: string;
  wireNames?: string;
}

/** Asks who the gateway is; a `key_auth` gateway answers with a challenge. */
export interface DescribeRequest {
  type: 'describe';
  protocolVersion: number;
}

export type HandshakeRequest = PairRequest | AuthenticateRequest | DescribeRequest;

export interface PairedResult {
  type: 'paired';
  gatewayId: string;
  instanceId: string;
  deviceId: string;
  deviceName: string;
  /**
   * Shown exactly once; the host keeps only its digest. Empty when the host
   * took this device's key instead (`keyRegistered`).
   */
  token: string;
  hostName?: string;
  expiresAt?: string;
  wireNames?: string;
  /** The host's current addresses, best first. Absent from an older Mac. */
  routes?: HostRoute[];
  /** The host stored the `public_key` sent: sign in with it from now on. */
  keyRegistered?: boolean;
}

export interface AuthenticatedResult {
  type: 'authenticated';
  gatewayId: string;
  instanceId: string;
  deviceId: string;
  deviceName: string;
  hostName?: string;
  expiresAt?: string;
  wireNames?: string;
  /** The host's current addresses, best first. Absent from an older Mac. */
  routes?: HostRoute[];
  /** The host stored the `public_key` sent: its token is refused from now on. */
  keyRegistered?: boolean;
}

/** The answer to `describe`: who the gateway is, and nothing secret. */
export interface DescribedResult {
  type: 'described';
  gatewayId: string;
  instanceId?: string;
  hostName?: string;
  capabilities: string[];
  /** 32 random bytes for this socket, to sign in `authenticate`. */
  challenge?: string;
}

/** Handshake-stage `error` codes; any other string is still an error. */
export type HandshakeErrorCode =
  | 'invalid_frame'
  | 'frame_too_large'
  | 'unsupported_version'
  | 'handshake_timeout'
  | 'pairing_failed'
  | 'rate_limited'
  | 'unauthorized'
  | 'busy'
  | 'internal'
  | 'revoked'
  | 'slow_consumer'
  | 'idle_timeout'
  | 'shutting_down'
  | 'not_implemented'
  | 'key_required'
  | (string & {});

export interface HandshakeError {
  type: 'error';
  code: HandshakeErrorCode;
  message: string;
  retryAfterSecs?: number;
}

export interface UnknownHandshake {
  type: 'unknown';
  rawType: string;
}

export type HandshakeResponse =
  | PairedResult
  | AuthenticatedResult
  | DescribedResult
  | HandshakeError
  | UnknownHandshake;

/** How a phone reaches a host over one route. */
export type HostRouteKind = 'lan' | 'vpn' | 'hostname' | 'public' | 'relay' | Unknown;

/** One address a host answers on, as its handshake reports it. */
export interface HostRoute {
  /** `host:port` to dial; `rustcode-relay://host:port` for a `relay` route. */
  address: string;
  kind: HostRouteKind;
}

/** What the pairing QR code encodes, as one line of JSON. */
export interface QrPayload {
  protocolVersion: number;
  /** `host:port` to dial. */
  address: string;
  gatewayId: string;
  credential: string;
  hostName?: string;
  /**
   * More `host:port` addresses the same gateway listens on (LAN, then mesh,
   * then IPv6), for a phone that cannot reach `address`. Absent from a Mac
   * that predates the field.
   */
  alternates?: string[];
  /**
   * The gateway's static X25519 public key, unpadded base64url of 32 bytes:
   * connections to it are sealed end to end. Absent from a Mac that predates
   * sealed connections, and dropped here when it is not a 32-byte key.
   */
  sealedKey?: string;
  /**
   * A relay the host is registered with, `rustcode-relay://host:port`, for a
   * phone that shares no network with it. Absent from most QR codes.
   */
  relay?: string;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * The operations this client sends. The contract has more (sharing, saved
 * threads, images); they are decoded but not sent yet. `get_changes` is sent
 * only to a host that lists the `session_changes` capability, and each
 * host-wide feature only to a host that lists its own flag.
 */
export type RemoteOperation =
  | { type: 'list_threads' }
  | { type: 'subscribe_threads' }
  | { type: 'attach_thread'; resume?: ResumeCursor }
  | { type: 'detach_thread' }
  | { type: 'get_history'; cursor?: string; limit: number }
  | { type: 'get_content'; contentId: string; offset: number; maxBytes: number }
  | { type: 'get_changes' }
  | { type: 'get_usage' }
  | { type: 'get_settings' }
  | { type: 'set_settings'; settings: HostSettings }
  | { type: 'pin_thread'; threadId: ThreadId }
  | { type: 'unpin_thread'; threadId: ThreadId }
  | { type: 'settle_thread'; threadId: ThreadId }
  | { type: 'unsettle_thread'; threadId: ThreadId }
  | { type: 'list_saved_threads'; cursor?: string; limit?: number; query?: string }
  | { type: 'resume_thread' }
  | { type: 'submit_prompt'; prompt: string }
  | { type: 'steer'; prompt: string }
  | { type: 'queue'; prompt: string }
  | { type: 'cancel_turn'; turnId: string }
  | { type: 'cancel_question'; questionId: string }
  | { type: 'answer_question'; questionId: string; answer: QuestionAnswer }
  | { type: 'resolve_approval'; batchId: string; choice: ApprovalChoice }
  | { type: 'get_request_status'; targetRequestId: RequestId }
  | { type: 'list_directories'; path?: string }
  | {
      type: 'create_thread';
      path?: string;
      /** Sent only to a host that lists the `thread_create_options` capability. */
      harness?: string;
      /** Sent only with `harness`, under the same capability. */
      model?: string;
    };

/** A request frame before serialization. */
export interface OutgoingRequest {
  requestId: RequestId;
  /** Required by every operation that targets one thread. */
  threadId?: ThreadId;
  registrationEpoch?: RegistrationEpoch;
  operation: RemoteOperation;
}

/** Operations that change host state and therefore carry a receipt. */
export const MUTATING_OPERATIONS = [
  'submit_prompt',
  'steer',
  'queue',
  'cancel_turn',
  'cancel_question',
  'answer_question',
  'resolve_approval',
  'set_settings',
  'pin_thread',
  'unpin_thread',
  'settle_thread',
  'unsettle_thread',
] as const;

export type MutatingOperation = (typeof MUTATING_OPERATIONS)[number];

export function isMutatingOperation(operation: RemoteOperation): operation is RemoteOperation & {
  type: MutatingOperation;
} {
  return (MUTATING_OPERATIONS as readonly string[]).includes(operation.type);
}
