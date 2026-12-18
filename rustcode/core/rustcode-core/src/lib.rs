//! Stable, protocol-neutral domain values shared by RustCode subsystems.
//!
//! This crate deliberately has no UI, networking, filesystem, or tool
//! execution dependencies.  Keep behavior-specific helpers at the boundary
//! that owns them; the values here are safe to use from any future subsystem
//! crate.

use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub mod activity;
pub mod input;
pub mod mcp_app;
pub mod paste;
pub mod status;
pub mod tokens;
pub mod update;

fn current_timestamp() -> String {
    chrono::Local::now().to_rfc3339()
}

/// Usage reported by a provider for one completion request.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TokenUsage {
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub total_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_discount: Option<f64>,
    /// The reasoning share of `completion_tokens`, when the provider splits
    /// one out. Absent where it does not say, which is not the same as none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_tokens: Option<u32>,
}

/// Completeness of the source/read result produced by one tool execution.
///
/// This is deliberately separate from the presentation used by the terminal:
/// a collapsed UI row must never make a complete result look truncated (or
/// vice versa) when the conversation is replayed to a provider.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ToolResultCompleteness {
    #[default]
    Complete,
    /// The requested range was complete, but the caller deliberately limited
    /// it (for example, an explicit end_line before the end of a file).
    UserLimited,
    /// The read window omitted content because of the line safety cap.
    LineTruncated,
    /// Legacy or execution-layer output was bounded before request assembly.
    ByteTruncated,
}

impl ToolResultCompleteness {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::UserLimited => "user_limited",
            Self::LineTruncated => "line_truncated",
            Self::ByteTruncated => "byte_truncated",
        }
    }
}

/// A line-oriented range carried by a model-facing inspection result.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct InspectionRange {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<u64>,
}

/// Canonical, bounded facts about a read-only inspection. The terminal/UI
/// presentation remains the separate `ChatMessage::content` field.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct InspectionResultMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_range: Option<InspectionRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub returned_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub returned_range: Option<InspectionRange>,
    /// True when the requested inspection was fully delivered. A
    /// `user_limited` read is complete for its explicitly requested range.
    #[serde(default)]
    pub complete: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_range: Option<InspectionRange>,
    /// Contiguous source ranges whose complete numbered lines were actually
    /// delivered to the model. `returned_range` remains the first range for
    /// compatibility; this preserves head/tail delivery without claiming the
    /// omitted middle was returned.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub delivered_ranges: Vec<InspectionRange>,
    /// Stable semantic identity shared by equivalent inspection tools.
    pub fingerprint: String,
}

/// Identity of one structured tool call, retained for transcript replay.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolCallRef {
    pub id: String,
    pub name: String,
    /// Arguments exactly as the provider sent them.
    pub arguments: String,
}

/// Stable spelling of a tool failure persisted in session history.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolErrorKind {
    Validation,
    InvalidArguments,
    EditMismatch,
    PermissionDenied,
    CommandFailed,
    CompilerFailed,
    Cancelled,
    McpFailed,
    Internal,
    Deferred,
    OutputLimit,
    ProviderFailed,
    UnavailableDependency,
    Unknown,
}

