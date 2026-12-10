use std::sync::Arc;

pub use rustcode_core::{
    ChatMessage, CompactionBoundary, CompactionEntry, History, TokenUsage, ToolCallRef,
    ToolResultRecord, TurnOutcome, TurnTiming, Verbosity,
};

#[derive(Debug, PartialEq, Clone)]
pub enum AppStatus {
    Idle,
    Streaming,
    Queued,

    AwaitingToolConfirmation,
    AwaitingQuestion,
    VerbosityPicker,
    ThinkingPicker,
    EffortPicker,
    ProtocolPicker,
    YoloPicker,
}

/// A user-owned settings surface, independent of turn execution status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettingsPicker {
    Verbosity,
    Thinking,
    Effort,
    Protocol,
    Yolo,
    /// Mouse wheel rows per tick; `modal_picker_index` holds the value being
    /// chosen rather than a row.
    ScrollSpeed,
}

#[derive(Debug, Clone)]
pub struct CommandPanel {
    pub title: &'static str,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct ToolConfirmation {
    pub request_id: Option<String>,
    pub tool_name: String,
    pub path: String,
    pub content_preview: String,
    pub content_bytes: usize,
    pub rememberable_prefix: Option<String>,
    pub forbidden_prefix: Option<String>,
}

/// A paired device asks this terminal to share its session (see
/// `request_share`). Answered with y/n in the terminal; the bridge delivers
/// the decision and clears the prompt.
#[derive(Debug, Clone)]
pub struct PendingSharePrompt {
    /// Gateway-side share request number to answer.
    pub pending_id: u64,
    /// Human name of the asking device, for the prompt text.
    pub device_name: String,
}

/// An interactive `ask_question` prompt awaiting the user's choice. Rendered as
/// a modal; the selected option(s) are sent back to the agent as the tool result.
/// A single tool call may carry several questions (a chain); each one keeps its
/// own highlight/ticks/answer while the user moves between them.
#[derive(Debug, Clone)]
pub struct PendingQuestion {
    /// Identity of this exact prompt. A remote answer names it, so an answer
    /// written for one question can never resolve the question that replaced it.
    pub id: String,
    /// Short label shown in the modal header (opencode-style `header`).
    pub header: String,
    pub question: String,
    pub options: Vec<String>,
    /// Per-option explainers shown muted after the label (parallel to
    /// `options`; may be shorter — missing entries render as no description).
    pub descriptions: Vec<String>,
    pub is_multi_select: bool,
    /// Currently highlighted index. Valid range is `0..=options.len()`, where the
    /// final index (`options.len()`) is the always-present "write your own answer" slot.
    pub selected: usize,
    /// For multi-select: which options are ticked (parallel to `options`).
    pub chosen: Vec<bool>,
    /// When `Some`, the user is typing a freeform answer (the "write your own"
    /// slot is active); the string is the in-progress text.
    pub custom_input: Option<String>,
    pub custom_cursor: usize,
    /// Freeform text kept while the user steps back up to the option list,
    /// restored when the "write your own" slot is entered again.
    pub custom_draft: String,
    /// The submitted answer for this question once the user moves on or the
    /// chain is submitted. `None` while unanswered (a skipped question).
    pub answer: Option<String>,
}

impl PendingQuestion {
    pub fn new(question: String, options: Vec<String>, is_multi_select: bool) -> Self {
        let chosen = vec![false; options.len()];
        Self {
            id: crate::controller::next_question_id(),
            header: "Question".to_owned(),
            question,
            options,
            descriptions: Vec::new(),
            is_multi_select,
            selected: 0,
            chosen,
            custom_input: None,
            custom_cursor: 0,
            custom_draft: String::new(),
            answer: None,
        }
    }

    pub fn with_header(mut self, header: String) -> Self {
        if !header.trim().is_empty() {
            self.header = header;
        }
        self
    }

    pub fn with_descriptions(mut self, descriptions: Vec<String>) -> Self {
        self.descriptions = descriptions;
        self
    }

    /// Description for option `index`, or `None` when the tool call did not
    /// provide one.
    pub fn description(&self, index: usize) -> Option<&str> {
        self.descriptions.get(index).and_then(|text| {
            if text.trim().is_empty() {
                None
            } else {
                Some(text.as_str())
            }
        })
    }

    /// Human answer for the transcript: the recorded submission, falling back
    /// to the current highlight/ticks so a mid-chain preview still reads.
    pub fn display_answer(&self) -> String {
        if let Some(answer) = self.answer.as_deref()
            && !answer.trim().is_empty()
        {
            return answer.to_owned();
        }
        if self.is_multi_select {
            let picked = self
                .options
                .iter()
                .zip(self.chosen.iter())
                .filter(|(_, chosen)| **chosen)
                .map(|(option, _)| option.clone())
                .collect::<Vec<_>>();
            if !picked.is_empty() {
                return picked.join(", ");
            }
        }
        self.options.get(self.selected).cloned().unwrap_or_default()
    }

    pub fn is_answered(&self) -> bool {
        self.answer
            .as_ref()
            .is_some_and(|text| !text.trim().is_empty())
    }
    pub fn activate_custom_input(&mut self) {
        if self.custom_input.is_none() {
            let draft = std::mem::take(&mut self.custom_draft);
            self.custom_cursor = draft.len();
            self.custom_input = Some(draft);
        }
    }

    /// Step from the freeform answer back up to the last option, keeping the
    /// typed text as a draft. Returns `false` when there is no option to
    /// return to, so the caller can leave the answer focused.
    pub fn leave_custom_input(&mut self) -> bool {
        if self.options.is_empty() {
            return false;
        }
        if let Some(text) = self.custom_input.take() {
            self.custom_draft = text;
        }
        self.custom_cursor = 0;
        self.selected = self.options.len() - 1;
        true
    }

    /// Whether the cursor of the freeform answer sits on its first line, where
    /// Up has no line left to move to.
    pub fn custom_cursor_on_first_line(&self) -> bool {
        self.custom_input
            .as_deref()
            .is_none_or(|text| !text[..self.custom_cursor.min(text.len())].contains('\n'))
    }

