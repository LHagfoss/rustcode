//! Wire types for remote protocol v1.
//!
//! One JSON object per frame. A client sends [`RemoteRequest`]; it receives
//! [`RemoteFrame`], which is a correlated response, a sequenced session event
//! or a session-list update. Every enum is a flat map tagged by `type`
//! (`kind` for the frame itself) so a `Codable` client decodes one shape.
//! Optional fields are omitted when absent, never sent as `null`.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::controller::ApprovalChoice;

pub const REMOTE_PROTOCOL_VERSION: u32 = 1;

/// Host-wide optional operations a gateway implements, advertised in the
/// `sessions` result. A client offers a feature only when its flag is listed;
/// an older gateway lists none and answers the operations with
/// `unsupported_operation`.
pub mod host_capability {
    /// `list_saved_sessions` and `resume_session`.
    pub const SAVED_SESSIONS: &str = "saved_sessions";
    /// `get_changes`: a session's uncommitted changes, read-only.
    pub const SESSION_CHANGES: &str = "session_changes";
    /// `create_session` takes `harness` and `model`: the thread starts in the
    /// desktop app on the harness the device names. Advertised while a share
    /// that advertises [`session_capability::HOST_THREADS`] is live.
    pub const THREAD_CREATE_OPTIONS: &str = "thread_create_options";
    /// The gateway takes a `connect_request` handshake: a device asks, the
    /// host's owner accepts and reads it a code. Also in the Bonjour record
    /// as `caps=connect_requests`, so a device knows before it pairs.
    pub const CONNECT_REQUESTS: &str = "connect_requests";
    /// A desktop app or command line on another machine may pair as a
    /// device: `connect_request` and `pair` take `device_kind`, `platform`
    /// and `host_id`, and the host lists the device by kind. Also in the
    /// Bonjour record as `caps=connect_requests,desktops`.
    pub const DESKTOPS: &str = "desktops";
    /// A pairing may ask for `token_rotation` in `pair` and `authenticate`: it
    /// then gets a rotating refresh token and a short-lived access token, and
    /// no expiry. A gateway without it keeps the static token and its 30 days.
    pub const TOKEN_ROTATION: &str = "token_rotation";
    /// `get_usage`: token and reported cost totals for the last 30 days.
    pub const USAGE_SUMMARY: &str = "usage_summary";
    /// `get_settings`: the host's default harness, model and effort.
    pub const SETTINGS_GET: &str = "settings_get";
    /// `set_settings`: change only the default harness, model and effort.
    pub const SETTINGS_SET: &str = "settings_set";
    /// `pin_thread`: pin a saved or shared thread.
    pub const THREAD_PIN: &str = "thread_pin";
    /// `unpin_thread`: remove a thread's pin.
    pub const THREAD_UNPIN: &str = "thread_unpin";
    /// `settle_thread`: mark a thread settled (`done`).
    pub const THREAD_SETTLE: &str = "thread_settle";
    /// `unsettle_thread`: return a settled thread to idle.
    pub const THREAD_UNSETTLE: &str = "thread_unsettle";
    /// `list_projects`: every project the host's saved threads belong to.
    pub const PROJECTS: &str = "projects";
    /// `subscribe_saved_sessions`: `saved_sessions_changed` frames whenever a
    /// saved thread or project is added, changed or removed.
    pub const SAVED_SESSION_UPDATES: &str = "saved_session_updates";
}

/// Optional operations one session owner implements, in
/// [`RemoteSnapshot::capabilities`].
pub mod session_capability {
    /// This owner starts threads a device asks for (`create_session`), on the
    /// harness and model the device names. The desktop app's shares advertise
    /// it; a terminal's and a session owner's do not.
    pub const HOST_THREADS: &str = "host_threads";
}

/// Most projects one `projects` result lists.
pub const MAX_PROJECTS: usize = 500;

/// Default and largest page of `list_saved_sessions`.
pub const SAVED_SESSIONS_DEFAULT_LIMIT: u32 = 30;
pub const SAVED_SESSIONS_MAX_LIMIT: u32 = 100;

/// Upper bound for one encoded frame in either direction. Content that does
/// not fit is truncated with metadata and fetched with `get_content`.
pub const MAX_REMOTE_FRAME_BYTES: usize = 256 * 1024;

/// Longest accepted `request_id`.
pub const MAX_REQUEST_ID_BYTES: usize = 128;