impl ToolErrorKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Validation => "Validation",
            Self::InvalidArguments => "InvalidArguments",
            Self::EditMismatch => "EditMismatch",
            Self::PermissionDenied => "PermissionDenied",
            Self::CommandFailed => "CommandFailed",
            Self::CompilerFailed => "CompilerFailed",
            Self::Cancelled => "Cancelled",
            Self::McpFailed => "McpFailed",
            Self::Internal => "Internal",
            Self::Deferred => "Deferred",
            Self::OutputLimit => "OutputLimit",
            Self::ProviderFailed => "ProviderFailed",
            Self::UnavailableDependency => "UnavailableDependency",
            Self::Unknown => "Unknown",
        }
    }

    pub fn from_persisted(value: &str) -> Option<Self> {
        Some(match value {
            "Validation" => Self::Validation,
            "InvalidArguments" => Self::InvalidArguments,
            "EditMismatch" => Self::EditMismatch,
            "PermissionDenied" => Self::PermissionDenied,
            "CommandFailed" => Self::CommandFailed,
            "CompilerFailed" => Self::CompilerFailed,
            "Cancelled" => Self::Cancelled,
            "McpFailed" => Self::McpFailed,
            "Internal" => Self::Internal,
            "Deferred" => Self::Deferred,
            "OutputLimit" => Self::OutputLimit,
            "ProviderFailed" => Self::ProviderFailed,
            "UnavailableDependency" => Self::UnavailableDependency,
            "Unknown" => Self::Unknown,
            _ => return None,
        })
    }

    pub fn from_message(msg: &str) -> Self {
        let lower = msg.to_ascii_lowercase();
        if lower.contains("missing") || lower.contains("invalid argument") {
            Self::InvalidArguments
        } else if lower.contains("edit") && lower.contains("mismatch") {
            Self::EditMismatch
        } else if lower.contains("permission") || lower.contains("denied") {
            Self::PermissionDenied
        } else if lower.contains("compiler") || lower.contains("cargo check") {
            Self::CompilerFailed
        } else if lower.contains("cancelled") {
            Self::Cancelled
        } else if lower.contains("not found") || lower.contains("unavailable") {
            Self::UnavailableDependency
        } else if lower.contains("exit code") {
            Self::CommandFailed
        } else {
            Self::Unknown
        }
    }
}

/// Execution facts specific to a completed command invocation.
///
/// `output_truncated` describes the bounded capture performed by RustCode
/// while the process was running. Request-level clipping is kept separately
/// on [`ToolResultRecord::payload_truncated`].
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct CommandResultMetadata {
    #[serde(default)]
    pub completed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signal: Option<i32>,
    #[serde(default)]
    pub downstream_consumer_terminated: bool,
    #[serde(default)]
    pub bytes_returned: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_output_bytes: Option<u64>,
    #[serde(default)]
    pub output_truncated: bool,
}

/// Authoritative metadata for one tool result, persisted with history.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ToolResultRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_epoch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_generation: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence_hash: Option<String>,
    pub tool_name: String,
    pub arguments_hash: String,
    pub success: bool,
    #[serde(default)]
    pub pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub exit_code: Option<i32>,
    pub changed_paths: Vec<String>,
    pub truncated: bool,
    /// True when request assembly clipped the model-facing payload after the
    /// tool had already classified the source/read result. Kept separate from
    /// `completeness` so a complete filesystem read remains complete.
    #[serde(default)]
    pub payload_truncated: bool,
    /// Machine-readable source/read completeness. Request assembly clipping is
    /// recorded independently in `payload_truncated`. Older sessions omit this
    /// field and deserialize as `complete`.
    #[serde(default)]
    pub completeness: ToolResultCompleteness,
    pub full_output_artifact: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(default)]
    pub retryable: bool,
    #[serde(default)]
    pub replayed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inspection: Option<InspectionResultMetadata>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_status: Option<CommandResultMetadata>,
    /// The interactive view (MCP App) the result offered, next to its text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_app: Option<mcp_app::McpAppResource>,
    /// Pictures the result returned (an MCP tool's screenshot), kept as files
    /// a client can read back; the message's text never carries their bytes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
}

/// The stable identity of the first message retained after a compaction.
///
/// This is intentionally a compact identity rather than a copy of the
/// retained message: tool results can be very large, and duplicating one in
/// every summary would undermine compaction. The fingerprint is deterministic
/// for the durable fields that make an entry distinct during replay.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompactionEntry {
    pub role: String,
    pub timestamp: String,
    pub content_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

impl CompactionEntry {
    pub fn from_message(message: &ChatMessage) -> Self {
        use std::hash::{DefaultHasher, Hash, Hasher};

        let mut hasher = DefaultHasher::new();
        message.role.hash(&mut hasher);
        message.content.hash(&mut hasher);
        message.tool_call_id.hash(&mut hasher);
        for call in &message.tool_calls {
            call.id.hash(&mut hasher);
            call.name.hash(&mut hasher);
            call.arguments.hash(&mut hasher);
        }
        Self {
            role: message.role.clone(),
            timestamp: message.timestamp.clone(),
            content_fingerprint: format!("{:016x}", hasher.finish()),
            tool_call_id: message.tool_call_id.clone(),
        }
    }
}