    /// Apply one of the shared editing operations to the custom answer.
    pub fn edit(&mut self, edit: crate::app::text_edit::TextEdit<'_>) {
        let text = self.custom_input.get_or_insert_with(String::new);
        crate::app::text_edit::apply(text, &mut self.custom_cursor, edit);
    }

    pub fn insert_char(&mut self, c: char) {
        self.edit(crate::app::text_edit::TextEdit::Insert(
            c.encode_utf8(&mut [0; 4]),
        ));
    }

    pub fn insert_str(&mut self, s: &str) {
        let text = s.replace("\r\n", "\n").replace('\r', "\n");
        self.edit(crate::app::text_edit::TextEdit::Insert(&text));
    }
}

/// Format submitted chain answers for the tool result. A single question
/// keeps the legacy `User selected: …` shape; a chain lists every
/// header/question/answer triple so nothing is lost.
pub fn format_question_chain_answers(answers: &[(String, String, String)]) -> String {
    if answers.len() == 1 {
        return format!("User selected: {}", answers[0].2);
    }
    let mut out = String::from("User answers:");
    for (header, question, answer) in answers {
        let shown = if answer.trim().is_empty() {
            "(skipped)"
        } else {
            answer
        };
        out.push_str(&format!("\n[{header}] {question} → {shown}"));
    }
    out
}

/// Approximate token count accumulated during the current streaming reply.
/// Updated incrementally as SSE chunks arrive; used to compute Tokens/s in the footer.
pub const TOKENS_PER_CHAR_APPROX: f64 = 0.25;

#[derive(Debug, Clone)]
pub struct StreamTracker {
    pub tokens_so_far: u32,
    /// Updated each time a chunk is received; used for per-second rate.
    pub last_update: std::time::Instant,
    prev_tokens: u32,
    history: std::collections::VecDeque<(std::time::Instant, u32)>,
}

impl StreamTracker {
    pub fn new() -> Self {
        let now = std::time::Instant::now();
        Self {
            tokens_so_far: 0,
            last_update: now,
            prev_tokens: 0,
            history: std::collections::VecDeque::new(),
        }
    }

    /// Called each time a new chunk arrives during streaming. Updates the history.
    pub fn record_chunk(&mut self) {
        let now = std::time::Instant::now();
        let delta = self.tokens_so_far.saturating_sub(self.prev_tokens);
        if delta > 0 {
            self.history.push_back((now, delta));
        }
        self.prev_tokens = self.tokens_so_far;
        self.last_update = now;

        let cutoff = now
            .checked_sub(std::time::Duration::from_millis(1500))
            .unwrap_or(now);
        while let Some(&(time, _)) = self.history.front() {
            if time < cutoff {
                self.history.pop_front();
            } else {
                break;
            }
        }
    }

    /// Returns the current sliding window tokens/sec and total approximated tokens.
    pub fn snapshot(&self) -> (f64, u32) {
        let now = std::time::Instant::now();

        let window_duration = std::time::Duration::from_secs(1);
        let cutoff = now.checked_sub(window_duration).unwrap_or(now);

        let mut total_tokens_in_window = 0;
        let mut first_time_in_window = None;
        let mut last_time_in_window = None;

        for &(time, tokens) in &self.history {
            if time >= cutoff {
                total_tokens_in_window += tokens;
                if first_time_in_window.is_none() {
                    first_time_in_window = Some(time);
                }
                last_time_in_window = Some(time);
            }
        }

        if total_tokens_in_window == 0 {
            return (0.0, self.tokens_so_far);
        }

        // To calculate rate, divide by the actual elapsed time between first and last chunks in the window.
        // If there's only one chunk, default to a minimum time of 0.1s to avoid extreme spikes.
        let elapsed = if let (Some(first), Some(last)) = (first_time_in_window, last_time_in_window)
        {
            (last - first).as_secs_f64().max(0.1)
        } else {
            1.0
        };

        let raw_tps = total_tokens_in_window as f64 / elapsed;

        let silence = (now - self.last_update).as_secs_f64();
        let tps = if silence > 0.5 {
            let decay = (-silence / 0.5).exp();
            raw_tps * decay
        } else {
            raw_tps
        };

        (tps.max(0.0), self.tokens_so_far)
    }
}

pub fn random_tip_index() -> usize {
    use rand::RngExt;
    let mut rng = rand::rng();
    rng.random_range(0..TIPS.len())
}