/// Client → host. Device identity is derived from authentication and never
/// travels in the frame.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteRequest {
    /// Set by the authenticated owner connector; never accepted from the wire.
    #[serde(skip)]
    #[schemars(skip)]
    pub authenticated_device_id: Option<String>,
    pub protocol_version: u32,
    /// Client-chosen, unique per device and registration epoch. Reusing it
    /// with the same payload returns the original outcome.
    pub request_id: String,
    /// Required for every operation that targets one session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The registration the client observed for `session_id`. A session that
    /// was re-shared has a new epoch and rejects the old one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registration_epoch: Option<u64>,
    pub operation: RemoteOperation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RemoteOperation {
    /// Live shared sessions on this host, once.
    ListSessions,
    ListDirectories {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
    },
    CreateSession {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        path: Option<String>,
        /// The harness to start the thread on (`claude-code`, `codex`, `pi`,
        /// …); absent is the host's default. Requires
        /// [`host_capability::THREAD_CREATE_OPTIONS`].
        #[serde(default, skip_serializing_if = "Option::is_none")]
        harness: Option<String>,
        /// The model on that harness; absent is its own choice. Requires
        /// [`host_capability::THREAD_CREATE_OPTIONS`].
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
    },
    /// As `list_sessions`, then a `sessions` frame on every change.
    SubscribeSessions,
    /// Subscribe to one session. Without `resume` (or when replay is not
    /// possible) the response carries an authoritative snapshot.
    AttachSession {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resume: Option<ResumeCursor>,
    },
    DetachSession,
    /// Older transcript, newest page first. `cursor` comes from a snapshot
    /// or a previous page; omit it to start at the transcript tail.
    GetHistory {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<String>,
        limit: u32,
    },
    /// One chunk of content that was truncated in another frame.
    GetContent {
        content_id: String,
        offset: u64,
        max_bytes: u32,
    },
    /// Upload one bounded image chunk without starting a turn.
    UploadImage {
        attachment_id: String,
        mime_type: String,
        offset: u64,
        total_bytes: u64,
        data_base64: String,
    },
    /// Start a turn. Rejected with `busy` while the session is running.
    SubmitPrompt {
        prompt: String,
    },
    /// Redirect the running turn. Rejected when it does not accept steering.
    Steer {
        prompt: String,
    },
    /// Run after the running turn. Rejected with `not_running` when idle.
    Queue {
        prompt: String,
    },
    CancelQuestion {
        question_id: String,
    },
    ExecuteCommand {
        command: String,
    },
    CancelTurn {
        turn_id: String,
    },
    AnswerQuestion {
        question_id: String,
        answer: RemoteAnswer,
    },
    ResolveApproval {
        batch_id: String,
        choice: ApprovalChoice,
    },
    /// Outcome of an earlier mutation whose response was lost. Never applies
    /// anything.
    GetRequestStatus {
        target_request_id: String,
    },
    /// Atomically select a configured profile and effort while idle.
    SetSessionSettings {
        model: String,
        reasoning_effort: String,
    },
    /// Ask the live terminal of an unshared session to share it. Answered at
    /// once with `share_request_sent`; the outcome (accepted, denied,
    /// expired) is reported by `get_request_status` on the request id.
    RequestShare {
        session_id: String,
    },
    /// Sessions saved on this host, shared or not, newest first by the time
    /// they were started. Requires the `saved_sessions` host capability.
    ListSavedSessions {
        /// `next_cursor` of the previous page; omit for the first page.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cursor: Option<String>,
        /// Page size, 1 to 100; 30 when absent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit: Option<u32>,
        /// Case-insensitive text that the title, workspace or session ID must
        /// contain.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        query: Option<String>,
    },
    /// Open a saved session that no process holds: the gateway starts a
    /// session owner on it in its recorded workspace, as `create_session`
    /// does for a new one. Answered with `session_resumed` once it is shared.
    /// Requires the `saved_sessions` host capability.
    ResumeSession {
        session_id: String,
    },
    /// The attached session's uncommitted changes in its workspace, read
    /// once: a bounded summary and per-file diff. Changes nothing, runs no
    /// Git operation that writes. Requires the `session_changes` host
    /// capability.
    GetChanges,
    /// Token and reported cost totals for the last 30 days, by day, harness
    /// and model. Read-only. Requires the `usage_summary` host capability.
    GetUsage,
    /// The host's default harness, model and effort: the three settings a
    /// device may change, and nothing else. Requires the `settings_get` host
    /// capability.
    GetSettings,
    /// Change only the host's default harness, model and effort. Any other
    /// key is refused. Requires the `settings_set` host capability.
    SetSettings {
        settings: RemoteSettings,
    },
    /// Pin a thread, shared or only saved. Requires the `thread_pin` host
    /// capability.
    PinThread {
        session_id: String,
    },
    /// Remove a thread's pin. Requires the `thread_unpin` host capability.
    UnpinThread {
        session_id: String,
    },
    /// Mark a thread settled (`done`). Requires the `thread_settle` host
    /// capability.
    SettleThread {
        session_id: String,
    },
    /// Return a settled thread to idle. Requires the `thread_unsettle` host
    /// capability.
    UnsettleThread {
        session_id: String,
    },
    /// Every project the host's saved threads belong to, most recently
    /// updated first. Read-only. Requires the `projects` host capability.
    ListProjects,
    /// Push a `saved_sessions_changed` frame whenever a saved thread or a
    /// project is added, changed or removed, until the connection ends.
    /// Answered with `saved_sessions_subscribed` once the host holds the
    /// state later frames are measured against: list after that answer.
    /// Requires the `saved_session_updates` host capability.
    SubscribeSavedSessions,
}

impl RemoteOperation {
    /// Every `type` tag this version understands.
    pub const NAMES: [&'static str; 32] = [
        "list_sessions",
        "list_directories",
        "create_session",
        "subscribe_sessions",
        "attach_session",
        "detach_session",
        "get_history",
        "get_content",
        "upload_image",
        "submit_prompt",
        "steer",
        "queue",
        "cancel_question",
        "execute_command",
        "cancel_turn",
        "answer_question",
        "resolve_approval",
        "get_request_status",
        "set_session_settings",
        "request_share",
        "list_saved_sessions",
        "resume_session",
        "get_changes",
        "get_usage",
        "get_settings",
        "set_settings",
        "pin_thread",
        "unpin_thread",
        "settle_thread",
        "unsettle_thread",
        "list_projects",
        "subscribe_saved_sessions",
    ];

    pub fn name(&self) -> &'static str {
        match self {
            Self::ListSessions => "list_sessions",
            Self::ListDirectories { .. } => "list_directories",
            Self::CreateSession { .. } => "create_session",
            Self::SubscribeSessions => "subscribe_sessions",
            Self::AttachSession { .. } => "attach_session",
            Self::DetachSession => "detach_session",
            Self::GetHistory { .. } => "get_history",
            Self::GetContent { .. } => "get_content",
            Self::UploadImage { .. } => "upload_image",
            Self::SubmitPrompt { .. } => "submit_prompt",
            Self::Steer { .. } => "steer",
            Self::Queue { .. } => "queue",
            Self::CancelQuestion { .. } => "cancel_question",
            Self::ExecuteCommand { .. } => "execute_command",
            Self::CancelTurn { .. } => "cancel_turn",
            Self::AnswerQuestion { .. } => "answer_question",
            Self::ResolveApproval { .. } => "resolve_approval",
            Self::GetRequestStatus { .. } => "get_request_status",
            Self::SetSessionSettings { .. } => "set_session_settings",
            Self::RequestShare { .. } => "request_share",
            Self::ListSavedSessions { .. } => "list_saved_sessions",
            Self::ResumeSession { .. } => "resume_session",
            Self::GetChanges => "get_changes",
            Self::GetUsage => "get_usage",
            Self::GetSettings => "get_settings",
            Self::SetSettings { .. } => "set_settings",
            Self::PinThread { .. } => "pin_thread",
            Self::UnpinThread { .. } => "unpin_thread",
            Self::SettleThread { .. } => "settle_thread",
            Self::UnsettleThread { .. } => "unsettle_thread",
            Self::ListProjects => "list_projects",
            Self::SubscribeSavedSessions => "subscribe_saved_sessions",
        }
    }

    /// Whether the operation names one session and so needs `session_id`
    /// and `registration_epoch` on its envelope.
    pub fn targets_session(&self) -> bool {
        !matches!(
            self,
            Self::ListSessions
                | Self::SubscribeSessions
                | Self::GetRequestStatus { .. }
                | Self::ListDirectories { .. }
                | Self::CreateSession { .. }
                | Self::RequestShare { .. }
                | Self::ListSavedSessions { .. }
                | Self::ResumeSession { .. }
                | Self::GetUsage
                | Self::GetSettings
                | Self::SetSettings { .. }
                | Self::PinThread { .. }
                | Self::UnpinThread { .. }
                | Self::SettleThread { .. }
                | Self::UnsettleThread { .. }
                | Self::ListProjects
                | Self::SubscribeSavedSessions
        )
    }

    /// Whether the operation changes session state. Mutations get a receipt
    /// and are applied at most once per registration epoch.
    pub fn is_mutation(&self) -> bool {
        matches!(
            self,
            Self::CreateSession { .. }
                | Self::UploadImage { .. }
                | Self::SubmitPrompt { .. }
                | Self::Steer { .. }
                | Self::Queue { .. }
                | Self::CancelQuestion { .. }
                | Self::ExecuteCommand { .. }
                | Self::CancelTurn { .. }
                | Self::AnswerQuestion { .. }
                | Self::ResolveApproval { .. }
                | Self::SetSessionSettings { .. }
                | Self::RequestShare { .. }
                | Self::ResumeSession { .. }
                | Self::SetSettings { .. }
                | Self::PinThread { .. }
                | Self::UnpinThread { .. }
                | Self::SettleThread { .. }
                | Self::UnsettleThread { .. }
        )
    }
}