/// Durable marker attached to a summary message.
///
/// The summary remains in the message content for compatibility with older
/// readers. This typed boundary lets newer readers rebuild context from the
/// summary and the retained suffix without guessing where the suffix begins.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompactionBoundary {
    pub version: u8,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_retained_entry: Option<CompactionEntry>,
    /// Content-addressed JSONL archive of the exact prefix removed by this
    /// compaction. Older boundaries remain valid without an archive link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_archive: Option<String>,
}

impl ToolResultRecord {
    /// Map records from before the completeness field was introduced to an
    /// honest state instead of treating their old `truncated` bit as complete.
    pub fn resolved_completeness(&self) -> ToolResultCompleteness {
        if self.completeness == ToolResultCompleteness::Complete && self.truncated {
            ToolResultCompleteness::ByteTruncated
        } else {
            self.completeness
        }
    }

    /// Convert a persisted spelling to the typed error contract.
    pub fn parsed_error_kind(&self) -> Option<ToolErrorKind> {
        self.error_kind
            .as_deref()
            .and_then(ToolErrorKind::from_persisted)
    }
}

/// Authoritative timing for a logical turn, shared by all its transcript phases.
/// Work is measured by the engine's monotonic clock, never timestamp subtraction.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnTiming {
    pub turn_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub elapsed_work_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<TurnOutcome>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnOutcome {
    Completed,
    Cancelled,
    Failed,
}

/// How the message a tool adds to show the model its images begins: the
/// screenshots `localhost_preview` took arrive as a `user` message, since
/// tool results are text in every provider protocol, but nobody typed it.
pub const TOOL_ATTACHMENT_PREFIX: &str = "[Attached by the ";

/// Whether `content` is such a tool attachment rather than the user's words.
pub fn is_tool_attachment(content: &str) -> bool {
    content.starts_with(TOOL_ATTACHMENT_PREFIX) && content.contains("tool, not typed by the user")
}

/// A durable conversation message. The diff and file preview fields are
/// intentionally ephemeral and retain their historical serde behavior.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    /// Structured origin supplied with the prompt, if available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<serde_json::Value>,
    /// Correlates assistant/tool phases and retains the footer on history reload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn: Option<TurnTiming>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_usage: Option<TokenUsage>,
    #[serde(default)]
    pub timestamp: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_time_ms: Option<u64>,
    /// Persisted wall-clock time when the complete agent turn finished.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thought_time_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thought_tokens: Option<u32>,
    #[serde(skip)]
    pub diff: Option<String>,
    #[serde(skip)]
    pub file_preview: Option<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_result: Option<ToolResultRecord>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCallRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_boundary: Option<CompactionBoundary>,
    /// A UI-only recap inserted after an idle period. It is persisted for
    /// transcript continuity but must not be replayed to the model as an
    /// assistant turn.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub conversation_recap: bool,
    /// Assistant text captured after a provider stream failed before its
    /// textual tool call was validated. It must remain prose during replay so
    /// tolerant parsing cannot turn an unexecuted fragment into a call.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unexecuted_tool_call_checkpoint: bool,
    /// The `<think>` spans in `content` are the provider's reasoning summary
    /// (OpenAI Responses `reasoning_summary_text`), not the model's own
    /// reasoning text, so clients label them "Reasoning summary".
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub reasoning_summary: bool,
}

impl ChatMessage {
    /// Something the user asked: a `user` message that is neither a tool
    /// result nor a tool's attachment. It starts a turn and can be the task.
    pub fn is_user_request(&self) -> bool {
        self.role == "user"
            && !self.content.starts_with("<tool_result>")
            && !is_tool_attachment(&self.content)
    }