pub const TIPS: &[&str] = &[
    "Use /tools to see what the agent can do",
    "Ask the agent to fix a TODO or explain a file",
    "Press Ctrl+P to open the command palette",
    "Tab auto-completes slash commands",
    "Switch models anytime with /model <name>",
    "Use /usage to see token and response stats",
    "Esc interrupts a running generation",
    "The agent can grep, glob, read, edit, and run commands",
    "Hold Shift+Enter for multi-line input",
    "Type /info for basic info, or /help for all commands and keybindings",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CachedReadOutput {
    pub(crate) replayable_content: Option<String>,
    pub(crate) content_offset: u64,
    pub(crate) success: bool,
    pub(crate) exit_code: Option<i32>,
    pub(crate) truncated: bool,
    pub(crate) completeness: rustcode_core::ToolResultCompleteness,
    pub(crate) full_output_artifact: Option<String>,
    pub(crate) error_kind: Option<crate::tools::ToolErrorKind>,
    pub(crate) retryable: bool,
    /// Preserve the authoritative inspection facts instead of reconstructing
    /// them from the compact model-facing replay text.
    pub(crate) inspection: Option<rustcode_core::InspectionResultMetadata>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubAgentStatus {
    Queued,
    Running,
    Interrupted,
    Completed,
    Failed,
    Cancelled,
}

/// A subagent spawned by the main agent via the spawn_agent tool. Keeps its
/// own conversation history and explicit lifecycle state.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct SubAgent {
    pub id: u32,
    pub name: String,
    pub task: String,
    pub model: Option<String>,
    #[serde(with = "crate::app::subagent_persistence::arc_history")]
    pub history: Arc<Vec<ChatMessage>>,
    pub status: SubAgentStatus,
    pub active_turn: bool,
    pub parent_id: Option<u32>,
    pub write_access: bool,
    pub allowed_paths: Vec<String>,
    pub verification_command: Option<String>,
    pub workspace_root: Option<std::path::PathBuf>,
    pub review_manifest: Option<std::path::PathBuf>,
    /// Directory a shared-mode child works in when the parent passed `cwd`
    /// to `spawn_agent`; `None` means the session workspace (#2560).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_directory: Option<std::path::PathBuf>,
    #[serde(default)]
    pub depth: u32,
    #[serde(default)]
    pub root_id: Option<u32>,
    #[serde(default)]
    pub context_inheritance: crate::app::subagent_context::ContextInheritance,
    #[serde(default)]
    pub agent_type: crate::app::subagent_context::AgentRole,
    #[serde(default)]
    pub mailbox: std::collections::VecDeque<String>,
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(default)]
    pub queued_at_ms: u64,
    #[serde(default)]
    pub started_at_ms: Option<u64>,
    #[serde(default)]
    pub finished_at_ms: Option<u64>,
    #[serde(default)]
    pub completion: Option<String>,
    #[serde(default)]
    pub performance: crate::benchmark::TurnPerformance,
    /// When the child last made progress: a status change, a finished model
    /// request or a finished tool call. Lets a frontend tell a working child
    /// from one that is stuck (#2558).
    #[serde(default)]
    pub last_activity_ms: Option<u64>,
    /// Tokens summed over every model request the child made, for the
    /// frontends' run totals; `performance` holds only the latest request's.
    #[serde(default)]
    pub usage: SubAgentUsage,
}

/// Tokens a subagent used across all its requests.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct SubAgentUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
}

impl SubAgentUsage {
    pub fn add(&mut self, performance: &crate::benchmark::TurnPerformance) {
        self.input_tokens += performance.input_tokens.unwrap_or(0);
        self.output_tokens += performance.output_tokens.unwrap_or(0);
        self.cached_input_tokens += performance.cached_input_tokens.unwrap_or(0);
    }
}

/// One entry of the agent's persistent task plan, managed via the `todo_write` tool.
/// The current list is re-injected into the system prompt every round so the agent
/// can execute its plan across turns instead of re-planning from scratch.
///
/// Each item has a stable `id` (`t1`, `t2`, …) so an update can name the step
/// it changes instead of replacing an unrelated one (#2640). The plan is what
/// the agent proposes; nothing marks a step done but the agent's own
/// `todo_write`.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub struct TodoItem {
    /// Stable within the session. Older payloads had none; one is assigned.
    #[serde(default)]
    pub id: String,
    pub content: String,
    pub status: String,   // "pending" | "in_progress" | "completed" | "blocked"
    pub priority: String, // "high" | "medium" | "low"
    /// Why a `blocked` step cannot go on; only a blocked step has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<String>,
}

pub const TODO_STATUSES: &[&str] = &["pending", "in_progress", "completed", "blocked"];
pub const TODO_PRIORITIES: &[&str] = &["high", "medium", "low"];

/// The ids a call's `remove` names, or `None` when it has no `remove`.
fn todo_ids_to_remove(args: &serde_json::Value) -> Result<Option<Vec<String>>, String> {
    let ids = match args.get("remove") {
        None | Some(serde_json::Value::Null) => return Ok(None),
        Some(serde_json::Value::Array(ids)) => ids,
        Some(_) => return Err("error: 'remove' must be an array of todo ids".to_string()),
    };
    ids.iter()
        .map(|id| id.as_str().map(|id| id.trim().to_string()))
        .collect::<Option<Vec<_>>>()
        .map(Some)
        .ok_or_else(|| "error: 'remove' must be an array of todo ids".to_string())
}