/// Where a reconnecting client left off. Replay is offered only for the same
/// gateway instance and registration epoch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ResumeCursor {
    pub gateway_id: String,
    /// Identity of the last applied snapshot. Required to resume exactly at
    /// its watermark, where a newer snapshot can have the same sequence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    /// The `instance_id` the cursor was obtained under, as the handshake and
    /// the `attached`/`resumed` results report it. A cursor from another
    /// gateway instance is never replayed. When absent the gateway decides
    /// from the sequence alone, which also refuses a cursor that predates a
    /// restart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    /// Sequence of the last event the client applied.
    pub last_sequence: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RemoteAnswer {
    /// Options of the question, verbatim. Exactly one unless the question
    /// is `multiple`.
    Selected {
        options: Vec<String>,
    },
    Custom {
        text: String,
    },
}

/// Host → client.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum RemoteFrame {
    Response(RemoteResponse),
    Event(RemoteEventFrame),
    Sessions(RemoteSessionsFrame),
    /// Pushed after `subscribe_saved_sessions` when saved threads or
    /// projects change.
    SavedSessionsChanged(RemoteSavedSessionsChanged),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteResponse {
    pub protocol_version: u32,
    /// Echoes the request. Empty when the request was too malformed to
    /// carry one.
    pub request_id: String,
    /// Present for mutations only: `applied` or `rejected` once the owner
    /// has decided, `unknown` when it could not be reached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub receipt: Option<ReceiptState>,
    pub result: RemoteResult,
}

impl RemoteResponse {
    pub fn new(request_id: impl Into<String>, result: RemoteResult) -> Self {
        Self {
            protocol_version: REMOTE_PROTOCOL_VERSION,
            request_id: request_id.into(),
            receipt: None,
            result,
        }
    }

    pub fn error(request_id: impl Into<String>, error: RemoteError) -> Self {
        Self::new(request_id, RemoteResult::Error(error))
    }

    pub fn with_receipt(mut self, receipt: ReceiptState) -> Self {
        self.receipt = Some(receipt);
        self
    }
}