    pub fn new(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            origin: None,
            turn: None,
            token_usage: None,
            timestamp: current_timestamp(),
            response_time_ms: None,
            completed_at: None,
            thought_time_ms: None,
            thought_tokens: None,
            diff: None,
            file_preview: None,
            tool_result: None,
            tool_calls: Vec::new(),
            tool_call_id: None,
            compaction_boundary: None,
            conversation_recap: false,
            unexecuted_tool_call_checkpoint: false,
            reasoning_summary: false,
        }
    }

    pub fn with_tool_calls(mut self, calls: Vec<ToolCallRef>) -> Self {
        self.tool_calls = calls;
        self
    }

    pub fn answering(mut self, call_id: Option<String>) -> Self {
        self.tool_call_id = call_id;
        self
    }

    pub fn with_diff(mut self, diff: Option<String>) -> Self {
        self.diff = diff;
        self
    }

    pub fn with_file_preview(mut self, preview: Option<(String, String)>) -> Self {
        self.file_preview = preview;
        self
    }

    pub fn with_tool_result(mut self, record: ToolResultRecord) -> Self {
        self.tool_result = Some(record);
        self
    }

    pub fn with_compaction_boundary(mut self, boundary: CompactionBoundary) -> Self {
        self.compaction_boundary = Some(boundary);
        self
    }

    pub fn as_conversation_recap(mut self) -> Self {
        self.conversation_recap = true;
        self
    }

    pub fn as_unexecuted_tool_call_checkpoint(mut self) -> Self {
        self.unexecuted_tool_call_checkpoint = true;
        self
    }
}

/// Rebuild a persisted transcript from its newest durable compaction boundary.
///
/// Compaction stores the summary and the identity of the first retained
/// message. Normally the retained suffix is already adjacent to the summary,
/// but using the anchor here makes loading resilient to stale pre-boundary
/// entries left by an interrupted or append-only history write. If the anchor
/// cannot be found, the original transcript is preserved rather than dropping
/// potentially recoverable history.
pub fn rebuild_from_compaction_boundary(messages: Vec<ChatMessage>) -> Vec<ChatMessage> {
    let Some((summary_index, anchor)) =
        messages
            .iter()
            .enumerate()
            .rev()
            .find_map(|(index, message)| {
                message
                    .compaction_boundary
                    .as_ref()
                    .and_then(|boundary| boundary.first_retained_entry.as_ref())
                    .map(|anchor| (index, anchor))
            })
    else {
        return messages;
    };

    let Some(retained_index) = messages[summary_index.saturating_add(1)..]
        .iter()
        .position(|message| CompactionEntry::from_message(message) == *anchor)
        .map(|offset| summary_index + 1 + offset)
    else {
        return messages;
    };

    let summary = messages[summary_index].clone();
    let mut rebuilt = Vec::with_capacity(messages.len().saturating_sub(retained_index) + 1);
    rebuilt.push(summary);
    rebuilt.extend(messages.into_iter().skip(retained_index));
    rebuilt
}

/// Durable history with a cheap mutation marker for snapshot consumers.
#[derive(Clone, Debug, Default)]
pub struct History {
    messages: Arc<Vec<ChatMessage>>,
    revision: u64,
    last_rewrite_revision: u64,
    /// Ephemeral attribution scope; never assigned when loading old messages.
    turn: Option<TurnTiming>,
    /// The reasoning streaming now is a provider summary. An assistant
    /// message pushed while it is set, carrying `<think>` spans, is marked
    /// `reasoning_summary`.
    reasoning_summary: bool,
}

impl History {
    pub fn set_turn(&mut self, turn: Option<TurnTiming>) {
        self.turn = turn;
    }

    /// Say whether the reasoning the provider is streaming now is a summary.
    pub fn set_reasoning_summary(&mut self, summary: bool) {
        self.reasoning_summary = summary;
    }

    pub fn reasoning_summary(&self) -> bool {
        self.reasoning_summary
    }

    fn attribute(&self, message: &mut ChatMessage) {
        if message.turn.is_none() && !message.conversation_recap {
            message.turn = self.turn.clone();
        }
        if self.reasoning_summary
            && message.role == "assistant"
            && message.content.contains("<think>")
        {
            message.reasoning_summary = true;
        }
    }