/// The plan after a `todo_write` call with `args`, or why the call is refused.
/// Nothing changes on a refusal.
///
/// - Without `merge`, `todos` is the whole new plan. An item keeps the id it
///   names, else the id of the current step with the same content, else gets
///   the next free one, so rewriting the list does not renumber it.
/// - With `merge: true`, an item naming a current id updates only the fields
///   it gives; an item without an id is appended; the rest stay as they are.
/// - `remove` lists ids to drop, and means `merge`: the steps it does not name
///   stay, and `todos` may be left out.
/// - `status` and `priority` must be one of [`TODO_STATUSES`] and
///   [`TODO_PRIORITIES`]; `blocked_reason` goes only with `blocked`. An id may
///   appear once per call.
pub fn apply_todo_write(
    current: &[TodoItem],
    args: &serde_json::Value,
) -> Result<Vec<TodoItem>, String> {
    let remove = todo_ids_to_remove(args)?;
    let no_items = Vec::new();
    let items = match args.get("todos") {
        Some(serde_json::Value::Array(items)) => items,
        None | Some(serde_json::Value::Null) if remove.is_some() => &no_items,
        _ => return Err("error: missing 'todos' array argument".to_string()),
    };
    let merge = remove.is_some() || args.get("merge").and_then(|m| m.as_bool()).unwrap_or(false);
    let field = |item: &serde_json::Value, key: &str| -> Result<Option<String>, String> {
        match item.get(key) {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(serde_json::Value::String(text)) => Ok(Some(text.trim().to_string())),
            Some(_) => Err(format!("error: todo '{key}' must be a string")),
        }
    };
    let fresh_id = |used: &mut std::collections::HashSet<String>| {
        let id = (1..)
            .map(|n| format!("t{n}"))
            .find(|id| !used.contains(id))
            .expect("an unused id");
        used.insert(id.clone());
        id
    };
    let mut used: std::collections::HashSet<String> = current
        .iter()
        .filter(|todo| !todo.id.is_empty())
        .map(|todo| todo.id.clone())
        .collect();
    // A plan from before ids existed gets them first, in order.
    let current: Vec<TodoItem> = current
        .iter()
        .cloned()
        .map(|mut todo| {
            if todo.id.is_empty() {
                todo.id = fresh_id(&mut used);
            }
            todo
        })
        .collect();
    let remove = remove.unwrap_or_default();
    if let Some(id) = remove
        .iter()
        .find(|id| !current.iter().any(|todo| &todo.id == *id))
    {
        return Err(format!("error: no todo with id '{id}' to remove"));
    }
    let current: Vec<TodoItem> = current
        .into_iter()
        .filter(|todo| !remove.contains(&todo.id))
        .collect();
    let current = current.as_slice();
    // Ids the call names are taken before any is handed out.
    used.extend(
        items
            .iter()
            .filter_map(|item| item.get("id")?.as_str())
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty()),
    );
    let mut seen = std::collections::HashSet::new();
    let mut next = if merge {
        current.to_vec()
    } else {
        Vec::with_capacity(items.len())
    };
    for item in items {
        let id = field(item, "id")?.filter(|id| !id.is_empty());
        if let Some(id) = &id
            && !seen.insert(id.clone())
        {
            return Err(format!("error: todo id '{id}' appears more than once"));
        }
        let content = field(item, "content")?.filter(|c| !c.is_empty());
        let status = field(item, "status")?;
        if let Some(status) = &status
            && !TODO_STATUSES.contains(&status.as_str())
        {
            return Err(format!(
                "error: todo status '{status}' is not one of {}",
                TODO_STATUSES.join(", ")
            ));
        }
        let priority = field(item, "priority")?;
        if let Some(priority) = &priority
            && !TODO_PRIORITIES.contains(&priority.as_str())
        {
            return Err(format!(
                "error: todo priority '{priority}' is not one of {}",
                TODO_PRIORITIES.join(", ")
            ));
        }
        let blocked_reason = field(item, "blocked_reason")?.filter(|r| !r.is_empty());

        let existing = if merge {
            id.as_ref()
                .and_then(|id| next.iter().position(|todo| &todo.id == id))
        } else {
            None
        };
        if merge && id.is_some() && existing.is_none() {
            return Err(format!(
                "error: no todo with id '{}' to update; omit the id to add a step",
                id.unwrap_or_default()
            ));
        }
        let todo = if let Some(index) = existing {
            let todo = &mut next[index];
            if let Some(content) = content {
                todo.content = content;
            }
            if let Some(status) = status {
                todo.status = status;
            }
            if let Some(priority) = priority {
                todo.priority = priority;
            }
            if blocked_reason.is_some() {
                todo.blocked_reason = blocked_reason;
            }
            todo
        } else {
            let Some(content) = content else {
                return Err("error: each new todo needs a non-empty 'content'".to_string());
            };
            let id = match id {
                Some(id) => {
                    used.insert(id.clone());
                    id
                }
                None => match current
                    .iter()
                    .find(|todo| todo.content == content && !seen.contains(&todo.id))
                {
                    Some(todo) => {
                        seen.insert(todo.id.clone());
                        todo.id.clone()
                    }
                    None => fresh_id(&mut used),
                },
            };
            next.push(TodoItem {
                id,
                content,
                status: status.unwrap_or_else(|| "pending".to_string()),
                priority: priority.unwrap_or_else(|| "medium".to_string()),
                blocked_reason,
            });
            next.last_mut().expect("just pushed")
        };
        if todo.status != "blocked" {
            if todo.blocked_reason.is_some() && existing.is_none() {
                return Err("error: 'blocked_reason' goes only with status 'blocked'".to_string());
            }
            todo.blocked_reason = None;
        }
    }
    Ok(next)
}

#[derive(Debug, Clone, PartialEq)]
pub struct McpEditState {
    pub is_add: bool,
    pub edit_index: Option<usize>,
    pub name_input: String,
    pub command_input: String,
    pub args_input: String,
    pub active_field: usize, // 0 = Name, 1 = Command, 2 = Args
    pub cursor_pos: usize,
}

impl McpEditState {
    pub fn active_buf_and_pos_mut(&mut self) -> (&mut String, &mut usize) {
        match self.active_field {
            0 => (&mut self.name_input, &mut self.cursor_pos),
            1 => (&mut self.command_input, &mut self.cursor_pos),
            _ => (&mut self.args_input, &mut self.cursor_pos),
        }
    }

    pub fn set_active_field(&mut self, field: usize) {
        self.active_field = field % 3;
        let (buf, pos) = self.active_buf_and_pos_mut();
        *pos = buf.len();
    }

    /// Apply one of the shared editing operations to the active field. The
    /// fields hold one line each, so vertical motions do nothing here.
    pub fn edit(&mut self, edit: crate::app::text_edit::TextEdit<'_>) {
        let (text, cursor) = self.active_buf_and_pos_mut();
        crate::app::text_edit::apply(text, cursor, edit);
    }

    /// Insert pasted or typed text, flattened to the field's single line.
    pub fn insert_str(&mut self, text: &str) {
        let text = crate::app::text_edit::single_line(text);
        self.edit(crate::app::text_edit::TextEdit::Insert(&text));
    }
}

/// Identity of the static prompt artifacts: they only depend on these inputs
/// plus the MCP tool generation. When any differs, the cache rebuilds.
#[derive(Clone, PartialEq)]
struct PromptCacheKey {
    include_agent_tools: bool,
    protocol: crate::config::ToolProtocol,
    agent_mode: crate::config::AgentMode,
    mcp_generation: u64,
}

/// Pre-computed static system prompt.
///
/// The prompt is otherwise rebuilt on every completion turn even though it only
/// changes when the protocol, agent mode, or MCP tool set changes. This caches
/// it and rebuilds lazily only when [`PromptCacheKey`] moves. Native schemas are
/// selected per request from the current conversation and explicit schema policy.
/// MCP names selected during a request are pinned for the rest of the session
/// so the `tools` block — and therefore the cached prompt prefix — stays
/// byte-identical across rounds and turns unless the user asks for more. (#1591)
#[derive(Clone, Debug)]
pub(crate) struct NativeToolSchemaSnapshot {
    pub(crate) generation: u64,
    pub(crate) policy: crate::tools::ToolSchemaPolicy,
    pub(crate) session_id: String,
    pub(crate) turn_user_message_count: usize,
    pub(crate) selection_revision: u64,
    pub(crate) sticky_names: Vec<String>,
    /// Tools this session asked for or used, kept across compactions.
    pub(crate) anchors: crate::tools::McpSessionAnchors,
}