/// What the session owner did with a mutation. `applied` and `rejected` come
/// from the owner; `received` is only ever reported by `get_request_status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptState {
    /// Accepted by the gateway, not yet decided by the owner.
    Received,
    Applied,
    Rejected,
    /// The owner is gone or holds no record. The client must not resend
    /// on its own.
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RemoteResult {
    ImageUploaded {
        attachment_id: String,
        next_offset: u64,
        total_bytes: u64,
        complete: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prompt_reference: Option<String>,
    },
    Directories {
        path: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        parent: Option<String>,
        directories: Vec<RemoteDirectory>,
        truncated: bool,
    },
    SessionCreated {
        session: RemoteSessionInfo,
    },
    /// A saved session is shared again; attach to it.
    SessionResumed {
        session: RemoteSessionInfo,
    },
    /// The answer to `get_changes`.
    Changes(RemoteChanges),
    /// The answer to `get_usage`: the last 30 days, by day, harness and model.
    Usage(RemoteUsage),
    /// The answer to `get_settings` and `set_settings`. Only the three settings
    /// a device may see and change; every other setting stays on the host.
    Settings(RemoteSettings),
    /// `pin_thread` and `unpin_thread`.
    ThreadPinned {
        session_id: String,
        pinned: bool,
    },
    /// `settle_thread` and `unsettle_thread`.
    ThreadSettled {
        session_id: String,
        settled: bool,
    },
    /// The answer to `list_projects`.
    Projects {
        projects: Vec<RemoteProject>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine_icon: Option<String>,
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        launch_models: std::collections::BTreeMap<String, Vec<String>>,
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        fast_models: std::collections::BTreeMap<String, Vec<String>>,
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        model_efforts:
            std::collections::BTreeMap<String, std::collections::BTreeMap<String, Vec<String>>>,
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        model_defaults:
            std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
        #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
        model_labels:
            std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        sidebar_folders: Vec<RemoteSidebarFolder>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        sidebar_sessions: Vec<RemoteSavedSession>,
        /// More than [`MAX_PROJECTS`] projects, or more than one frame holds,
        /// exist; the least recently updated were left out.
        truncated: bool,
    },
    /// `subscribe_saved_sessions` took effect: changes after this answer
    /// arrive as `saved_sessions_changed` frames.
    SavedSessionsSubscribed,
    /// One page of `list_saved_sessions`.
    SavedSessions {
        sessions: Vec<RemoteSavedSession>,
        /// Pass as `cursor` for the next page; absent on the last one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        next_cursor: Option<String>,
    },
    Error(RemoteError),
    Sessions {
        gateway_id: String,
        /// The running gateway process; changes on every gateway start.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instance_id: Option<String>,
        sessions: Vec<RemoteSessionInfo>,
        /// True when `sessions` frames will follow.
        subscribed: bool,
        /// Optional host-wide operations this gateway implements, such as
        /// `saved_sessions`. Absent from gateways that implement none.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        capabilities: Vec<String>,
    },
    /// Authoritative state. Events with `sequence` above
    /// `snapshot.sequence` follow.
    Attached {
        gateway_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instance_id: Option<String>,
        /// Set when the request carried a `resume` cursor that could not be
        /// replayed: the client discards what it holds for the session and
        /// starts from `snapshot`.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resync: Option<ResyncReason>,
        snapshot: Box<RemoteSnapshot>,
    },
    /// The requested replay is available: the events after
    /// `last_sequence` follow, with no snapshot.
    Resumed {
        gateway_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        instance_id: Option<String>,
        next_sequence: u64,
    },
    Detached,
    History(RemoteHistoryPage),
    Content(RemoteContentChunk),
    PromptAccepted {
        disposition: PromptDisposition,
    },
    TurnCancelled {
        turn_id: String,
    },
    QuestionCancelled {
        question_id: String,
    },
    CommandExecuted {
        command: String,
        title: String,
        output: String,
    },
    QuestionAnswered {
        question_id: String,
    },
    ApprovalResolved {
        batch_id: String,
        choice: ApprovalChoice,
    },
    SessionSettingsUpdated {
        settings: RemoteSessionSettings,
    },
    /// A `request_share` reached the session's terminal; poll
    /// `get_request_status` on the request id for the outcome.
    ShareRequestSent {
        pending_id: String,
    },
    /// The terminal shared the session; attach to it.
    ShareAccepted {
        session: RemoteSessionInfo,
    },
    /// The terminal declined, the request expired, or the terminal went away.
    ShareDenied {
        reason: String,
    },
    RequestStatus {
        target_request_id: String,
        receipt: ReceiptState,
        /// The original outcome, when the owner still holds it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Box<RemoteResult>>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum PromptDisposition {
    /// The session was idle; the prompt starts a turn.
    Started,
    Queued,
    Steered,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteError {
    pub code: RemoteErrorCode,
    pub message: String,
    /// Set with `incompatible_version`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_versions: Vec<u32>,
}

impl RemoteError {
    pub fn new(code: RemoteErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            supported_versions: Vec::new(),
        }
    }

    pub fn incompatible_version(requested: u64) -> Self {
        Self {
            code: RemoteErrorCode::IncompatibleVersion,
            message: format!(
                "protocol version {requested} is not supported; this host speaks version {REMOTE_PROTOCOL_VERSION}"
            ),
            supported_versions: vec![REMOTE_PROTOCOL_VERSION],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RemoteErrorCode {
    IncompatibleVersion,
    /// The frame is not a well-formed request for its operation.
    InvalidRequest,
    /// Unknown operation, a slash command, or steering a turn that does
    /// not accept it.
    UnsupportedOperation,
    Unauthorized,
    /// No such shared session, content or request.
    NotFound,
    /// `session_id` or `registration_epoch` no longer names the live
    /// registration.
    StaleSession,
    /// `submit_prompt` while a turn is running, or `resume_session` for a
    /// session that a terminal or session owner already holds.
    Busy,
    /// `steer` or `queue` while no turn is running.
    NotRunning,
    StaleTurn,
    StaleQuestion,
    /// The question is pending but the answer does not fit it.
    InvalidAnswer,
    StaleApproval,
    /// A history cursor from a transcript that has since been rewritten.
    StaleCursor,
    /// `request_id` was already used with a different payload.
    RequestConflict,
    /// The owner did not answer. Sent with receipt `unknown`: the mutation
    /// may or may not have been applied.
    OwnerUnavailable,
    /// The owner cannot record another receipt; nothing was applied.
    ReceiptCapacity,
    /// `resume_session` for a saved session that another process on the
    /// host (the app, a terminal) has open without sharing it. The message
    /// says where it is open. Nothing was started.
    OpenElsewhere,
    FrameTooLarge,
    RateLimited,
    Internal,
}

/// One applied update of one registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteEventFrame {
    pub protocol_version: u32,
    pub session_id: String,
    pub registration_epoch: u64,
    /// Increases by exactly one per event within a registration. A gap means
    /// the client must attach again.
    pub sequence: u64,
    /// Controller generation the event belongs to; not an ordering key.
    pub generation: u64,
    pub event: RemoteEvent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RemoteEvent {
    /// `turn_id` is absent only when the turn had already ended by the time
    /// the event was projected.
    TurnStarted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timing: Option<RemoteTurnTiming>,
        prompt: BoundedText,
        /// Who sent `prompt`, as on its transcript message. Absent from a host that predates it.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        origin: Option<RemoteMessageOrigin>,
    },
    TextDelta {
        text: String,
        /// Optional current logical-turn work and assistant-segment thought timing.
        /// An empty text carries a clock update without appending content.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timing: Option<RemoteTurnTiming>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thought_time_ms: Option<u64>,
        /// Estimated from observed reasoning text; absent when unavailable.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thought_tokens: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thought_tokens_estimated: Option<bool>,
    },
    ToolStarted {
        tool: RemoteTool,
    },
    ToolFinished {
        id: String,
        success: bool,
        /// The tool handed off to a background task and has no result yet.
        pending: bool,
        content: BoundedText,
    },
    SubagentUpdated {
        subagent: RemoteSubagent,
    },
    ApprovalRequested {
        approval: RemoteApprovalBatch,
    },
    /// The batch left the pending state, whoever resolved it.
    ApprovalResolved {
        batch_id: String,
    },
    QuestionRequested {
        question: RemoteQuestion,
    },
    QuestionResolved {
        question_id: String,
    },
    TurnFinished {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timing: Option<RemoteTurnTiming>,
    },
    TurnCancelled {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        turn_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        timing: Option<RemoteTurnTiming>,
    },
    /// Replaces all client state for the session.
    Snapshot {
        snapshot: Box<RemoteSnapshot>,
    },
    /// Events were lost for this subscriber. A `snapshot` event or a fresh
    /// `attach_session` restores state; nothing in between can be trusted.
    ResyncRequired {
        reason: ResyncReason,
    },
    /// The registration ended. The session ID is private again until it is
    /// shared anew.
    SessionClosed {
        reason: SessionCloseReason,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResyncReason {
    /// The subscriber fell behind the replay ring.
    Lagged,
    /// The requested range is no longer contiguous.
    SequenceGap,
    GatewayRestarted,
    /// The transcript was rewritten; history cursors are invalid.
    HistoryChanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionCloseReason {
    SharingDisabled,
    /// The terminal moved to another session.
    SessionChanged,
    OwnerExited,
    DeviceRevoked,
}

/// Pushed after `subscribe_sessions` whenever the live list changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSessionsFrame {
    pub protocol_version: u32,
    pub gateway_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<String>,
    pub sessions: Vec<RemoteSessionInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSessionInfo {
    pub session_id: String,
    pub registration_epoch: u64,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// The model the thread runs on, as the host names it; empty when the
    /// host does not know it.
    pub model: String,
    /// The harness the thread runs on: `rustcode` for the built-in one, else
    /// the harness id (`claude-code`, `codex`, `pi`, …). Absent from a host
    /// that predates harness threads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    /// Total logical turns across the full host transcript, including an active turn.
    /// Absent when an archived prefix prevents an exact total.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_count: Option<u64>,
    /// RFC 3339 time of the newest transcript message. Absent for a session
    /// without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<String>,
    /// The thread this one was started from, so a client can fold delegates,
    /// forks and side chats under their parent. Absent for a top-level thread
    /// and from a host that predates the field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<RemoteThreadParent>,
    pub activity: SessionActivity,
    pub attention: RemoteAttention,
    pub health: OwnerHealth,
}

/// The thread above a related one, as the host recorded it in the thread's own
/// metadata (`_meta.rustcode.parent` for the app). A record written before the
/// relationship existed was always a delegate, and a record that never
/// recovered the parent's ID has none to report.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteThreadParent {
    pub session_id: String,
    /// Why the parent exists: `delegate`, `fork`, `side_chat`, or `other` for
    /// one a later release wrote. A client that does not know a value keeps the
    /// thread as a child and never counts it as a delegate.
    pub relationship: String,
}

/// The host's default harness, model and effort. This is the whole allowlist
/// a device may read and write; every other setting stays on the host.
///
/// In `set_settings`, a field that is absent (or `null`) is left unchanged.
/// An unknown key is rejected with `invalid_request`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RemoteSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

/// Tokens and the cost a harness reported, over one window and one group.
/// A value no turn reported is absent, never a made-up zero. `cost_usd` is
/// only ever the USD a harness reported; RustCode never computes a price.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteUsageTotals {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
    pub turns: u64,
}

/// One day of `get_usage`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteUsageDay {
    /// `YYYY-MM-DD` in UTC.
    pub day: String,
    pub usage: RemoteUsageTotals,
}

/// One harness of `get_usage`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteUsageHarness {
    pub harness: String,
    pub usage: RemoteUsageTotals,
}

/// One harness and model pair of `get_usage`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteUsageModel {
    pub harness: String,
    /// Empty when the harness did not report a model.
    pub model: String,
    pub usage: RemoteUsageTotals,
}

/// The answer to `get_usage`: the last 30 days, inclusive of today.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteUsage {
    /// First day included, `YYYY-MM-DD` in UTC.
    pub since: String,
    /// Last day included, `YYYY-MM-DD` in UTC.
    pub until: String,
    /// Every turn in the window, ungrouped.
    pub totals: RemoteUsageTotals,
    /// Newest day first. Days without a turn are absent, not zero rows.
    pub by_day: Vec<RemoteUsageDay>,
    /// Largest token total first.
    pub by_harness: Vec<RemoteUsageHarness>,
    /// Largest token total first.
    pub by_model: Vec<RemoteUsageModel>,
}

