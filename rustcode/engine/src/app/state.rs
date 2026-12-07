use std::sync::Arc;

use super::geometry::UiRect;

mod composer;
mod live_tools;
mod model_config;
#[path = "state/models.rs"]
mod models;
mod turn;
mod ui;
pub use models::*;

pub struct StallRecovery {
    pub reset_orchestrator: bool,
    /// The queue still holds prompts: recovery must preserve them (the spawn
    /// loop restarts them) instead of telling the user to reissue.
    pub queue_preserved: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToolConfirmationResponse {
    Approve,
    ApproveAndRemember(String),
    ForbidAndRemember(String),
    Deny,
}

/// A per-call tool approval asked of a frontend out of band, for calls that
/// do not run under a turn policy (a subagent's tools). `title` names the
/// caller, for example `agent-1 · read_file`.
pub struct ExternalApprovalRequest {
    pub call: crate::tools::ToolCall,
    pub title: String,
}

/// Asks the frontend that owns the session to approve one tool call. Set by
/// hosts that cannot show the terminal's approval modal (ACP clients such as
/// the macOS app); without it a subagent's approval waited on a modal that
/// nobody saw, and the child stayed `running` forever (#2558).
#[derive(Clone)]
pub struct ExternalToolApprover(
    pub  Arc<
        dyn Fn(
                ExternalApprovalRequest,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = ToolConfirmationResponse> + Send>,
            > + Send
            + Sync,
    >,
);

/// A single-flight claim for the queue orchestrator.  The session and
/// generation are both part of the claim so a task that is unwinding after a
/// cancellation or session switch cannot release a newer orchestrator.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrchestratorLease {
    pub session_id: String,
    pub(crate) generation: u64,
}

/// Stall watchdog timeout (issue #1226). The provider stream idle timeout
/// (120s) already bounds supplier silence, so a longer active-state silence
/// means our own machinery died, not the provider.
pub(crate) const STALL_WATCHDOG_TIMEOUT_SECS: u64 = 5 * 60;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingSteer {
    pub session_id: String,
    pub text: String,
    pub origin: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum DraftSubmitMode {
    #[default]
    Steer,
    Queue,
}

pub struct AppState {
    pub input_buffer: String,
    /// Deadline through which a second Ctrl+C confirms application exit.
    pub ctrl_c_exit_deadline: Option<std::time::Instant>,
    pub history: History,
    /// First history index shown in the TUI. The full history remains available
    /// to the model; `/clear` advances this boundary without deleting messages.
    pub history_display_start: usize,
    pub current_response: Arc<String>,
    /// Monotonic content revision used by snapshot delta consumers.
    pub(crate) current_response_revision: u64,
    /// Revision of the most recent clear or replacement, if any.
    pub(crate) current_response_last_rewrite_revision: u64,
    pub current_token_usage: Option<TokenUsage>,
    /// What the last request spent outside the stored history (system
    /// prompt, tool schemas, context tail), so compaction can start before
    /// the next request has to drop messages. In memory only.
    pub(crate) last_request_overhead_tokens: u32,
    /// The last compaction applied to the active history, for the context
    /// modal and `/context` in every frontend. Recorded in the session's
    /// metadata by [`AppState::record_compaction`] and restored on load.
    pub last_compaction: Option<crate::app::CompactionStats>,
    /// A compaction no client has been shown yet. ACP takes it to put a
    /// compaction card in the chat.
    pub(crate) pending_compaction_card: Option<crate::app::CompactionStats>,
    /// A compaction under way, or one that failed, no client has been told
    /// about yet. ACP takes it to show "Compacting context…" while the
    /// summarizer runs and the error if it ends without compacting.
    pub(crate) pending_compaction_progress: Option<crate::app::CompactionProgress>,
    /// Why the last summarizer request failed, kept for the failure text of a
    /// compaction that then had nothing else to fall back on.
    pub(crate) compaction_summary_error: Option<String>,
    /// A Fast-tier notice no ACP client has been sent yet (#2608).
    pub(crate) pending_service_tier_notice: Option<String>,
    /// Whether the user was already told that Fast requests are served at
    /// another tier, so the notice shows once per change, not per request.
    pub(crate) service_tier_downgrade_noticed: bool,
    /// Sticky-routing token a ChatGPT-plan response returned for the turn in
    /// progress. Sent back on the turn's later requests so they reach the
    /// backend that holds the prompt cache; cleared when a turn starts.
    pub provider_turn_state: Option<String>,
    /// Provider usage accumulated across the current logical turn's completed
    /// requests. While a request is in flight, the renderer adds its live
    /// `current_token_usage` and marks the result provisional.
    pub current_turn_token_usage: Option<TokenUsage>,
    /// Usage reported by completed provider continuations in the current
    /// response collection; provisional until the runner settles the round.
    pub current_round_token_usage: Option<TokenUsage>,
    /// Input and output estimates for completed provider requests with no
    /// usage footer.
    pub current_round_estimated_input_tokens: u32,
    pub current_round_estimated_output_tokens: u32,
    /// Estimated prompt tokens for the active provider request, if needed.
    pub current_provider_request_prompt_estimate: u32,
    /// The current turn total includes at least one locally estimated request.
    pub current_turn_token_usage_is_estimated: bool,
    pub token_usage_in_flight: bool,
    /// True only while one provider request is streaming inside a runner round.
    pub provider_request_in_flight: bool,
    /// The round of the current turn a provider request belongs to
    /// (`TurnContext::budget::tool_rounds`, zero-based), recorded on the data
    /// store's `provider_requests.round`. Cleared when the turn ends.
    pub provider_request_round: Option<i64>,
    pub current_thought_time_ms: u64,
    pub current_thought_tokens: u32,
    pub current_thought_started_at: Option<std::time::Instant>,
    pub model_quota_remaining: Option<f32>,
    /// Latest subscription quota windows the active provider reported.
    pub provider_rate_limits: Option<crate::provider_auth::ProviderRateLimits>,
    pub pending_queue: Vec<String>,
    /// User instructions submitted during an explicitly steerable active turn.
    /// These remain separate from ordinary follow-up prompts until applied.
    pub pending_steers: Vec<PendingSteer>,
    /// Number of promoted steering prompts at the head of `pending_queue`.
    /// This prefix survives FIFO edits so its segment wakeup can retain context.
    pub(crate) promoted_steer_prefix_count: usize,
    /// Session ID of the regular interactive turn currently allowed to accept
    /// steering input. Other kinds of active work leave this unset.
    pub active_turn_steerable_session: Option<String>,
    pub draft_submit_mode: DraftSubmitMode,
    /// Background task IDs whose terminal completion has already been queued.
    /// This makes completion notifications idempotent across callback races.
    pub background_wakeup_ids: std::collections::BTreeSet<String>,
    /// Completed background outputs withheld while a turn is in flight. They
    /// join history at the next turn boundary instead of derailing the
    /// current turn's context mid-stream.
    pub pending_background_outputs: Vec<crate::PendingBackgroundOutput>,
    /// The logical turn state waiting for a background task completion. This
    /// is intentionally kept outside serialized history so an orchestrator
    /// restart can resume the same in-memory task without creating a second
    /// planning or verification ledger.
    pub background_turn_context: Option<Box<crate::network::TurnContext>>,
    /// Valid tool calls the scheduler held back from a model response because
    /// the per-round mutation budget ran out (#1590). They execute in a later
    /// round without another provider request, so the model is never asked to
    /// reissue them. Cleared with the turn that queued them: on a session
    /// switch, on cancellation, and when a turn ends without draining.
    pub deferred_tool_calls: Vec<crate::tools::ToolCall>,
    pub status: AppStatus,
    /// Single-flight guard for the agent loop. `status` transiently reads Idle
    /// in windows where an orchestrator is still alive, so gating spawns on it
    /// let a background wakeup (or the event-loop drainer) start a *second*
    /// concurrent orchestrator — two turns streaming the same history produced
    /// duplicate assistant messages. Spawns gate on this instead.
    pub orchestrator_running: bool,
    pub(crate) orchestrator_generation: u64,
    pub(crate) orchestrator_owner: Option<OrchestratorLease>,
    /// Identity of the prompt the orchestrator is running now. Set when the
    /// prompt is dequeued and cleared when that turn ends, so a cancel that
    /// names an earlier turn cannot stop this one.
    pub active_turn_id: Option<String>,
    pub(crate) active_turn_timing: Option<TurnTiming>,
    pub(crate) current_user_wait_started_at: Option<std::time::Instant>,
    /// Time at which the app most recently entered an eligible idle state.
    /// Unlike user activity, this cannot be stale from before a turn ran.
    pub(crate) idle_since: std::time::Instant,
    /// Whether the latest logical turn completed with a model-facing final
    /// response. Tool-only, interrupted, and failed turns must not trigger an
    /// automatic presentation recap.
    pub(crate) last_turn_had_model_final_response: bool,
    /// Prevents manual and automatic summaries from running concurrently.
    pub summary_in_flight: bool,
    pub(crate) recap_request_id: Option<String>,
    pub(crate) last_recapped_turn_count: Option<usize>,
    pub(crate) recap_retry_after: Option<std::time::Instant>,
    pub(crate) recap_failed_turn_count: Option<usize>,
    /// Count of conversational messages at which the last summary completed.
    /// A changed conversation is required before the idle timer can summarize again.
    pub(crate) last_summary_history_len: Option<usize>,
    pub cursor_position: usize,
    /// Anchor byte offset for composer text selection (#1493). When `Some`,
    /// the selected range is `anchor..cursor_position` (ordered). `None`
    /// means no composer selection.
    pub composer_selection_anchor: Option<usize>,
    /// True while a left-button drag inside the composer is extending the
    /// selection. Prevents drag/up events from reaching transcript selection.
    pub composer_selecting: bool,

    pub suggestion_cycle: crate::app::suggestion::SuggestionCycle,
    pub response_time: Option<std::time::Duration>,
    pub last_turn_performance: Option<crate::benchmark::TurnPerformance>,
    pub history_index: Option<usize>,
    pub temp_input: String,
    /// Every input the user submitted this run, oldest first — both plain text
    /// and slash commands. Arrow-up/down recalls from this, not from chat
    /// history (commands never become chat messages, and generated user blobs
    /// like /goal's "Goal: ..." text aren't typed input).
    pub input_history: Vec<String>,

    pub api_base_url: String,
    pub model_name: String,
    /// Probed function-calling support, keyed by endpoint URL. Populated once
    /// per endpoint per run; a negative result is also written back to the
    /// profile so later runs skip the probe.
    pub function_calling_support: std::collections::HashMap<String, bool>,
    /// Successful image analyses keyed by the image bytes' stable hash.
    pub image_analysis_cache: std::collections::HashMap<String, String>,
    /// Profiles whose provider refused image input this session, whatever
    /// their `supports_vision` says (#2281). Their images go through the
    /// image fallback from then on.
    pub image_rejecting_profiles: std::collections::HashSet<String>,
    pub config: crate::config::AppConfig,
    pub cwd_and_branch: String,
    /// Cached workspace path and Git branch used by the composer footer.
    pub(crate) workspace_location: crate::app::workspace::WorkspaceLocationCache,
    /// Active managed or externally supplied workspace; sandbox backends
    /// canonicalize it before use.
    pub workspace_root: Option<std::path::PathBuf>,
    /// Immutable source checkout for this session. Used for execution when no
    /// managed or externally supplied workspace is active.
    source_session_workspace_root: Option<std::path::PathBuf>,
    /// Task/project directory supplied by an external frontend. This is the
    /// default navigation scope; `workspace_root` remains the hard boundary.
    pub task_working_directory: Option<std::path::PathBuf>,

    pub update_check: rustcode_core::update::UpdateState,
    pub show_update_prompt: bool,
    pub update_prompt_index: usize,
    pub dismissed_update_version: Option<rustcode_core::update::Version>,
    pub update_requested: bool,
    /// A `/remote` command waiting for the frontend that owns this session;
    /// only the terminal's event loop can open or close the sharing link.
    pub remote_command: Option<crate::remote::owner::SharingCommand>,

    pub active_suggestion_index: Option<usize>,
    /// Completion token explicitly dismissed with Esc. It remains suppressed
    /// until the token under the cursor changes, matching Codex popup behavior.
    pub dismissed_completion: Option<String>,
    /// Completion the current `active_suggestion_index` was chosen in.
    pub suggestion_identity: Option<String>,
    /// Theme names the terminal frontend offers, for `/theme` completion.
    pub theme_names: Vec<String>,

    pub show_model_picker: bool,
    pub model_picker_index: usize,
    pub modal_picker_index: usize,
    pub model_picker_search: String,
    pub model_picker_search_cursor: usize,

    pub show_theme_picker: bool,
    pub theme_picker_index: usize,
    pub theme_picker_initial: String,

    pub show_command_picker: bool,
    pub command_picker_index: usize,
    pub command_picker_search: String,
    pub command_picker_search_cursor: usize,

    pub show_history_picker: bool,
    pub history_picker_index: usize,
    pub history_picker_sessions: Vec<crate::sessions::SessionMeta>,
    pub history_picker_truncated: bool,
    pub pending_delete_session_idx: Option<usize>,
    pub show_subagent_picker: bool,
    pub subagent_picker_index: usize,
    /// The interactive tasks panel, while it is open.
    pub tasks_panel: Option<crate::controller::TasksPanelState>,
    pub settings_picker: Option<crate::app::SettingsPicker>,
    pub command_panel: Option<crate::app::CommandPanel>,
    command_panel_generation: u64,
    pub show_context_modal: bool,
    pub show_status_modal: bool,
    pub show_stats_modal: bool,
    pub show_session_modal: bool,
    /// Monthly usage captured when the stats panel is opened, so rendering the
    /// panel does not reread the usage file on every frame.
    pub stats_usage_history: std::collections::BTreeMap<String, crate::sessions::MonthlyUsage>,
    pub active_session_id: String,
    /// Whether the current logical turn may set the title of a new session.
    pub session_title_tool_available: bool,
    /// Which `rustcode-viz` widgets the frontend draws natively: 0 none, 1
    /// bar chart, table and tree (#2088), 2 also line chart, stat list and
    /// checklist (#2217). Set once when the frontend creates the session
    /// state, so the system prompt (and its cached prefix) stays the same for
    /// the whole session.
    pub visualization_level: u8,
    /// Whether the frontend runs `rustcode-ui v1` blocks (#2484). Set once
    /// with the session state, like the level above.
    pub smart_ui: SmartUi,
    /// The client's localhost preview, when it advertised one (#2138). Set
    /// once with the session state, so the tool menu and system prompt stay
    /// the same for the whole session. `None` hides `localhost_preview`.
    /// The client that hosts other threads for `message_session` (#2637),
    /// when it advertised one.
    pub secret_asker: Option<crate::orchestration::ask_user::Asker>,
    pub orchestration_client: Option<std::sync::Arc<dyn crate::preview::PreviewClient>>,
    /// The orchestration version that client advertised: 1 offers the M1
    /// tools, 2 adds `read_session`, `start_session` and `fan_out`.
    pub orchestration_version: u8,
    /// No client hosts the orchestration tools, so the engine answers the
    /// reads itself and names the app for the calls that need it (#3422). A
    /// terminal, a headless run and a session owner start this way; an app
    /// that turned the tools off leaves it false, so that setting still hides
    /// them.
    pub local_orchestration: bool,
    pub preview_client: Option<std::sync::Arc<dyn crate::preview::PreviewClient>>,
    /// The client that renders `smart_ui_preview` calls, when Smart UI is on
    /// and the client advertised `_meta.rustcode.smartUi >= 2`. `None` hides
    /// the tool.
    pub smart_ui_client: Option<std::sync::Arc<dyn crate::preview::PreviewClient>>,
    /// Screenshots taken by the current tool batch, attached to the
    /// conversation right after its results.
    pub pending_preview_images: Vec<std::path::PathBuf>,

    pub show_mcp_config: bool,
    pub mcp_picker_index: usize,
    pub mcp_edit_state: Option<McpEditState>,
    /// The `/skills` toggle panel (#2165).
    pub skills_panel: Option<crate::capabilities::SkillsPanel>,

    pub last_copy_text: Option<(String, std::time::Instant)>,
    /// Short-lived UI feedback; never part of the model conversation.
    pub transient_notice: Option<(String, std::time::Instant)>,
    /// Notices replaced before they had been readable, shown next.
    pub transient_notice_queue: std::collections::VecDeque<String>,
    pub generation_start_time: Option<std::time::Instant>,
    /// When the turn in progress started: the user's submission, moved back
    /// by the time earlier runs of the same turn took when the harness
    /// resumed it. Unlike `generation_start_time` it does not restart with
    /// each run, so its elapsed time is the turn's total. Time the turn
    /// waited on the user is taken out of it (`exclude_user_wait`).
    pub current_turn_started_at: Option<std::time::Instant>,
    pub pending_tool_confirmation: Option<Vec<ToolConfirmation>>,
    /// Complete serialized arguments for the pending confirmation actions.
    /// Kept separately from the bounded terminal/UI preview on each action.
    pub pending_approval_details: Option<Vec<String>>,
    /// Controller-issued identity for the currently pending approval batch.
    pub pending_approval_batch_id: Option<String>,
    pub modal_scroll_row: u16,
    /// Selected approval row: 0 = approve, 1 = deny. UI-only state.
    pub tool_confirmation_selected: usize,

    pub tool_confirmation_response: Option<tokio::sync::oneshot::Sender<ToolConfirmationResponse>>,
    /// Out-of-band approver for per-call confirmations; see
    /// [`ExternalToolApprover`].
    pub external_tool_approver: Option<ExternalToolApprover>,
    /// A paired device asks this terminal to share the session it announced
    /// as reachable. Answer with y/n while it is set; the bridge clears it
    /// once the decision is sent.
    pub pending_share_prompt: Option<PendingSharePrompt>,
    /// Decision taken by the terminal's user for the pending share prompt,
    /// picked up by the remote bridge on its next tick.
    pub share_decision: Option<bool>,
    /// How long batch approval prompts were open since the turn last
    /// collected it into its user-wait total (`turn.performance`).
    pub(crate) approval_wait: std::time::Duration,

    /// Active interactive `ask_question` prompt and the channel that delivers the
    /// user's selection back to the awaiting tool call.
    pub pending_question: Option<PendingQuestion>,
    pub question_response: Option<tokio::sync::oneshot::Sender<String>>,
    /// Remaining questions in a chained `ask_question` call (everything after
    /// the active `pending_question`), plus already-answered ones in order.
    /// Empty for the legacy single-question shape.
    pub pending_question_queue: Vec<PendingQuestion>,
    pub pending_question_done: Vec<PendingQuestion>,

    /// The names of user-approved tools currently running in the background.
    /// While this is not empty, the modal overlay stays closed and the user can
    /// keep working normally.
    pub running_tools: Vec<String>,
    /// Tool calls currently being executed, including read/search calls that
    /// finish too quickly to be useful as a name-only `running_tools` status.
    /// This is deliberately not serialized: it is a terminal presentation
    /// projection, not conversation context.
    pub live_tool_calls: Arc<Vec<LiveToolCall>>,
    /// Whether finished live calls stay listed until their batch is recorded.
    pub(crate) retain_finished_live_tool_calls: bool,
    /// Monotonic identity source for presentation-only live tool projections.
    pub live_tool_call_sequence: u64,

    pub stream_tracker: Option<StreamTracker>,
    /// Last sign of life from the turn outside a provider stream: a tool
    /// finished, or the user answered a question or approval. The stall
    /// watchdog reads it so time spent there is not mistaken for a dead turn.
    pub turn_progress_at: Option<std::time::Instant>,

    pub auto_confirm: bool,
    /// Fast mode: ChatGPT-plan requests of this session ask for the
    /// `priority` service tier, as Codex's Fast mode does. Faster, and it
    /// spends plan usage faster. Saved with the session's model (#2582).
    pub fast_mode: bool,

    pub subagent_supervisor: crate::app::SubagentSupervisor,
    pub subagents: Vec<SubAgent>,
    /// Selected conversation context for the subagent picker. `None` keeps
    /// the root conversation active without changing its stored history.
    pub selected_subagent_id: Option<u32>,
    pub delegation_armed: bool,
    /// Set by `/delegate on`: every task in this session may delegate until
    /// `/delegate off` or a new session.
    pub delegation_sticky: bool,
    pub delegation_active: bool,
    pub continuous_mode: bool,
    pub next_subagent_id: u32,

    /// Persistent task plan, written via the `todo_write` agent tool.
    pub todos: Vec<TodoItem>,

    /// File paths the agent has read this session, mapped to the file's mtime at
    /// read time. Surfaced back to the model so it doesn't re-read unchanged files,
    /// and used by the repeat guard to ALLOW re-reads when a file changed on disk.
    pub read_workspace_generation: Option<(std::path::PathBuf, u64)>,
    pub read_file_mtimes: std::collections::HashMap<String, std::time::SystemTime>,

    /// Signatures of recent read-only tool calls, used by the repeat-loop guard
    /// to short-circuit identical re-reads (e.g. viewing the same file twice).
    pub recent_read_calls: std::collections::VecDeque<String>,

    /// Structured facts from recent reads, keyed by the same signature. Content
    /// is retained separately only for small reads, while failure, truncation,
    /// and bounded-output recovery metadata remain available for every entry.
    pub recent_read_outputs: std::collections::HashMap<String, CachedReadOutput>,

    pub scroll_row: u16,
    pub is_scroll_locked_to_bottom: bool,
    pub last_max_scroll: u16,
    /// Wrapped transcript height from the latest conversation render. The UI
    /// uses this to keep the composer close to short conversations.
    pub conversation_content_height: u16,
    pub viewport_height: u16,
    pub mouse_capture_enabled: bool,
    pub agent_mode: crate::config::AgentMode,
    pub chat_area: Option<UiRect>,
    /// Screen rect of the bottom input box. Kept so shutdown can erase the
    /// transient composer without disturbing the transcript above it.
    pub input_text_area: Option<UiRect>,
    pub scroll_to_bottom_btn: Option<UiRect>,
    /// Clickable element the pointer is over, refreshed on every mouse move.
    pub hover: HoverTarget,
    pub selected_text: Option<String>,
    pub sel_start: Option<(u16, u16)>,
    pub sel_end: Option<(u16, u16)>,
    pub selecting: bool,
    /// True when the active selection lives in the input box rather than the
    /// chat. Input has no scroll offset, so highlight/extract use scroll_row 0.
    pub sel_in_input: bool,
    /// Screen rows carrying a code-block `[Copy]` badge, mapped to the block's
    /// text, for click-to-copy hit-testing.
    #[cfg(test)]
    pub code_copy_rows: Vec<(u16, String)>,

    /// Timestamp of the last escape key press (for double-esc detection)
    pub last_escape_time: Option<std::time::Instant>,

    pub raw_cli_mode: bool,
    pub tip_index: usize,

    pub current_terminal_title: Option<String>,
    pub current_terminal_progress: Option<crate::app::activity::TerminalProgress>,
    /// Cached custom session title: the session id it was read for, and the
    /// title found on disk (`None` when that session has no `title.txt`).
    /// Keeps the draw loop from hitting the filesystem on every frame.
    pub session_title_cache: Option<(String, Option<String>)>,
    /// Changes whenever an in-flight title load must be discarded.
    pub session_title_cache_generation: u64,
    /// Set by background tasks that mutate state outside the input path, so the
    /// draw loop knows to render once even though no key was pressed.
    pub redraw_requested: bool,
    /// Monotonic version of render-visible state. A render may publish its
    /// layout metrics only while this remains unchanged.
    pub render_revision: u64,
    /// Requests the terminal loop to clear the entire screen and reset the inline viewport.
    pub clear_screen_requested: bool,

    /// Snapshot of environment context from the first turn, used for delta diffing.
    pub context_snapshot: Option<crate::context::ContextSnapshot>,
    /// Cached static system prompt + tool schema, rebuilt only when the tool
    /// protocol, agent mode, or MCP tool set changes.
    pub prompt_cache: PromptCache,
    pub verbosity: Verbosity,
    /// How far the expand key has opened tool batches at high verbosity.
    pub expanded_thoughts: std::collections::HashSet<usize>,
    /// Folded runs of tool calls opened at low or edits verbosity, by the
    /// history index of each run's first call.
    pub expanded_tool_runs: std::collections::HashSet<usize>,
    /// Message index the single-entry expand step is currently pointed at.
    ///
    /// `ctrl+shift+o` toggles the focused entry. `ctrl+o` is the
    /// whole-transcript toggle and does not use this, so a press there is
    /// decided by the visible set rather than by invisible focus (#1594).
    /// Keeping the focus next to `expanded_thoughts` means a step always
    /// collapses what the previous step expanded, even when new tool output
    /// has arrived in between.
    pub expanded_thought_focus: Option<usize>,
    /// Warning or informational notices collected from background operations (e.g. MCP startup timeouts)
    /// to be displayed cleanly upon application exit instead of interrupting active terminal rendering.
    pub exit_warnings: Vec<String>,
}

impl AppState {
    /// Return the cached custom title for the active session without touching
    /// the filesystem. `Some(None)` means the cache contains a miss.
    pub fn cached_session_title(&self) -> Option<Option<String>> {
        self.session_title_cache
            .as_ref()
            .filter(|(cached_id, _)| *cached_id == self.active_session_id)
            .map(|(_, title)| title.clone())
    }

    /// Install a title loaded for `session_id` only if that session is still
    /// active. Returns whether the cache was installed.
    pub fn install_session_title_cache(
        &mut self,
        session_id: &str,
        generation: u64,
        title: Option<String>,
    ) -> bool {
        if self.active_session_id != session_id || self.session_title_cache_generation != generation
        {
            return false;
        }
        self.session_title_cache = Some((session_id.to_owned(), title));
        true
    }

    /// Forget the cached session title so it is re-read from disk on the next
    /// draw. Use after `save_session_title`.
    pub fn invalidate_session_title_cache(&mut self) {
        self.session_title_cache = None;
        self.session_title_cache_generation = self.session_title_cache_generation.wrapping_add(1);
    }

    /// Ask the draw loop for one more frame. Background tasks that mutate state
    /// while the app is otherwise idle should call this, since the loop no
    /// longer redraws on a fixed timer.
    pub fn request_redraw(&mut self) {
        self.redraw_requested = true;
        self.render_revision = self.render_revision.wrapping_add(1);
    }

    pub fn mark_user_activity(&mut self) {
        let now = std::time::Instant::now();
        if self.status == AppStatus::Idle {
            self.idle_since = now;
        }
    }

    /// Clear the pending Ctrl+C exit confirmation, invalidating the footer
    /// snapshot only when the confirmation was actually armed.
    pub fn clear_ctrl_c_exit_arming(&mut self) {
        if self.ctrl_c_exit_deadline.take().is_some() {
            self.request_redraw();
        }
    }

    /// Expire a pending Ctrl+C exit confirmation and request the redraw that
    /// removes its footer warning. Returns whether an armed deadline expired.
    pub fn expire_ctrl_c_exit_arming(&mut self, now: std::time::Instant) -> bool {
        if self
            .ctrl_c_exit_deadline
            .is_some_and(|deadline| deadline <= now)
        {
            self.ctrl_c_exit_deadline = None;
            self.request_redraw();
            true
        } else {
            false
        }
    }

    pub fn ctrl_c_exit_armed(&self) -> bool {
        self.ctrl_c_exit_deadline
            .is_some_and(|deadline| deadline > std::time::Instant::now())
    }

    /// Clear the render-visible response buffer and invalidate in-flight layout metrics.
    pub fn clear_current_response(&mut self) {
        let changed = !self.current_response.is_empty();
        Arc::make_mut(&mut self.current_response).clear();
        if changed {
            self.current_response_revision = self.current_response_revision.wrapping_add(1);
            self.current_response_last_rewrite_revision = self.current_response_revision;
        }
        self.request_redraw();
    }

    /// Append streamed render-visible response text and invalidate in-flight layout metrics.
    pub fn append_current_response(&mut self, chunk: &str) {
        Arc::make_mut(&mut self.current_response).push_str(chunk);
        if !chunk.is_empty() {
            self.current_response_revision = self.current_response_revision.wrapping_add(1);
        }
        self.request_redraw();
    }

    /// Replace the render-visible response buffer and invalidate in-flight layout metrics.
    pub fn replace_current_response(&mut self, response: impl Into<String>) {
        let response = response.into();
        if self.current_response.as_str() != response {
            self.current_response = Arc::new(response);
            self.current_response_revision = self.current_response_revision.wrapping_add(1);
            self.current_response_last_rewrite_revision = self.current_response_revision;
        }
        self.request_redraw();
    }

    /// Claim a debounced footer refresh. The terminal frontend runs Git in a
    /// blocking worker and sends the result back through
    /// `complete_workspace_location_refresh`.
    pub(crate) fn claim_workspace_location_refresh(
        &mut self,
        now: std::time::Instant,
    ) -> Option<crate::app::workspace::WorkspaceLocationRefresh> {
        let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        self.workspace_location
            .claim_refresh(&cwd, &self.active_session_id, now)
    }

    pub(crate) fn complete_workspace_location_refresh(
        &mut self,
        request: crate::app::workspace::WorkspaceLocationRefresh,
        location: Option<crate::app::workspace::WorkspaceLocation>,
    ) -> bool {
        let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        if self.workspace_location.complete_refresh(
            request,
            &cwd,
            &self.active_session_id,
            location,
        ) {
            self.cwd_and_branch = self.workspace_location.display();
            self.request_redraw();
            true
        } else {
            false
        }
    }

    /// Publish layout information only if the state rendered to obtain it is
    /// still current. Returns false when a newer redraw invalidated it.
    pub fn publish_render_metrics(
        &mut self,
        revision: u64,
        height: u16,
        input_area: UiRect,
    ) -> bool {
        if revision != self.render_revision {
            return false;
        }
        self.conversation_content_height = height;
        self.input_text_area = Some(input_area);
        true
    }

    /// Request that the draw loop clear the physical terminal screen and reset the inline viewport.
    pub fn request_clear_screen(&mut self) {
        self.clear_screen_requested = true;
        self.request_redraw();
    }

    /// Consume a pending redraw request.
    pub fn take_redraw_request(&mut self) -> bool {
        std::mem::take(&mut self.redraw_requested)
    }

    pub fn new() -> Self {
        let workspace = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        Self::new_with_workspace_session(&workspace, None)
    }

    /// YOLO is a session-only override; keep the user's saved restricted mode intact.
    pub fn effective_sandbox_mode(&self) -> crate::config::SandboxMode {
        self.config.sandbox_mode.effective(self.auto_confirm)
    }

    /// The root project memory resolves against for this session.
    pub(crate) fn memory_root(&self) -> Option<std::path::PathBuf> {
        crate::memory::scope_root(
            self.task_working_directory.clone(),
            self.effective_workspace_root(),
        )
    }

    pub(crate) fn effective_workspace_root(&self) -> Option<std::path::PathBuf> {
        self.workspace_root
            .clone()
            .or_else(|| self.source_session_workspace_root.clone())
    }

    /// Explicit construction for daemon turns without changing the active TUI session.
    pub(crate) fn new_with_workspace_session(
        workspace: &std::path::Path,
        session: Option<&str>,
    ) -> Self {
        let (api_base_url, model_name, mut config) =
            crate::config::load_config_for_workspace(&workspace);
        config.start_time = Some(std::time::SystemTime::now());
        let active_session_id = session
            .map(str::to_owned)
            .unwrap_or_else(|| crate::sessions::start_session(&mut config));
        if session.is_none() {
            crate::sessions::record_session_settings(&active_session_id, &config);
        }
        let agent_mode = config.agent_mode;
        let verbosity = config.verbosity.clone();
        let delegation_enabled = config.delegation_enabled;
        let subagent_supervisor =
            crate::app::SubagentSupervisor::new(config.subagent_concurrency_limit);
        let history = History::default();
        let workspace_location = crate::app::workspace::WorkspaceLocationCache::new(
            &workspace,
            std::time::Instant::now(),
        );
        let cwd_and_branch = workspace_location.display();

        let mut app = Self {
            input_buffer: String::new(),
            ctrl_c_exit_deadline: None,
            scroll_to_bottom_btn: None,
            hover: HoverTarget::None,
            history,
            history_display_start: 0,
            current_response: Arc::new(String::new()),
            current_response_revision: 0,
            current_response_last_rewrite_revision: 0,
            current_token_usage: None,
            last_request_overhead_tokens: 0,
            last_compaction: None,
            pending_compaction_card: None,
            pending_compaction_progress: None,
            compaction_summary_error: None,
            pending_service_tier_notice: None,
            service_tier_downgrade_noticed: false,
            provider_turn_state: None,
            current_turn_token_usage: None,
            current_round_token_usage: None,
            current_round_estimated_input_tokens: 0,
            current_round_estimated_output_tokens: 0,
            current_provider_request_prompt_estimate: 0,
            current_turn_token_usage_is_estimated: false,
            token_usage_in_flight: false,
            provider_request_in_flight: false,
            provider_request_round: None,
            current_thought_time_ms: 0,
            current_thought_tokens: 0,
            current_thought_started_at: None,
            model_quota_remaining: None,
            provider_rate_limits: None,
            pending_queue: Vec::new(),
            pending_steers: Vec::new(),
            promoted_steer_prefix_count: 0,
            active_turn_steerable_session: None,
            draft_submit_mode: DraftSubmitMode::Steer,
            background_wakeup_ids: std::collections::BTreeSet::new(),
            pending_background_outputs: Vec::new(),
            background_turn_context: None,
            deferred_tool_calls: Vec::new(),
            status: AppStatus::Idle,
            orchestrator_running: false,
            orchestrator_generation: 0,
            orchestrator_owner: None,
            active_turn_id: None,
            active_turn_timing: None,
            current_user_wait_started_at: None,
            idle_since: std::time::Instant::now(),
            last_turn_had_model_final_response: false,
            summary_in_flight: false,
            recap_request_id: None,
            last_recapped_turn_count: None,
            recap_retry_after: None,
            recap_failed_turn_count: None,
            last_summary_history_len: None,
            cursor_position: 0,
            composer_selection_anchor: None,
            composer_selecting: false,
            suggestion_cycle: crate::app::suggestion::SuggestionCycle::new(),
            response_time: None,
            last_turn_performance: None,
            history_index: None,
            temp_input: String::new(),
            input_history: Vec::new(),
            api_base_url,
            function_calling_support: std::collections::HashMap::new(),
            image_analysis_cache: std::collections::HashMap::new(),
            image_rejecting_profiles: std::collections::HashSet::new(),
            model_name,
            config,
            cwd_and_branch,
            workspace_location,
            workspace_root: None,
            source_session_workspace_root: Some(workspace.to_path_buf()),
            task_working_directory: None,
            update_check: rustcode_core::update::UpdateState::Unknown,
            show_update_prompt: false,
            update_prompt_index: 0,
            dismissed_update_version: None,
            update_requested: false,
            remote_command: None,
            active_suggestion_index: None,
            dismissed_completion: None,
            suggestion_identity: None,
            theme_names: Vec::new(),
            show_model_picker: false,
            model_picker_index: 0,
            modal_picker_index: 0,
            model_picker_search: String::new(),
            model_picker_search_cursor: 0,
            show_theme_picker: false,
            theme_picker_index: 0,
            theme_picker_initial: String::new(),
            verbosity,
            expanded_thoughts: std::collections::HashSet::new(),
            expanded_tool_runs: std::collections::HashSet::new(),
            expanded_thought_focus: None,
            show_command_picker: false,
            command_picker_index: 0,
            command_picker_search: String::new(),
            command_picker_search_cursor: 0,
            show_history_picker: false,
            history_picker_index: 0,
            history_picker_sessions: Vec::new(),
            history_picker_truncated: false,
            pending_delete_session_idx: None,
            show_subagent_picker: false,
            subagent_picker_index: 0,
            tasks_panel: None,
            settings_picker: None,
            command_panel: None,
            command_panel_generation: 0,
            show_context_modal: false,
            show_status_modal: false,
            show_stats_modal: false,
            show_session_modal: false,
            stats_usage_history: std::collections::BTreeMap::new(),
            session_title_tool_available: false,
            visualization_level: 0,
            smart_ui: SmartUi::Unsupported,
            preview_client: None,
            smart_ui_client: None,
            secret_asker: None,
            orchestration_client: None,
            orchestration_version: 0,
            local_orchestration: true,
            pending_preview_images: Vec::new(),
            show_mcp_config: false,
            mcp_picker_index: 0,
            mcp_edit_state: None,
            skills_panel: None,
            last_copy_text: None,
            transient_notice: None,
            transient_notice_queue: std::collections::VecDeque::new(),
            generation_start_time: None,
            current_turn_started_at: None,
            pending_tool_confirmation: None,
            pending_approval_details: None,
            pending_approval_batch_id: None,
            modal_scroll_row: 0,
            tool_confirmation_selected: 0,
            tool_confirmation_response: None,
            external_tool_approver: None,
            pending_share_prompt: None,
            share_decision: None,
            approval_wait: std::time::Duration::ZERO,
            pending_question: None,
            question_response: None,
            pending_question_queue: Vec::new(),
            pending_question_done: Vec::new(),
            running_tools: Vec::new(),
            live_tool_calls: Arc::new(Vec::new()),
            retain_finished_live_tool_calls: false,
            live_tool_call_sequence: 0,
            stream_tracker: None,
            turn_progress_at: None,
            auto_confirm: false,
            fast_mode: false,
            subagent_supervisor,
            active_session_id,
            subagents: Vec::new(),
            selected_subagent_id: None,
            delegation_armed: false,
            delegation_sticky: delegation_enabled,
            delegation_active: false,
            next_subagent_id: 1,
            todos: Vec::new(),
            read_workspace_generation: None,
            read_file_mtimes: std::collections::HashMap::new(),
            recent_read_calls: std::collections::VecDeque::new(),
            recent_read_outputs: std::collections::HashMap::new(),
            scroll_row: 0,
            is_scroll_locked_to_bottom: true,
            current_terminal_title: None,
            current_terminal_progress: None,
            session_title_cache: None,
            session_title_cache_generation: 0,
            redraw_requested: false,
            render_revision: 0,
            clear_screen_requested: false,
            last_max_scroll: 0,
            conversation_content_height: 0,
            viewport_height: 0,
            mouse_capture_enabled: true,
            agent_mode,
            chat_area: None,
            input_text_area: None,
            selected_text: None,
            sel_start: None,
            sel_end: None,
            selecting: false,
            sel_in_input: false,
            #[cfg(test)]
            code_copy_rows: Vec::new(),

            last_escape_time: None,

            raw_cli_mode: false,
            tip_index: random_tip_index(),
            continuous_mode: false,
            context_snapshot: None,
            prompt_cache: PromptCache::default(),
            exit_warnings: Vec::new(),
        };
        if session.is_some() {
            crate::app::subagent_persistence::restore(&mut app);
        }
        app
    }

    #[cfg(test)]
    pub fn record_warning(&mut self, warning: impl Into<String>) {
        self.exit_warnings.push(warning.into());
    }
}

#[cfg(test)]
#[path = "state/chat_message_tests.rs"]
mod chat_message_tests;
#[cfg(test)]
#[path = "state/composer_selection_tests.rs"]
mod composer_selection_tests;
#[cfg(test)]
#[path = "state/history_tests.rs"]
mod history_tests;
#[cfg(test)]
#[path = "state/hover_tests.rs"]
mod hover_tests;
#[cfg(test)]
#[path = "state/idle_summary_tests.rs"]
mod idle_summary_tests;
#[cfg(test)]
#[path = "state/input_history_tests.rs"]
mod input_history_tests;
#[cfg(test)]
#[path = "state/live_tool_tests.rs"]
mod live_tool_tests;
#[cfg(test)]
#[path = "state/prompt_cache_tests.rs"]
mod prompt_cache_tests;
#[cfg(test)]
#[path = "state/protocol_tests.rs"]
mod protocol_tests;
#[cfg(test)]
#[path = "state/question_chain_tests.rs"]
mod question_chain_tests;
#[cfg(test)]
#[path = "state/queue_pull_back_tests.rs"]
mod queue_pull_back_tests;
#[cfg(test)]
#[path = "state/stall_watchdog_tests.rs"]
mod stall_watchdog_tests;
#[cfg(test)]
#[path = "state/steering_tests.rs"]
mod steering_tests;
#[cfg(test)]
#[path = "state/turn_timing_tests.rs"]
mod turn_timing_tests;

pub use rustcode_core::SmartUi;