/// Number of real user turns in the projected request. The runtime context tail
/// and harness notices are projected as `user` messages and come and go between
/// rounds of the same turn, so they must not be mistaken for a new turn. (#1591)
fn turn_user_message_count(messages: &[serde_json::Value]) -> usize {
    messages
        .iter()
        .filter(|message| crate::network::messages::is_user_turn_boundary(message))
        .count()
}

/// The part of a schema policy that decides which MCP tools may be offered.
/// The session-title tool is a built-in that the preflight projection carries
/// and the provider request does not, so keying the pin on it dropped the
/// pinned menu between the two on every round.
fn mcp_pin_policy(mut policy: crate::tools::ToolSchemaPolicy) -> crate::tools::ToolSchemaPolicy {
    policy.include_session_title_tool = false;
    policy
}

#[derive(Default)]
pub struct PromptCache {
    key: Option<PromptCacheKey>,
    system_prompt: String,
    skill_metadata: Option<Arc<Vec<crate::skills::SkillMetadata>>>,
    skill_metadata_generation: u64,
    mcp_selection_session_id: Option<String>,
    /// One pinned MCP menu per schema policy. The main loop, the recap and the
    /// prompt improver each request tools under their own policy through this
    /// cache; with a single slot every side request cleared the main loop's
    /// pin, so its menu was re-scored on the next request after each of them.
    mcp_pins: Vec<McpPin>,
}

/// The MCP names pinned for requests made under one schema policy. The schema
/// selector seats them ahead of everything but explicit requests and the
/// newest user message, so a growing transcript or a server registering
/// mid-turn cannot reshuffle a full budget. Dropped only when the session
/// changes — never on a new turn or on `bump_mcp_generation`, which fires for
/// every lazily started server. (#1591)
struct McpPin {
    policy: crate::tools::ToolSchemaPolicy,
    user_count: usize,
    names: Vec<String>,
    /// Invalidates schema computations that started from an older snapshot,
    /// including concurrent requests with the same session inputs.
    revision: u64,
    /// What the user named and what the model called during the session.
    /// Unlike the transcript, a compaction does not archive it, so the tools
    /// a task depends on keep their seats afterwards (#2576).
    anchors: crate::tools::McpSessionAnchors,
}

impl PromptCache {
    fn ensure(
        &mut self,
        include_agent_tools: bool,
        protocol: crate::config::ToolProtocol,
        agent_mode: crate::config::AgentMode,
    ) {
        let key = PromptCacheKey {
            include_agent_tools,
            protocol,
            agent_mode,
            mcp_generation: crate::mcp::mcp_generation(),
        };
        if self.key.as_ref() != Some(&key) {
            self.system_prompt =
                crate::tools::tool_system_prompt(include_agent_tools, protocol, agent_mode);
            self.key = Some(key);
        }
    }

    /// The cached static system prompt for these inputs, rebuilding if stale.
    pub fn system_prompt(
        &mut self,
        include_agent_tools: bool,
        protocol: crate::config::ToolProtocol,
        agent_mode: crate::config::AgentMode,
    ) -> &str {
        self.ensure(include_agent_tools, protocol, agent_mode);
        &self.system_prompt
    }

    pub(crate) fn skill_metadata(&mut self) -> Arc<Vec<crate::skills::SkillMetadata>> {
        // Capture before discovery so a concurrent live catalog read during
        // this scan leaves the cache stale and forces a refresh next time.
        let generation = crate::skills::skill_catalog_generation();
        if self.skill_metadata.is_none() || self.skill_metadata_generation != generation {
            self.skill_metadata = Some(Arc::new(crate::skills::discover_skills()));
            self.skill_metadata_generation = generation;
        }
        Arc::clone(
            self.skill_metadata
                .as_ref()
                .expect("skill metadata was initialized"),
        )
    }

    pub(crate) fn native_tool_schema_snapshot(
        &mut self,
        policy: crate::tools::ToolSchemaPolicy,
        messages: &[serde_json::Value],
        session_id: &str,
    ) -> NativeToolSchemaSnapshot {
        let generation = crate::mcp::mcp_generation();
        let turn_user_message_count = turn_user_message_count(messages);
        // `mcp_generation` is deliberately absent: a lazily started server bumps
        // it, and dropping the pin there is what made `selected_names` disjoint
        // between consecutive rounds of one turn. (#1591)
        let pin_policy = mcp_pin_policy(policy);
        if self.mcp_selection_session_id.as_deref() != Some(session_id) {
            self.mcp_pins.clear();
            self.mcp_selection_session_id = Some(session_id.to_string());
        }
        // A new user turn keeps the pin as well. Releasing it re-scored the
        // menu from the whole transcript, so the `tools` block differed on the
        // first request of every turn and the provider's cached prefix was
        // rewritten each time. The selector admits what the new message asks
        // for ahead of the pinned names instead.
        let index = match self
            .mcp_pins
            .iter()
            .position(|pin| pin.policy == pin_policy)
        {
            Some(index) => index,
            None => {
                self.mcp_pins.push(McpPin {
                    policy: pin_policy,
                    user_count: 0,
                    names: Vec::new(),
                    revision: 0,
                    anchors: Default::default(),
                });
                self.mcp_pins.len() - 1
            }
        };
        let pin = &mut self.mcp_pins[index];
        pin.user_count = turn_user_message_count;
        pin.revision = pin.revision.wrapping_add(1);

        NativeToolSchemaSnapshot {
            generation,
            policy,
            session_id: session_id.to_string(),
            turn_user_message_count,
            selection_revision: pin.revision,
            sticky_names: pin.names.clone(),
            anchors: pin.anchors.clone(),
        }
    }