/// A session's uncommitted changes as `get_changes` reads them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteChanges {
    /// RFC 3339 time the changes were read: what the client shows them as
    /// fresh as.
    pub captured_at: String,
    pub workspace: String,
    /// False when there is nothing to read, with `reason` saying why (not a
    /// Git repository, Git missing or too slow).
    pub available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The commit the changes are against, abbreviated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub files: Vec<RemoteChangedFile>,
    /// Changed files past the listed ones.
    pub omitted_files: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteChangedFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    /// `added`, `modified`, `deleted`, `renamed` or `untracked`.
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
    /// The file's unified diff, absent for a binary file or once the frame's
    /// budget is spent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
    /// `diff` was cut or left out to keep the frame bounded.
    pub diff_truncated: bool,
}

/// One saved session as `list_saved_sessions` reports it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSavedSession {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_order: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_position: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_order: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manual_position: Option<i64>,
    pub session_id: String,
    pub title: String,
    /// The project the thread belongs to: its recorded workspace directory,
    /// so a device can group threads of one project together. Absent for a
    /// session that predates workspace recording; such a session cannot be
    /// resumed from a device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The thread this one was started from, so a client folds delegates,
    /// forks and side chats under their parent here as it does in the live
    /// list. Absent for a top-level thread and from a host that predates the
    /// field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<RemoteThreadParent>,
    /// The recorded working directory, when a device can reopen the session
    /// in it. Absent for a session that predates workspace recording.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// RFC 3339 time the transcript was last written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    pub message_count: u64,
    pub state: SavedSessionState,
    /// What has an `open` session open, when the host knows. Absent from
    /// older hosts and when the holder did not say; clients then name no
    /// place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_in: Option<SavedSessionHolder>,
    /// The thread's status as the desktop app shows it: `idle`, `running`,
    /// `needs_input` (an approval or question waits), `stalled`, `review` or
    /// `done` (settled). Absent from older hosts. A later release may add
    /// values; a client shows one it does not know as `idle`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// Pinned in the desktop app's sidebar. False from older hosts.
    #[serde(default)]
    pub pinned: bool,
    /// RFC 3339 time a snoozed thread wakes; absent when it is not snoozed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<String>,
    /// The harness the thread runs on: `rustcode` for the built-in one, else
    /// the harness id (`claude-code`, `codex`, `pi`, …).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness: Option<String>,
    /// The model or model profile recorded for the thread, when known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The scheduled job whose run this thread is. The desktop app shows such
    /// threads under the job, not in the sidebar.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scheduled_job: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSidebarFolder {
    pub key: String,
    pub label: String,
    pub rank: i64,
}

/// One project as `list_projects` and `saved_sessions_changed` report it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteProject {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// The project's folder, the same value saved threads carry in `project`.
    pub path: String,
    /// The folder's name, as the desktop app's sidebar labels it.
    pub name: String,
    /// Saved threads in the project, settled ones included.
    pub thread_count: u64,
    /// A thread of the project has a turn running or waits on the user.
    pub running: bool,
    /// A thread of the project waits on an approval or a question.
    pub needs_input: bool,
    /// RFC 3339 time the project's most recently written thread was written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// Saved threads and projects that changed since the previous frame (or since
/// `saved_sessions_subscribed`). Each entry is whole: replace what the client
/// holds under its `session_id` or `path`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSavedSessionsChanged {
    pub protocol_version: u32,
    /// Added or changed threads, as `list_saved_sessions` reports them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub sessions: Vec<RemoteSavedSession>,
    /// IDs of threads that are no longer saved on the host.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed: Vec<String>,
    /// Added or changed projects, as `list_projects` reports them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub projects: Vec<RemoteProject>,
    /// Paths of projects that no longer have a saved thread.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_projects: Vec<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SavedSessionState {
    /// No process holds it: `resume_session` opens it.
    #[default]
    Saved,
    /// Shared and in the live list: attach to it.
    Shared,
    /// A terminal, the app or a session owner holds it without sharing it.
    /// It cannot be resumed; a terminal can be asked with `request_share`.
    Open,
}