    /// Update only messages already attributed to this logical turn.
    pub fn update_turn(&mut self, turn: &TurnTiming) {
        let mut changed = false;
        let mut in_turn = false;
        for message in Arc::make_mut(&mut self.messages).iter_mut() {
            if message
                .turn
                .as_ref()
                .is_some_and(|old| old.turn_id == turn.turn_id)
            {
                in_turn = true;
            } else if message.turn.is_some() || message.role == "user" {
                in_turn = false;
            }
            if message
                .turn
                .as_ref()
                .is_some_and(|old| old.turn_id == turn.turn_id)
                && message.turn.as_ref() != Some(turn)
                || (in_turn && message.turn.is_none() && !message.conversation_recap)
            {
                message.turn = Some(turn.clone());
                changed = true;
            }
        }
        if changed {
            self.bump_rewrite();
        }
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn is_append_only_since(&self, revision: u64) -> bool {
        self.last_rewrite_revision <= revision
    }

    /// Revision of the last change that was not an append. Message positions
    /// are stable for as long as this stays the same.
    pub fn rewrite_revision(&self) -> u64 {
        self.last_rewrite_revision
    }

    pub fn snapshot(&self) -> Self {
        self.clone()
    }

    pub fn replace(&mut self, messages: Vec<ChatMessage>) {
        self.messages = Arc::new(messages);
        self.bump_rewrite();
    }

    pub fn as_mut_vec(&mut self) -> &mut Vec<ChatMessage> {
        self.bump_rewrite();
        Arc::make_mut(&mut self.messages)
    }

    pub fn into_vec(self) -> Vec<ChatMessage> {
        Arc::try_unwrap(self.messages).unwrap_or_else(|messages| messages.as_ref().clone())
    }

    fn bump(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }

    fn bump_rewrite(&mut self) {
        self.bump();
        self.last_rewrite_revision = self.revision;
    }

    pub fn push(&mut self, mut message: ChatMessage) {
        self.attribute(&mut message);
        Arc::make_mut(&mut self.messages).push(message);
        self.bump();
    }

    pub fn clear(&mut self) {
        if !self.messages.is_empty() {
            Arc::make_mut(&mut self.messages).clear();
            self.bump_rewrite();
        }
    }

    pub fn drain<R>(&mut self, range: R) -> std::vec::Drain<'_, ChatMessage>
    where
        R: std::ops::RangeBounds<usize>,
    {
        self.bump_rewrite();
        Arc::make_mut(&mut self.messages).drain(range)
    }

    pub fn retain<F>(&mut self, f: F)
    where
        F: FnMut(&ChatMessage) -> bool,
    {
        Arc::make_mut(&mut self.messages).retain(f);
        self.bump_rewrite();
    }

    pub fn as_slice(&self) -> &[ChatMessage] {
        &self.messages
    }

    pub fn as_mut_slice(&mut self) -> &mut [ChatMessage] {
        self.bump_rewrite();
        Arc::make_mut(&mut self.messages).as_mut_slice()
    }
}

impl From<Vec<ChatMessage>> for History {
    fn from(messages: Vec<ChatMessage>) -> Self {
        Self {
            messages: Arc::new(messages),
            revision: 0,
            last_rewrite_revision: 0,
            turn: None,
            reasoning_summary: false,
        }
    }
}

impl PartialEq for History {
    fn eq(&self, other: &Self) -> bool {
        self.messages == other.messages
    }
}

impl Eq for History {}

impl std::ops::Deref for History {
    type Target = [ChatMessage];

    fn deref(&self) -> &Self::Target {
        self.as_slice()
    }
}

impl std::ops::DerefMut for History {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.as_mut_slice()
    }
}

impl Extend<ChatMessage> for History {
    fn extend<T: IntoIterator<Item = ChatMessage>>(&mut self, iter: T) {
        let before = self.messages.len();
        let messages = iter
            .into_iter()
            .map(|mut message| {
                self.attribute(&mut message);
                message
            })
            .collect::<Vec<_>>();
        Arc::make_mut(&mut self.messages).extend(messages);
        if self.messages.len() != before {
            self.bump();
        }
    }
}