    pub(crate) fn commit_native_tool_schema_selection(
        &mut self,
        snapshot: &NativeToolSchemaSnapshot,
        stats: &crate::tools::McpSchemaSelectionStats,
    ) -> bool {
        // Anchors record facts about the session (what was asked for, what was
        // called), so they are kept even when the menu itself is stale.
        if self.mcp_selection_session_id.as_deref() == Some(snapshot.session_id.as_str()) {
            let pin_policy = mcp_pin_policy(snapshot.policy);
            if let Some(pin) = self
                .mcp_pins
                .iter_mut()
                .find(|pin| pin.policy == pin_policy)
            {
                pin.anchors.absorb(stats);
            }
        }
        let selected_names = stats.selected_names.as_slice();
        // Only a catalog change while this selection was being computed makes it
        // stale. Comparing against the generation recorded when the turn began
        // rejected every commit after the first lazy server start, so the menu
        // was never pinned and was re-scored on each round. (#1796)
        if crate::mcp::mcp_generation() != snapshot.generation
            || self.mcp_selection_session_id.as_deref() != Some(snapshot.session_id.as_str())
        {
            return false;
        }
        let pin_policy = mcp_pin_policy(snapshot.policy);
        let Some(pin) = self.mcp_pins.iter_mut().find(|pin| {
            pin.policy == pin_policy
                && pin.user_count == snapshot.turn_user_message_count
                && pin.revision == snapshot.selection_revision
        }) else {
            return false;
        };
        pin.names = selected_names.to_vec();
        true
    }

    #[cfg(test)]
    fn pinned_names(&self, policy: crate::tools::ToolSchemaPolicy) -> &[String] {
        let policy = mcp_pin_policy(policy);
        self.mcp_pins
            .iter()
            .find(|pin| pin.policy == policy)
            .map_or(&[], |pin| pin.names.as_slice())
    }
}

/// What the pointer is currently over. Only clickable things get a variant, so
/// comparing the previous and current target tells the event loop whether a
/// pointer move actually changed anything worth redrawing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum HoverTarget {
    #[default]
    None,
    /// The jump-to-latest pill.
    ScrollPill,
    /// A code block's `[Copy]` badge, at this screen row.
    CopyBadge(u16),
}

/// Presentation-only state for a tool invocation that has not produced its
/// final history message yet. The provider payload and persisted history keep
/// using [`ToolCallRef`] and [`ToolResultRecord`]; this projection exists so
/// the TUI can update one live activity item instead of appending protocol
/// fragments to the transcript.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveToolOutputChunk {
    pub stderr: bool,
    pub text: String,
}

/// How a live call ended. Its row stays in the live block with this state
/// until the batch it belongs to is committed to history, so the row never
/// disappears between finishing and being recorded.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LiveToolFinish {
    pub success: bool,
    /// How long the call ran.
    pub elapsed: std::time::Duration,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveToolCall {
    pub key: String,
    pub provider_call_id: Option<String>,
    pub tool_name: String,
    pub action: String,
    pub target: String,
    /// What the model said the call does (its `summary` argument).
    pub summary: Option<String>,
    /// Command working directory supplied to execution, if available.
    pub cwd: Option<String>,
    pub execution_started: bool,
    /// Set once the call has ended but its result is not in history yet.
    pub finished: Option<LiveToolFinish>,
    pub output: std::collections::VecDeque<LiveToolOutputChunk>,
    pub omitted_output_bytes: usize,
    pub started_at: std::time::Instant,
}

#[cfg(test)]
mod prompt_cache_snapshot_tests {
    use super::PromptCache;
    use crate::tools::ToolSchemaPolicy;
    use serde_json::json;

    /// `mcp_generation` is process-global, so these tests must not run
    /// concurrently: a bump from one would make another's commit look stale.
    static GENERATION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn selection(names: &[String]) -> crate::tools::McpSchemaSelectionStats {
        crate::tools::McpSchemaSelectionStats {
            selected_names: names.to_vec(),
            ..Default::default()
        }
    }

    fn messages(user_count: usize) -> Vec<serde_json::Value> {
        (0..user_count)
            .map(|index| json!({"role": "user", "content": format!("prompt {index}")}))
            .collect()
    }

    #[test]
    fn stale_session_snapshot_cannot_overwrite_newer_selection() {
        let _guard = GENERATION_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut cache = PromptCache::default();
        let policy = ToolSchemaPolicy::root(false);
        let old = cache.native_tool_schema_snapshot(policy, &messages(1), "old-session");
        let new = cache.native_tool_schema_snapshot(policy, &messages(1), "new-session");

        assert!(
            !cache.commit_native_tool_schema_selection(&old, &selection(&["old-tool".to_string()]))
        );
        assert!(
            cache.commit_native_tool_schema_selection(&new, &selection(&["new-tool".to_string()]))
        );
        assert_eq!(cache.pinned_names(policy), ["new-tool"]);
    }

    #[test]
    fn stale_generation_snapshot_cannot_overwrite_selection() {
        let _guard = GENERATION_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut cache = PromptCache::default();
        let policy = ToolSchemaPolicy::root(false);
        let snapshot = cache.native_tool_schema_snapshot(policy, &messages(1), "session");
        crate::mcp::bump_mcp_generation();

        assert!(!cache.commit_native_tool_schema_selection(
            &snapshot,
            &selection(&["stale-tool".to_string()])
        ));
        assert!(cache.pinned_names(policy).is_empty());
    }