/// The kind of process that has a saved session open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SavedSessionHolder {
    /// The RustCode app on the Mac.
    App,
    /// A RustCode terminal.
    Terminal,
    /// A session owner the gateway started for a device.
    Remote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionActivity {
    Idle,
    Running,
    AwaitingApproval,
    AwaitingQuestion,
}

/// What is waiting on the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteAttention {
    pub approval: bool,
    pub question: bool,
}

/// Liveness of the terminal that owns the session, as the gateway sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum OwnerHealth {
    Live,
    /// Heartbeats are late; commands may not be answered.
    Unresponsive,
}

/// Text that may have been cut to fit a frame. `text` is the byte range
/// `offset..offset + text.len()` of the full content, cut on character
/// boundaries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BoundedText {
    pub text: String,
    pub truncated: bool,
    pub offset: u64,
    pub total_bytes: u64,
    /// Pass to `get_content` for the rest. Absent when the content cannot
    /// be fetched later.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteContentChunk {
    pub content_id: String,
    pub offset: u64,
    pub text: String,
    pub total_bytes: u64,
    /// Offset of the next chunk; absent at the end of the content.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<u64>,
}

/// Safe session controls: never contains endpoint URLs or credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSessionSettings {
    pub models: Vec<RemoteModelOption>,
    pub selected_model: String,
    /// `default` means omit the provider effort override, not disable thinking.
    pub reasoning_effort: String,
    pub can_change: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteModelOption {
    /// Exact configured profile name, including account-qualified names.
    pub id: String,
    pub model: String,
    /// `default` plus only explicitly known supported values.
    pub reasoning_efforts: Vec<String>,
}