impl<'a> IntoIterator for &'a History {
    type Item = &'a ChatMessage;
    type IntoIter = std::slice::Iter<'a, ChatMessage>;

    fn into_iter(self) -> Self::IntoIter {
        self.messages.iter()
    }
}

impl<'a> IntoIterator for &'a mut History {
    type Item = &'a mut ChatMessage;
    type IntoIter = std::slice::IterMut<'a, ChatMessage>;

    fn into_iter(self) -> Self::IntoIter {
        self.as_mut_slice().iter_mut()
    }
}

impl std::iter::FromIterator<ChatMessage> for History {
    fn from_iter<T: IntoIterator<Item = ChatMessage>>(iter: T) -> Self {
        Self::from(iter.into_iter().collect::<Vec<_>>())
    }
}

/// Agent execution mode selected in configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AgentMode {
    #[default]
    Build,
    Plan,
}

/// Tool protocol selected for a provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ToolProtocol {
    #[default]
    Json,
    Native,
    ApiNative,
}

/// Transcript verbosity preference.
#[derive(Debug, PartialEq, Clone, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Verbosity {
    /// Compact: a run of tool calls folds into one `N tool calls` row that
    /// opens to the calls as `High` shows them. While tools run, only the
    /// current call shows.
    Low,
    /// Every tool call is a single row that opens to its output.
    #[default]
    High,
    /// Like `Low`, but file changes (write, edit, replace, delete) stay out
    /// of the folded runs and show their diff open.
    Edits,
}

impl Verbosity {
    /// Every level, in picker order.
    pub const ALL: [Verbosity; 3] = [Verbosity::Low, Verbosity::High, Verbosity::Edits];