    #[test]
    fn a_lazily_started_server_keeps_the_pinned_menu() {
        let _guard = GENERATION_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut cache = PromptCache::default();
        let policy = ToolSchemaPolicy::root(false);
        let pinned = ["alpha_read", "alpha_write", "alpha_list", "alpha_search"]
            .map(str::to_string)
            .to_vec();
        let first = cache.native_tool_schema_snapshot(policy, &messages(1), "session");
        assert!(cache.commit_native_tool_schema_selection(&first, &selection(&pinned)));

        // Servers keep finishing their lazy startup mid-turn, and each one bumps
        // the generation. `available` grew 118 → 268 → 337 → 485 that way.
        crate::mcp::bump_mcp_generation();
        let mut transcript = messages(1);
        transcript.push(json!({"role": "assistant", "content": "still working"}));
        let after = cache.native_tool_schema_snapshot(policy, &transcript, "session");

        // Dropping the pin here is what made consecutive rounds of one turn
        // select disjoint name sets and invalidated the cached prefix. (#1591)
        assert_eq!(after.sticky_names, pinned);

        // The menu chosen after that startup must still be pinned for the next
        // round, or every later round re-scores it from the transcript. (#1796)
        let repinned = ["alpha_read", "beta_read"].map(str::to_string).to_vec();
        assert!(cache.commit_native_tool_schema_selection(&after, &selection(&repinned)));
        let next = cache.native_tool_schema_snapshot(policy, &transcript, "session");
        assert_eq!(next.sticky_names, repinned);
    }

    #[test]
    fn session_title_tool_does_not_release_the_pin() {
        let _guard = GENERATION_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut cache = PromptCache::default();
        // The preflight projection offers the session-title tool and the
        // provider request does not; both select from the same MCP menu.
        let preflight = ToolSchemaPolicy::root(false).with_session_title_tool();
        let request = ToolSchemaPolicy::root(false);
        let pinned = vec!["alpha_read".to_string()];

        let first = cache.native_tool_schema_snapshot(preflight, &messages(1), "session");
        assert!(cache.commit_native_tool_schema_selection(&first, &selection(&pinned)));
        let sent = cache.native_tool_schema_snapshot(request, &messages(1), "session");
        assert_eq!(sent.sticky_names, pinned);
        assert!(cache.commit_native_tool_schema_selection(&sent, &selection(&pinned)));
        let next_round = cache.native_tool_schema_snapshot(preflight, &messages(1), "session");
        assert_eq!(next_round.sticky_names, pinned);
    }

    #[test]
    fn a_side_request_under_another_policy_leaves_the_main_pin_alone() {
        let _guard = GENERATION_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut cache = PromptCache::default();
        // The main loop offers agent tools; the recap and the prompt improver
        // ask for schemas without them, between and during its turns.
        let main = ToolSchemaPolicy::root(true);
        let side = ToolSchemaPolicy::root(false);
        let pinned = vec!["alpha_read".to_string()];
        let first = cache.native_tool_schema_snapshot(main, &messages(1), "session");
        assert!(cache.commit_native_tool_schema_selection(&first, &selection(&pinned)));

        let in_flight = cache.native_tool_schema_snapshot(main, &messages(1), "session");
        let recap = cache.native_tool_schema_snapshot(side, &messages(1), "session");
        assert!(recap.sticky_names.is_empty());
        assert!(
            cache.commit_native_tool_schema_selection(
                &recap,
                &selection(&["beta_read".to_string()])
            )
        );

        // The side request neither took the main pin nor made a main request
        // that was already being prepared stale.
        assert!(cache.commit_native_tool_schema_selection(&in_flight, &selection(&pinned)));
        let next = cache.native_tool_schema_snapshot(main, &messages(2), "session");
        assert_eq!(next.sticky_names, pinned);
        let recap = cache.native_tool_schema_snapshot(side, &messages(2), "session");
        assert_eq!(recap.sticky_names, ["beta_read"]);
    }

    #[test]
    fn a_new_user_turn_keeps_the_pin() {
        let _guard = GENERATION_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut cache = PromptCache::default();
        let policy = ToolSchemaPolicy::root(false);
        let first = cache.native_tool_schema_snapshot(policy, &messages(1), "session");
        assert!(
            cache.commit_native_tool_schema_selection(
                &first,
                &selection(&["alpha_read".to_string()])
            )
        );

        // The runtime context tail and harness notices are projected as `user`
        // messages and appear or disappear between rounds. (#1591)
        let mut with_tail = messages(1);
        with_tail.push(json!({"role": "user", "content": "<rustcode_runtime_notice provenance=\"lifecycle\">\n[Tool call rejected]\n</rustcode_runtime_notice>"}));
        with_tail.push(json!({"role": "user", "content": "<rustcode_context>\n# Runtime"}));
        let round = cache.native_tool_schema_snapshot(policy, &with_tail, "session");
        assert_eq!(round.turn_user_message_count, 1);
        assert_eq!(round.sticky_names, ["alpha_read"]);

        // Releasing the pin here rewrote the cached `tools` block on the first
        // request of every turn.
        let next = cache.native_tool_schema_snapshot(policy, &messages(2), "session");
        assert_eq!(next.sticky_names, ["alpha_read"]);

        let other = cache.native_tool_schema_snapshot(policy, &messages(2), "other-session");
        assert!(other.sticky_names.is_empty());
    }

    // Regression (#2576): the tools a session asked for or called must
    // outlive the compaction that archives the messages showing it.
    #[test]
    fn requested_and_used_tools_stay_anchored_for_the_session() {
        let _guard = GENERATION_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let mut cache = PromptCache::default();
        let policy = ToolSchemaPolicy::root(false);
        let first = cache.native_tool_schema_snapshot(policy, &messages(3), "session");
        let mut stats = selection(&["rcon_command".to_string(), "upload-file".to_string()]);
        stats
            .admitted_by
            .insert("requested", vec!["upload-file".to_string()]);
        stats
            .admitted_by
            .insert("previously_used", vec!["rcon_command".to_string()]);
        assert!(cache.commit_native_tool_schema_selection(&first, &stats));

        // A compaction left one user message.
        let after = cache.native_tool_schema_snapshot(policy, &messages(1), "session");
        assert_eq!(after.anchors.requested, ["upload-file"]);
        assert_eq!(after.anchors.used, ["rcon_command"]);

        let other = cache.native_tool_schema_snapshot(policy, &messages(1), "other-session");
        assert!(other.anchors.is_empty());
    }
}