/// Bounded view of one session. `sequence` is the exact watermark: the
/// snapshot already contains every event up to and including it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSnapshot {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<RemoteCommandInfo>,
    /// Optional operations implemented by this session owner.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings: Option<RemoteSessionSettings>,
    pub session: RemoteSessionInfo,
    /// Opaque gateway identity for this snapshot cut, including replacements
    /// at the same sequence. Store alongside the reconnect cursor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    pub sequence: u64,
    pub generation: u64,
    /// Present while a prompt is being run. Absent in the short gap between
    /// a prompt being accepted and its turn starting, even though
    /// `session.activity` is already `running`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<RemoteTurn>,
    /// Latest terminal logical turn, including turns with no assistant answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_turn: Option<RemoteTurnTiming>,
    /// Transcript tail, oldest first.
    pub transcript: Vec<RemoteMessage>,
    /// Identifies the transcript the message IDs and cursors refer to.
    pub history_revision: String,
    /// Fetches the page before `transcript`; absent when nothing is older.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_cursor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_question: Option<RemoteQuestion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_approval: Option<RemoteApprovalBatch>,
    pub pending_prompts: Vec<RemotePendingPrompt>,
    pub subagents: Vec<RemoteSubagent>,
    pub background_tasks: Vec<RemoteBackgroundTask>,
    /// Counts of entries left out of the lists above to fit the frame.
    pub omitted: RemoteOmitted,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteOmitted {
    pub tools: u32,
    pub subagents: u32,
    pub pending_prompts: u32,
    pub background_tasks: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteTurn {
    /// Name this in `cancel_turn`.
    pub turn_id: String,
    /// Tail of the response text streamed so far.
    pub live_response: BoundedText,
    pub tools: Vec<RemoteTool>,
    pub can_steer: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timing: Option<RemoteTurnTiming>,
    /// Aggregate across thinking blocks in the current assistant segment only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_time_ms: Option<u64>,
    /// Estimated from observed reasoning text; absent when unavailable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_tokens_estimated: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteTurnTiming {
    pub turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    /// Authoritative monotonic work time; excludes user waits and gaps between runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_work_ms: Option<u64>,
    /// Absent while active or suspended. A failed turn uses `turn_finished` too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<RemoteTurnOutcome>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RemoteTurnOutcome {
    Completed,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteTool {
    pub id: String,
    pub name: String,
    /// Short human label, e.g. the file or command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub state: RemoteToolState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RemoteToolState {
    /// Still streaming from the model; not executing yet.
    Preparing,
    Running,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteSubagent {
    pub id: u32,
    pub name: String,
    pub task: BoundedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub status: RemoteSubagentStatus,
    pub active_turn: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<u32>,
    pub depth: u32,
    pub message_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RemoteSubagentStatus {
    Queued,
    Running,
    Interrupted,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteBackgroundTask {
    pub id: String,
    pub command: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteMessage {
    /// Stable within `history_revision`.
    pub message_id: String,
    pub role: String,
    pub content: BoundedText,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<RemoteMessageTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_time_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_time_ms: Option<u64>,
    /// Estimated from observed reasoning text; absent when unavailable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_tokens_estimated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    /// Correlation and footer for this message's logical turn, repeated across phases.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<RemoteTurnTiming>,
    /// Who sent a `user` message. Absent on every other role, and from a host that predates it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<RemoteMessageOrigin>,
}

/// Who sent a `user` message: not every one is something the user typed.
/// The message text is sent unchanged, with the wording the host gave it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteMessageOrigin {
    /// `user` (typed here or on a device), `agent` (another thread's agent sent it),
    /// `delegate` (the host woke the thread for its delegates) or `system` (the host's own
    /// prompt). A client that does not know a value shows the message as a notice, not as the
    /// user's.
    pub kind: String,
    /// The sender of an `agent` message; each delegate a `delegate` message reports.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub threads: Vec<RemoteOriginThread>,
}

/// A thread a message came from. Every field is absent when the message does not say it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteOriginThread {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The thread's title when the message was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// A delegate's state: `done`, `failed`, `needs_user` or `stalled`. Open-ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    /// The link the delegate answers on, as `wait_session` names it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_id: Option<String>,
}

/// Set on a tool-result message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteMessageTool {
    /// Correlates the persisted result with its live tool events, never a message identity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call_id: Option<String>,
    pub name: String,
    /// Short human label, e.g. the file or command.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub success: bool,
    pub pending: bool,
    /// The interactive view (MCP App) the result offered. Its HTML stays on
    /// the host for now; a client says the view is available elsewhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_app: Option<RemoteMcpApp>,
}

/// What a tool result's MCP App is, without its HTML.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteMcpApp {
    /// The app's `ui://` resource URI.
    pub uri: String,
    pub mime_type: String,
    /// Size of the app's HTML in bytes.
    pub total_bytes: u64,
    /// False when the HTML was over the host's size cap and was not kept.
    pub available: bool,
}

impl From<&rustcode_core::mcp_app::McpAppResource> for RemoteMcpApp {
    fn from(app: &rustcode_core::mcp_app::McpAppResource) -> Self {
        Self {
            uri: app.uri.clone(),
            mime_type: app.mime_type.clone(),
            total_bytes: app.total_bytes,
            available: app.html.is_some(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteHistoryPage {
    pub history_revision: String,
    /// Oldest first.
    pub messages: Vec<RemoteMessage>,
    /// Fetches the page before this one; absent at the start of history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteQuestion {
    /// Name this in `answer_question`.
    pub question_id: String,
    pub header: String,
    pub text: String,
    pub options: Vec<RemoteQuestionOption>,
    /// Whether more than one option may be selected.
    pub multiple: bool,
    /// 1-based position within a chain of questions from one tool call.
    pub position: u32,
    pub chain_length: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteQuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteApprovalBatch {
    /// Name this in `resolve_approval`.
    pub batch_id: String,
    pub actions: Vec<RemoteApprovalAction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteApprovalAction {
    pub tool_name: String,
    pub summary: String,
    pub risk: String,
    /// The literal arguments under review. When truncated, the rest must be
    /// fetched before the batch is resolved; a preview is not the action.
    pub details: BoundedText,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemotePendingPrompt {
    pub kind: RemotePendingPromptKind,
    pub text: BoundedText,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RemotePendingPromptKind {
    Steer,
    Queue,
}

/// Decode and validate one client frame. Every failure is already the
/// response to send back, correlated when the frame carried a request ID.
/// The version is checked before the operation is parsed, so a newer client
/// is told `incompatible_version` rather than `invalid_request`.
pub fn decode_request(frame: &str) -> Result<RemoteRequest, Box<RemoteResponse>> {
    let reject = |request_id: &str, code, message: String| {
        Box::new(RemoteResponse::error(
            request_id,
            RemoteError::new(code, message),
        ))
    };
    if frame.len() > MAX_REMOTE_FRAME_BYTES {
        return Err(reject(
            "",
            RemoteErrorCode::FrameTooLarge,
            format!("frame exceeds {MAX_REMOTE_FRAME_BYTES} bytes"),
        ));
    }
    let value: serde_json::Value = serde_json::from_str(frame).map_err(|error| {
        reject(
            "",
            RemoteErrorCode::InvalidRequest,
            format!("frame is not JSON: {error}"),
        )
    })?;
    let request_id = value
        .get("request_id")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty() && id.len() <= MAX_REQUEST_ID_BYTES)
        .unwrap_or_default()
        .to_owned();
    let Some(version) = value
        .get("protocol_version")
        .and_then(serde_json::Value::as_u64)
    else {
        return Err(reject(
            &request_id,
            RemoteErrorCode::InvalidRequest,
            "protocol_version is missing".to_owned(),
        ));
    };
    if version != u64::from(REMOTE_PROTOCOL_VERSION) {
        return Err(Box::new(RemoteResponse::error(
            request_id,
            RemoteError::incompatible_version(version),
        )));
    }
    if request_id.is_empty() {
        return Err(reject(
            "",
            RemoteErrorCode::InvalidRequest,
            format!("request_id must be 1 to {MAX_REQUEST_ID_BYTES} bytes"),
        ));
    }
    if let Some(name) = value
        .get("operation")
        .and_then(|operation| operation.get("type"))
        .and_then(serde_json::Value::as_str)
        && !RemoteOperation::NAMES.contains(&name)
    {
        return Err(reject(
            &request_id,
            RemoteErrorCode::UnsupportedOperation,
            format!("operation `{name}` is not supported in protocol version {version}"),
        ));
    }
    let request: RemoteRequest = serde_json::from_value(value).map_err(|error| {
        reject(
            &request_id,
            RemoteErrorCode::InvalidRequest,
            error.to_string(),
        )
    })?;
    if request.operation.targets_session()
        && (request.session_id.is_none() || request.registration_epoch.is_none())
    {
        return Err(reject(
            &request_id,
            RemoteErrorCode::InvalidRequest,
            format!(
                "`{}` requires session_id and registration_epoch",
                request.operation.name()
            ),
        ));
    }
    Ok(request)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(version: u32, operation: serde_json::Value) -> String {
        serde_json::json!({
            "protocol_version": version,
            "request_id": "r-1",
            "session_id": "s-1",
            "registration_epoch": 4,
            "operation": operation,
        })
        .to_string()
    }

    fn rejection(frame: &str) -> (String, RemoteError) {
        let response = decode_request(frame).expect_err("frame must be rejected");
        let RemoteResult::Error(error) = response.result else {
            panic!("rejections are error results");
        };
        (response.request_id, error)
    }

    fn session_info(parent: Option<RemoteThreadParent>) -> RemoteSessionInfo {
        RemoteSessionInfo {
            session_id: "child-session".to_owned(),
            registration_epoch: 2,
            title: "Fold the delegates".to_owned(),
            workspace: None,
            model: "gpt-5.5".to_owned(),
            harness: Some("rustcode".to_owned()),
            turn_count: Some(1),
            last_active_at: None,
            parent,
            activity: SessionActivity::Idle,
            attention: RemoteAttention {
                approval: false,
                question: false,
            },
            health: OwnerHealth::Live,
        }
    }

    #[test]
    fn a_delegate_names_its_parent_and_a_top_level_thread_omits_it() {
        let parent = RemoteThreadParent {
            session_id: "parent-session".to_owned(),
            relationship: "delegate".to_owned(),
        };
        let child = serde_json::to_value(session_info(Some(parent.clone()))).expect("serializes");
        assert_eq!(
            child["parent"],
            serde_json::json!({"session_id": "parent-session", "relationship": "delegate"})
        );
        let top = session_info(None);
        let json = serde_json::to_value(&top).expect("serializes");
        assert!(
            json.get("parent").is_none(),
            "a top-level thread names no parent"
        );
        // A host that predates the field sends a row without it; it reads as
        // top-level, and one that carries it reads back unchanged.
        let older: RemoteSessionInfo = serde_json::from_value(json).expect("decodes");
        assert_eq!(older, top);
        let decoded: RemoteSessionInfo =
            serde_json::from_value(serde_json::to_value(session_info(Some(parent))).unwrap())
                .expect("decodes");
        assert_eq!(
            decoded.parent,
            Some(RemoteThreadParent {
                session_id: "parent-session".to_owned(),
                relationship: "delegate".to_owned(),
            })
        );
    }

    #[test]
    fn version_mismatch_is_rejected_before_the_operation_is_parsed() {
        // The operation is one this build has never heard of: a newer client
        // must still learn that the version, not the operation, is the problem.
        let (request_id, error) = rejection(&frame(
            2,
            serde_json::json!({"type": "from_the_future", "payload": [1, 2]}),
        ));
        assert_eq!(request_id, "r-1");
        assert_eq!(error.code, RemoteErrorCode::IncompatibleVersion);
        assert_eq!(error.supported_versions, [REMOTE_PROTOCOL_VERSION]);

        let (_, older) = rejection(&frame(0, serde_json::json!({"type": "list_sessions"})));
        assert_eq!(older.code, RemoteErrorCode::IncompatibleVersion);
    }

    #[test]
    fn unknown_operations_are_unsupported_not_malformed() {
        let (request_id, error) = rejection(&frame(
            REMOTE_PROTOCOL_VERSION,
            serde_json::json!({"type": "run_slash_command", "command": "/exit"}),
        ));
        assert_eq!(request_id, "r-1");
        assert_eq!(error.code, RemoteErrorCode::UnsupportedOperation);
    }

    #[test]
    fn malformed_frames_are_invalid_requests() {
        let (request_id, error) = rejection("not json");
        assert_eq!(request_id, "");
        assert_eq!(error.code, RemoteErrorCode::InvalidRequest);

        // Known operation, missing its identity.
        let (request_id, error) = rejection(&frame(
            REMOTE_PROTOCOL_VERSION,
            serde_json::json!({"type": "cancel_turn"}),
        ));
        assert_eq!(request_id, "r-1");
        assert_eq!(error.code, RemoteErrorCode::InvalidRequest);

        let missing_version = serde_json::json!({
            "request_id": "r-1",
            "operation": {"type": "list_sessions"},
        });
        let (_, error) = rejection(&missing_version.to_string());
        assert_eq!(error.code, RemoteErrorCode::InvalidRequest);

        let oversized = " ".repeat(MAX_REMOTE_FRAME_BYTES + 1);
        assert_eq!(rejection(&oversized).1.code, RemoteErrorCode::FrameTooLarge);
    }

    #[test]
    fn session_operations_require_the_session_envelope() {
        let without_session = serde_json::json!({
            "protocol_version": REMOTE_PROTOCOL_VERSION,
            "request_id": "r-2",
            "operation": {"type": "cancel_turn", "turn_id": "turn:1:1"},
        });
        let (request_id, error) = rejection(&without_session.to_string());
        assert_eq!(request_id, "r-2");
        assert_eq!(error.code, RemoteErrorCode::InvalidRequest);

        let host_scoped = serde_json::json!({
            "protocol_version": REMOTE_PROTOCOL_VERSION,
            "request_id": "r-3",
            "operation": {"type": "list_sessions"},
        });
        let request = decode_request(&host_scoped.to_string()).expect("host operation");
        assert_eq!(request.operation, RemoteOperation::ListSessions);
        assert_eq!(request.session_id, None);
    }

    #[test]
    fn authenticated_device_identity_cannot_be_supplied_on_the_wire() {
        let request = decode_request(r#"{"protocol_version":1,"request_id":"r","authenticated_device_id":"forged","operation":{"type":"list_sessions"}}"#).unwrap();
        assert_eq!(request.authenticated_device_id, None);
        let trusted = RemoteRequest {
            authenticated_device_id: Some("trusted".into()),
            ..request
        };
        assert!(
            serde_json::to_value(trusted)
                .unwrap()
                .get("authenticated_device_id")
                .is_none()
        );
    }

    #[test]
    fn operation_names_match_the_wire_tags() {
        let operations = [
            RemoteOperation::ListSessions,
            RemoteOperation::ListDirectories { path: None },
            RemoteOperation::CreateSession {
                path: None,
                harness: None,
                model: None,
                effort: None,
            },
            RemoteOperation::SubscribeSessions,
            RemoteOperation::AttachSession { resume: None },
            RemoteOperation::DetachSession,
            RemoteOperation::GetHistory {
                cursor: None,
                limit: 1,
            },
            RemoteOperation::GetContent {
                content_id: String::new(),
                offset: 0,
                max_bytes: 1,
            },
            RemoteOperation::UploadImage {
                attachment_id: String::new(),
                mime_type: String::new(),
                offset: 0,
                total_bytes: 1,
                data_base64: String::new(),
            },
            RemoteOperation::SubmitPrompt {
                prompt: String::new(),
            },
            RemoteOperation::Steer {
                prompt: String::new(),
            },
            RemoteOperation::Queue {
                prompt: String::new(),
            },
            RemoteOperation::CancelQuestion {
                question_id: String::new(),
            },
            RemoteOperation::ExecuteCommand {
                command: String::new(),
            },
            RemoteOperation::CancelTurn {
                turn_id: String::new(),
            },
            RemoteOperation::AnswerQuestion {
                question_id: String::new(),
                answer: RemoteAnswer::Custom {
                    text: String::new(),
                },
            },
            RemoteOperation::ResolveApproval {
                batch_id: String::new(),
                choice: ApprovalChoice::Deny,
            },
            RemoteOperation::GetRequestStatus {
                target_request_id: String::new(),
            },
            RemoteOperation::SetSessionSettings {
                model: String::new(),
                reasoning_effort: "default".into(),
            },
            RemoteOperation::RequestShare {
                session_id: String::new(),
            },
            RemoteOperation::ListSavedSessions {
                cursor: None,
                limit: None,
                query: None,
            },
            RemoteOperation::ResumeSession {
                session_id: String::new(),
            },
            RemoteOperation::GetChanges,
            RemoteOperation::GetUsage,
            RemoteOperation::GetSettings,
            RemoteOperation::SetSettings {
                settings: RemoteSettings {
                    harness: Some("codex".into()),
                    model: None,
                    effort: None,
                },
            },
            RemoteOperation::PinThread {
                session_id: String::new(),
            },
            RemoteOperation::UnpinThread {
                session_id: String::new(),
            },
            RemoteOperation::SettleThread {
                session_id: String::new(),
            },
            RemoteOperation::UnsettleThread {
                session_id: String::new(),
            },
            RemoteOperation::ListProjects,
            RemoteOperation::SubscribeSavedSessions,
        ];
        assert_eq!(operations.len(), RemoteOperation::NAMES.len());
        for (operation, name) in operations.iter().zip(RemoteOperation::NAMES) {
            assert_eq!(operation.name(), name);
            assert_eq!(serde_json::to_value(operation).unwrap()["type"], name);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteDirectory {
    pub name: String,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RemoteCommandInfo {
    pub name: String,
    pub description: String,
    pub insertion: String,
    pub action: String,
}

/// Switch an authenticated desktop WebSocket to raw ACP JSON-RPC frames.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum AcpClientFrame {
    AcpOpen,
}

/// Confirmation that subsequent text frames carry ACP JSON-RPC.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpServerFrame {
    AcpOpened,
}