    pub fn label(&self) -> &'static str {
        match self {
            Verbosity::Low => "low",
            Verbosity::High => "high",
            Verbosity::Edits => "edits",
        }
    }

    pub fn from_label(label: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|level| level.label() == label)
    }

    /// Position in [`Verbosity::ALL`], which is also the picker row.
    pub fn index(&self) -> usize {
        Self::ALL
            .iter()
            .position(|level| level == self)
            .unwrap_or_default()
    }

    /// The level `toggle` moves to: low → high → edits → low.
    pub fn next(&self) -> Self {
        Self::ALL[(self.index() + 1) % Self::ALL.len()].clone()
    }

    /// Whether tool output stays closed until opened (high and edits).
    pub fn closed_by_default(&self) -> bool {
        !matches!(self, Verbosity::Low)
    }

    /// Whether file-change bodies start open.
    pub fn edits_open(&self) -> bool {
        matches!(self, Verbosity::Edits)
    }

    /// Whether runs of tool calls fold into one row (low and edits).
    pub fn compact(&self) -> bool {
        matches!(self, Verbosity::Low | Verbosity::Edits)
    }

    /// How each tool row itself renders: low folds runs of `High` rows.
    pub fn row_level(&self) -> Verbosity {
        match self {
            Verbosity::Low => Verbosity::High,
            other => other.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_revision_distinguishes_append_and_rewrite() {
        let mut history = History::from(vec![ChatMessage::new("user", "hello")]);
        let revision = history.revision();
        history.push(ChatMessage::new("assistant", "hi"));
        assert!(history.is_append_only_since(revision));

        history.replace(vec![ChatMessage::new("system", "reset")]);
        assert!(!history.is_append_only_since(revision));
    }

    #[test]
    fn persisted_message_shape_keeps_legacy_optional_fields() {
        let message = ChatMessage::new("tool", "done").with_tool_result(ToolResultRecord {
            tool_name: "run_command".to_string(),
            arguments_hash: "hash".to_string(),
            success: true,
            ..Default::default()
        });
        let json = serde_json::to_string(&message).expect("serialize message");
        assert!(json.contains("\"tool_result\""));
        assert!(!json.contains("\"diff\""));
        assert_eq!(serde_json::from_str::<ChatMessage>(&json).unwrap(), message);
    }

    #[test]
    fn compaction_boundary_round_trips_with_a_retained_entry_anchor() {
        let retained = ChatMessage::new("assistant", "recent progress");
        let message = ChatMessage::new("system", "[Session History Summary]\nsummary")
            .with_compaction_boundary(CompactionBoundary {
                version: 1,
                summary: "summary".to_string(),
                first_retained_entry: Some(CompactionEntry::from_message(&retained)),
                history_archive: Some("/config/history_archive/abc.jsonl".to_string()),
            });

        let json = serde_json::to_string(&message).expect("serialize compaction boundary");
        let restored = serde_json::from_str::<ChatMessage>(&json).expect("restore boundary");
        assert_eq!(restored, message);
        assert_eq!(
            restored
                .compaction_boundary
                .as_ref()
                .and_then(|boundary| boundary.history_archive.as_deref()),
            Some("/config/history_archive/abc.jsonl")
        );
        assert_eq!(
            restored
                .compaction_boundary
                .as_ref()
                .and_then(|boundary| boundary.first_retained_entry.as_ref())
                .map(|entry| entry.role.as_str()),
            Some("assistant")
        );

        let mut legacy_json = serde_json::to_value(&message).expect("legacy fixture base");
        legacy_json["compaction_boundary"]
            .as_object_mut()
            .expect("boundary object")
            .remove("history_archive");
        let legacy = serde_json::from_value::<ChatMessage>(legacy_json)
            .expect("older boundary without archive field remains readable");
        assert_eq!(
            legacy
                .compaction_boundary
                .as_ref()
                .and_then(|boundary| boundary.history_archive.as_deref()),
            None
        );
    }

    #[test]
    fn compaction_boundary_rebuild_discards_stale_history_before_anchor() {
        let retained = ChatMessage::new("assistant", "recent progress");
        let summary = ChatMessage::new("system", "[Session History Summary]\nsummary")
            .with_compaction_boundary(CompactionBoundary {
                version: 1,
                summary: "summary".to_string(),
                first_retained_entry: Some(CompactionEntry::from_message(&retained)),
                history_archive: Some("/config/history_archive/rebuild.jsonl".to_string()),
            });
        let rebuilt = rebuild_from_compaction_boundary(vec![
            ChatMessage::new("user", "old summarized task"),
            summary,
            ChatMessage::new("assistant", "stale duplicate"),
            retained.clone(),
            ChatMessage::new("tool", "recent result"),
        ]);

        assert_eq!(rebuilt.len(), 3);
        assert_eq!(rebuilt[0].content, "[Session History Summary]\nsummary");
        assert_eq!(
            rebuilt[0]
                .compaction_boundary
                .as_ref()
                .and_then(|boundary| boundary.history_archive.as_deref()),
            Some("/config/history_archive/rebuild.jsonl")
        );
        assert_eq!(rebuilt[1], retained);
        assert_eq!(rebuilt[2].content, "recent result");
        assert!(
            rebuilt
                .iter()
                .all(|message| !message.content.contains("old summarized")
                    && !message.content.contains("stale duplicate"))
        );
    }

    #[test]
    fn tool_error_spelling_round_trips() {
        assert_eq!(
            ToolErrorKind::from_persisted("CommandFailed"),
            Some(ToolErrorKind::CommandFailed)
        );
        assert_eq!(ToolErrorKind::CommandFailed.as_str(), "CommandFailed");
        assert_eq!(
            ToolErrorKind::from_persisted("Deferred"),
            Some(ToolErrorKind::Deferred)
        );
        assert_eq!(ToolErrorKind::Deferred.as_str(), "Deferred");
    }
}

/// What the frontend can do with `rustcode-ui v1` blocks (#2484).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SmartUi {
    /// The client never advertised Smart UI: say nothing about it.
    #[default]
    Unsupported,
    /// The client can run blocks, but the user has the setting off.
    Off,
    /// The client runs blocks.
    On,
}