pub(in crate::app::state) const MAX_LIVE_TOOL_OUTPUT_BYTES: usize = 32 * 1024;

impl LiveToolCall {
    pub fn new(
        key: impl Into<String>,
        provider_call_id: Option<String>,
        tool_name: impl Into<String>,
        action: impl Into<String>,
        target: impl Into<String>,
    ) -> Self {
        Self {
            key: key.into(),
            provider_call_id,
            tool_name: tool_name.into(),
            action: action.into(),
            target: target.into(),
            summary: None,
            cwd: None,
            execution_started: true,
            finished: None,
            output: std::collections::VecDeque::new(),
            omitted_output_bytes: 0,
            started_at: std::time::Instant::now(),
        }
    }
}

#[cfg(test)]
mod todo_tests {
    use super::{TodoItem, apply_todo_write};
    use serde_json::json;

    fn plan(todos: &[TodoItem]) -> Vec<(String, String, String)> {
        todos
            .iter()
            .map(|t| (t.id.clone(), t.content.clone(), t.status.clone()))
            .collect()
    }

    #[test]
    fn a_new_plan_gets_ids_and_defaults() {
        let todos = apply_todo_write(
            &[],
            &json!({"todos": [{"content": "A"}, {"content": "B", "status": "in_progress"}]}),
        )
        .unwrap();
        assert_eq!(
            plan(&todos),
            [
                ("t1".into(), "A".into(), "pending".into()),
                ("t2".into(), "B".into(), "in_progress".into())
            ]
        );
        assert_eq!(todos[0].priority, "medium");
    }

    #[test]
    fn rewriting_the_list_keeps_ids_by_content_and_never_reuses_them() {
        let first =
            apply_todo_write(&[], &json!({"todos": [{"content": "A"}, {"content": "B"}]})).unwrap();
        let second = apply_todo_write(
            &first,
            &json!({"todos": [
                {"content": "B", "status": "completed"}, {"content": "C"}
            ]}),
        )
        .unwrap();
        assert_eq!(
            plan(&second),
            [
                ("t2".into(), "B".into(), "completed".into()),
                ("t3".into(), "C".into(), "pending".into())
            ]
        );
    }

    #[test]
    fn merge_updates_only_the_named_step() {
        let todos =
            apply_todo_write(&[], &json!({"todos": [{"content": "A"}, {"content": "B"}]})).unwrap();
        let merged = apply_todo_write(&todos, &json!({"merge": true, "todos": [
            {"id": "t2", "status": "blocked", "blocked_reason": "needs a token"}, {"content": "C"}
        ]}))
        .unwrap();
        assert_eq!(
            plan(&merged),
            [
                ("t1".into(), "A".into(), "pending".into()),
                ("t2".into(), "B".into(), "blocked".into()),
                ("t3".into(), "C".into(), "pending".into())
            ]
        );
        assert_eq!(merged[1].blocked_reason.as_deref(), Some("needs a token"));
        // Unblocking drops the reason; repeating the same update changes nothing.
        let unblocked = apply_todo_write(
            &merged,
            &json!({"merge": true, "todos": [{"id": "t2", "status": "in_progress"}]}),
        )
        .unwrap();
        assert_eq!(unblocked[1].blocked_reason, None);
        let again = apply_todo_write(
            &unblocked,
            &json!({"merge": true, "todos": [{"id": "t2", "status": "in_progress"}]}),
        )
        .unwrap();
        assert_eq!(again, unblocked);
    }

    #[test]
    fn a_named_id_is_never_handed_to_another_step() {
        let todos = apply_todo_write(
            &[],
            &json!({"todos": [{"content": "A"}, {"id": "t1", "content": "B"}]}),
        )
        .unwrap();
        assert_eq!(plan(&todos)[0].0, "t2");
        assert_eq!(plan(&todos)[1].0, "t1");
    }

    #[test]
    fn remove_drops_the_named_steps_and_keeps_the_rest() {
        let todos =
            apply_todo_write(&[], &json!({"todos": [{"content": "A"}, {"content": "B"}]})).unwrap();
        let left = apply_todo_write(&todos, &json!({"remove": ["t1"]})).unwrap();
        assert_eq!(left, vec![todos[1].clone()]);
        let both = apply_todo_write(
            &todos,
            &json!({"remove": ["t1"], "todos": [{"id": "t2", "status": "completed"}]}),
        )
        .unwrap();
        assert_eq!(both.len(), 1);
        assert_eq!(both[0].status, "completed");
        for args in [
            json!({"remove": ["t9"]}),
            json!({"remove": "t1"}),
            json!({"remove": [1]}),
            json!({}),
        ] {
            assert!(apply_todo_write(&todos, &args).is_err(), "{args}");
        }
    }

    #[test]
    fn invalid_calls_are_refused() {
        let todos = apply_todo_write(&[], &json!({"todos": [{"content": "A"}]})).unwrap();
        for args in [
            json!({}),
            json!({"todos": [{"content": "A", "status": "done"}]}),
            json!({"todos": [{"content": "A", "priority": "urgent"}]}),
            json!({"todos": [{"content": ""}]}),
            json!({"todos": [{"id": "x", "content": "A"}, {"id": "x", "content": "B"}]}),
            json!({"todos": [{"content": "A", "blocked_reason": "why"}]}),
            json!({"todos": [{"content": 3}]}),
            json!({"merge": true, "todos": [{"id": "t9", "status": "completed"}]}),
        ] {
            assert!(apply_todo_write(&todos, &args).is_err(), "{args}");
        }
    }

    #[test]
    fn an_old_payload_and_an_old_plan_still_work() {
        let old: TodoItem = serde_json::from_value(
            json!({"content": "A", "status": "pending", "priority": "high"}),
        )
        .unwrap();
        assert_eq!(old.id, "");
        let merged =
            apply_todo_write(&[old], &json!({"merge": true, "todos": [{"content": "B"}]})).unwrap();
        assert_eq!(plan(&merged)[0].0, "t1");
        assert_eq!(plan(&merged)[1].0, "t2");
    }
}
