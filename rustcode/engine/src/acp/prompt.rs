use agent_client_protocol::schema::v1::{
    ContentBlock, SessionInfoUpdate, SessionUpdate, StopReason,
};
use rustcode_tasks::{TaskEvent, TaskManager};
use std::collections::HashSet;
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Receiver;
use tokio::sync::Mutex;

use super::clients::SessionClients;
use super::permissions::AcpPolicy;
use super::session::{KnownTaskIds, ScheduledSessionTurn};
use super::streaming::{AcpEventStream, acp_stop_reason};

struct BackgroundTurnTasks {
    existing: HashSet<String>,
    pending: HashSet<String>,
    terminal: HashSet<String>,
}

struct SessionTitleTracker {
    last_title: Option<String>,
    checked_after_prompt_start: bool,
}

impl SessionTitleTracker {
    fn new(title: Option<String>) -> Self {
        Self {
            last_title: title,
            checked_after_prompt_start: false,
        }
    }

    fn observe_title(&mut self, title: Option<String>) -> Option<SessionUpdate> {
        if self.last_title == title {
            return None;
        }
        self.last_title = title.clone();
        title.map(|title| SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title(title)))
    }

    fn observe_event(
        &mut self,
        event: &crate::network::AgentUiEvent,
        session_id: &str,
    ) -> Option<SessionUpdate> {
        let check = match event {
            crate::network::AgentUiEvent::PromptStarted { .. } => false,
            crate::network::AgentUiEvent::ToolFinished { result, .. }
                if result.tool_name == "set_session_title" && result.metadata.success =>
            {
                true
            }
            _ if !self.checked_after_prompt_start => {
                self.checked_after_prompt_start = true;
                true
            }
            _ => false,
        };
        check
            .then(|| crate::sessions::load_session_title(session_id))
            .flatten()
            .and_then(|title| self.observe_title(Some(title)))
    }
}

/// A new session's title, asked for beside its first turn, which does not
/// wait for it: the client shows the first line until it comes (#2416).
fn spawn_session_title(
    state: &Arc<Mutex<crate::app::AppState>>,
    client: &Arc<reqwest::Client>,
    clients: &SessionClients,
    session_id: &str,
    prompt: &str,
) {
    let (state, client, clients) = (Arc::clone(state), Arc::clone(client), clients.clone());
    let (session_id, prompt) = (session_id.to_owned(), prompt.to_owned());
    tokio::spawn(async move {
        let title =
            crate::app::actions::generate_session_title(&state, &client, &session_id, &prompt)
                .await;
        if let Some(title) = title {
            let update = SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title(title));
            let _ = send_updates(&clients, &session_id, vec![update]);
        }
    });
}

/// Push the prompt onto history and, like the terminal does, name a session
/// with no saved title after its first prompt. The saved title is what keeps
/// the name stable once compaction moves that prompt out of history.
fn record_prompt(state: &mut crate::app::AppState, session_id: &str, text: &str) {
    state
        .history
        .push(crate::app::ChatMessage::new("user", text.to_owned()));
    crate::sessions::save_session_title_if_absent(session_id, &state.history);
}

impl BackgroundTurnTasks {
    fn new(
        manager: &TaskManager,
        session_id: &str,
        known_task_ids: &Arc<std::sync::Mutex<KnownTaskIds>>,
    ) -> Self {
        let mut existing = manager
            .list(session_id)
            .into_iter()
            .map(|task| task.id.to_string())
            .collect::<HashSet<_>>();
        existing.extend(
            manager
                .completions(session_id)
                .into_iter()
                .map(|completion| completion.id.to_string()),
        );
        existing.extend(
            known_task_ids
                .lock()
                .expect("ACP known task IDs mutex poisoned")
                .snapshot(),
        );
        Self {
            existing,
            pending: HashSet::new(),
            terminal: HashSet::new(),
        }
    }

    fn observe_live_tasks(&mut self, manager: &TaskManager, session_id: &str) {
        for task in manager.list(session_id) {
            let id = task.id.to_string();
            if task.notify_on_complete && !self.existing.contains(&id) {
                self.pending.insert(id);
            }
        }
    }

    fn observe_retained_completions(
        &mut self,
        completions: impl IntoIterator<Item = rustcode_tasks::TaskCompletion>,
    ) {
        for completion in completions {
            let id = completion.id.to_string();
            if completion.notify_on_complete && !self.existing.contains(&id) {
                self.pending.insert(id.clone());
                self.terminal.insert(id);
            }
        }
    }

    /// Mark as finished the pending tasks that are no longer `live`, whether
    /// or not their completion is still retained.
    fn observe_finished(&mut self, live: &HashSet<String>) {
        let finished = self
            .pending
            .iter()
            .filter(|id| !live.contains(*id))
            .cloned()
            .collect::<Vec<_>>();
        self.terminal.extend(finished);
    }

    fn complete(&self) -> bool {
        !self.pending.is_empty() && self.pending.len() == self.terminal.len()
    }
}

/// Largest base64 payload accepted before decoding: 20 MiB of image bytes.
const MAX_ENCODED_IMAGE_LEN: usize = (20usize * 1024 * 1024).div_ceil(3) * 4;

/// The user turn built from an ACP prompt: text blocks verbatim, each image
/// saved as an attachment and referenced by a `![image](file://…)` marker in
/// block order, the same marker the TUI and the remote client send.
#[derive(Debug)]
pub(crate) struct PromptInput {
    pub(crate) text: String,
}

pub(crate) fn prompt_input(prompt: &[ContentBlock]) -> Result<PromptInput, String> {
    prompt_input_with(prompt, |bytes, extension| {
        crate::controller::save_image_attachment(bytes, extension)
    })
}

fn prompt_input_with(
    prompt: &[ContentBlock],
    mut save_image: impl FnMut(&[u8], &str) -> std::io::Result<PathBuf>,
) -> Result<PromptInput, String> {
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    let mut text = String::new();
    for block in prompt {
        match block {
            ContentBlock::Text(block) => text.push_str(&block.text),
            ContentBlock::Image(image) => {
                let Some(extension) = crate::controller::image_extension(&image.mime_type) else {
                    return Err(format!(
                        "unsupported image type {}; use PNG, JPEG, GIF or WebP",
                        image.mime_type
                    ));
                };
                if image.data.len() > MAX_ENCODED_IMAGE_LEN {
                    return Err("images must be 20 MiB or smaller".into());
                }
                // Kept already (`materialize_images`): the marker names that file.
                let stored = image
                    .uri
                    .as_deref()
                    .and_then(crate::controller::stored_image);
                let path = match stored {
                    Some(path) => path,
                    None => {
                        let bytes = STANDARD
                            .decode(image.data.trim())
                            .map_err(|error| format!("image data is not valid base64: {error}"))?;
                        save_image(&bytes, extension)
                            .map_err(|error| format!("could not save the image: {error}"))?
                    }
                };
                if !text.is_empty() && !text.ends_with(char::is_whitespace) {
                    text.push('\n');
                }
                text.push_str(&format!("![image](file://{})", path.display()));
                text.push('\n');
            }
            _ => {}
        }
    }
    Ok(PromptInput { text })
}

/// Answers a report command (`commands::is_report`) without taking the
/// session's turn: reports only read the session, so they need not wait for a
/// running turn to end. The reply, then the usage, as a command answers.
pub(crate) async fn report_updates(
    state: &Mutex<crate::app::AppState>,
    text: &str,
) -> Vec<SessionUpdate> {
    use agent_client_protocol::schema::v1::{ContentChunk, TextContent};
    let mut state = state.lock().await;
    let reply = match super::commands::classify(&mut state, text) {
        Some(super::commands::AcpCommand::Reply(reply)) => reply,
        _ => format!("`{}` finished.", text.trim()),
    };
    // `report` tells a client this answer is the report's, not text of a
    // turn that may be streaming into the same session at the same time.
    let mut meta = if super::commands::is_context_report(text) {
        super::usage::context_reply_meta(&state)
    } else {
        serde_json::Map::new()
    };
    if let Some(rustcode) = meta
        .entry("rustcode")
        .or_insert_with(|| serde_json::json!({}))
        .as_object_mut()
    {
        rustcode.insert("report".into(), true.into());
    }
    let chunk = ContentChunk::new(ContentBlock::Text(TextContent::new(reply))).meta(meta);
    vec![
        SessionUpdate::AgentMessageChunk(chunk),
        super::usage::usage_update(&state),
    ]
}

/// The built-in agent behind [`super::builtin::BuiltinAgent`]: one thread's
/// `AppState`.
pub(crate) struct StateAgent {
    state: Arc<Mutex<crate::app::AppState>>,
}

/// The built-in agent for a thread that runs on `state`.
pub(crate) fn builtin_agent(
    state: Arc<Mutex<crate::app::AppState>>,
) -> Arc<dyn super::builtin::BuiltinAgent> {
    Arc::new(StateAgent { state })
}

impl super::builtin::BuiltinAgent for StateAgent {
    fn image_support_error(&self) -> super::builtin::AgentFuture<'_, Option<String>> {
        Box::pin(async move {
            self.state
                .lock()
                .await
                .image_support_error()
                .map(str::to_string)
        })
    }

    fn report<'a>(
        &'a self,
        session_id: &'a str,
        text: &'a str,
        clients: &'a SessionClients,
    ) -> super::builtin::AgentFuture<'a, super::builtin::TurnResult> {
        Box::pin(run_report(&self.state, session_id, text, clients))
    }

    fn prompt(
        &self,
        turn: super::builtin::BuiltinTurn,
    ) -> super::builtin::AgentFuture<'static, super::builtin::TurnResult> {
        Box::pin(run_prompt(
            Arc::clone(&self.state),
            turn.cwd,
            turn.scheduled,
            turn.session_id,
            turn.task_events,
            turn.known_task_ids,
            turn.terminal_backlog,
            turn.terminal_overflow,
            turn.text,
            turn.origin,
            turn.clients,
            turn.client,
            turn.auto_approve,
            turn.remote,
            turn.turns,
        ))
    }

    fn end_steers<'a>(
        &'a self,
        session_id: &'a str,
    ) -> super::builtin::AgentFuture<'a, Vec<String>> {
        Box::pin(async move { super::steer::end(&mut *self.state.lock().await, session_id) })
    }

    fn steer<'a>(
        &'a self,
        text: &'a str,
        origin: Option<serde_json::Value>,
    ) -> super::builtin::AgentFuture<'a, serde_json::Value> {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            let answer = super::steer::accept(&mut state, text);
            if answer.get("accepted").and_then(serde_json::Value::as_bool) == Some(true) {
                if let Some(steer) = state.pending_steers.last_mut() {
                    steer.origin = origin;
                }
            }
            answer
        })
    }

    fn record_background_result<'a>(
        &'a self,
        session_id: &'a str,
        task_id: &'a str,
        call_id: &'a str,
        output: crate::tools::ToolExecutionOutput,
    ) -> super::builtin::AgentFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            state.history.push(crate::background_task_history_message(
                task_id,
                Some(call_id),
                output,
            ));
            crate::sessions::save_session_history(session_id, &state.history);
        })
    }

    fn take_queued<'a>(
        &'a self,
        session_id: &'a str,
    ) -> super::builtin::AgentFuture<'a, Option<String>> {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            if state.active_session_id != session_id
                || state.pending_queue.is_empty()
                || state.has_active_turn()
            {
                return None;
            }
            Some(state.pending_queue.remove(0))
        })
    }

    fn promote_steers<'a>(&'a self, session_id: &'a str) -> super::builtin::AgentFuture<'a, ()> {
        Box::pin(async move {
            self.state
                .lock()
                .await
                .promote_pending_steers_to_queue(session_id);
        })
    }

    fn has_queued_work(&self) -> super::builtin::AgentFuture<'_, bool> {
        Box::pin(async move {
            let state = self.state.lock().await;
            !state.pending_queue.is_empty() && !state.has_active_turn()
        })
    }

    fn share<'a>(
        &'a self,
        session_id: &'a str,
        registration: crate::remote::SessionRegistration,
    ) -> super::builtin::AgentFuture<
        'a,
        Option<(
            Box<dyn super::builtin::BuiltinPublisher>,
            crate::remote::owner::OwnerMessage,
        )>,
    > {
        Box::pin(super::share::share(&self.state, session_id, registration))
    }

    fn remote_mutation<'a>(
        &'a self,
        cancel_token: &'a mut tokio_util::sync::CancellationToken,
        registration: &'a crate::remote::SessionRegistration,
        request: &'a crate::remote::RemoteRequest,
    ) -> super::builtin::AgentFuture<
        'a,
        Result<crate::remote::SessionMutation, crate::remote::RemoteError>,
    > {
        Box::pin(super::share::mutate(
            &self.state,
            cancel_token,
            registration,
            request,
        ))
    }

    fn remote_read<'a>(
        &'a self,
        registration: &'a crate::remote::SessionRegistration,
        request: &'a crate::remote::RemoteRequest,
    ) -> super::builtin::AgentFuture<
        'a,
        Result<crate::remote::RemoteResult, crate::remote::RemoteError>,
    > {
        Box::pin(super::share::read(&self.state, registration, request))
    }

    fn remote_changes_workspace<'a>(
        &'a self,
        registration: &'a crate::remote::SessionRegistration,
        request: &'a crate::remote::RemoteRequest,
    ) -> super::builtin::AgentFuture<'a, Result<std::path::PathBuf, crate::remote::RemoteError>>
    {
        Box::pin(super::share::changes_workspace(
            &self.state,
            registration,
            request,
        ))
    }

    fn selected_model(&self) -> Option<String> {
        super::share::selected_model(&self.state)
    }

    #[cfg(test)]
    fn test_state(&self) -> Arc<Mutex<crate::app::AppState>> {
        Arc::clone(&self.state)
    }

    fn last_active(&self) -> Option<String> {
        self.state.try_lock().ok().and_then(|state| {
            state
                .history
                .iter()
                .rev()
                .map(|message| message.timestamp.clone())
                .find(|timestamp| !timestamp.is_empty())
        })
    }

    fn fork_snapshot(
        &self,
    ) -> super::builtin::AgentFuture<
        '_,
        (
            Vec<rustcode_core::ChatMessage>,
            crate::config::AppConfig,
            Option<std::path::PathBuf>,
        ),
    > {
        Box::pin(async move {
            let state = self.state.lock().await;
            (
                state.history.as_slice().to_vec(),
                state.config.clone(),
                state.workspace_root.clone(),
            )
        })
    }

    fn rewind<'a>(
        &'a self,
        user_index: usize,
        text: &'a str,
        first_only: bool,
    ) -> super::builtin::AgentFuture<'a, Result<serde_json::Value, agent_client_protocol::Error>>
    {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            if first_only && !crate::threads::status::has_only_first_prompt(&state.history) {
                return Err(agent_client_protocol::Error::invalid_params()
                    .data("the first message is no longer the entire transcript"));
            }
            super::rewind::rewind(&mut state, user_index, text)
        })
    }

    fn set_config<'a>(
        &'a self,
        config_id: &'a agent_client_protocol::schema::v1::SessionConfigId,
        value: &'a agent_client_protocol::schema::v1::SessionConfigOptionValue,
    ) -> super::builtin::AgentFuture<
        'a,
        Result<
            Vec<agent_client_protocol::schema::v1::SessionConfigOption>,
            agent_client_protocol::Error,
        >,
    > {
        Box::pin(async move {
            let mut state = self.state.lock().await;
            let options = super::config::handle_set_config_option(&mut state, config_id, value)?;
            if matches!(config_id.0.as_ref(), "model" | "effort") {
                let settings = crate::remote::projection::project_settings(&state);
                crate::harness::remember_later(
                    crate::harness::BUILTIN_ID.to_owned(),
                    Some(settings.selected_model).filter(|model| !model.is_empty()),
                    Some(settings.reasoning_effort),
                );
            }
            Ok(options)
        })
    }

    fn history(&self) -> super::builtin::AgentFuture<'_, rustcode_core::History> {
        Box::pin(async move { self.state.lock().await.history.clone() })
    }

    fn attach_snapshot(&self) -> super::builtin::AgentFuture<'_, super::builtin::AttachSnapshot> {
        Box::pin(async move {
            let state = self.state.lock().await;
            super::builtin::AttachSnapshot {
                compaction: state.last_compaction.clone(),
                config_options: super::config::build_session_config_options(&state),
                usage: super::usage::usage_update(&state),
            }
        })
    }

    fn usage_limits(&self) -> super::builtin::AgentFuture<'_, serde_json::Value> {
        Box::pin(super::usage::limits(&self.state))
    }

    fn agents<'a>(
        &'a self,
        cwd: &'a std::path::Path,
        client: &'a reqwest::Client,
        action: super::agents::AgentsAction,
    ) -> super::builtin::AgentFuture<'a, Result<serde_json::Value, agent_client_protocol::Error>>
    {
        Box::pin(super::agents::answer(&self.state, cwd, client, action))
    }

    fn mcp_app(
        &self,
        request: super::mcp_app::McpAppRequest,
        builtin: bool,
        clients: SessionClients,
        auto_approve: bool,
    ) -> super::builtin::AgentFuture<'static, Result<serde_json::Value, agent_client_protocol::Error>>
    {
        Box::pin(super::mcp_app::handle(
            request,
            builtin,
            Arc::clone(&self.state),
            clients,
            auto_approve,
        ))
    }

    fn set_timed_command_approvals(
        &self,
        approvals: Vec<crate::config::TimedCommandApproval>,
    ) -> super::builtin::AgentFuture<'_, ()> {
        Box::pin(async move {
            self.state.lock().await.config.timed_command_approvals = approvals;
        })
    }
}

/// Sends a report's answer and ends its prompt.
pub(crate) async fn run_report(
    state: &Mutex<crate::app::AppState>,
    session_id: &str,
    text: &str,
    clients: &SessionClients,
) -> Result<StopReason, agent_client_protocol::Error> {
    send_updates(clients, session_id, report_updates(state, text).await)?;
    Ok(StopReason::EndTurn)
}

pub(crate) async fn run_prompt(
    state: Arc<Mutex<crate::app::AppState>>,
    cwd: PathBuf,
    scheduled_turn: ScheduledSessionTurn,
    session_id: String,
    task_events: Arc<std::sync::Mutex<Receiver<TaskEvent>>>,
    known_task_ids: Arc<std::sync::Mutex<KnownTaskIds>>,
    terminal_backlog: Arc<std::sync::Mutex<VecDeque<TaskEvent>>>,
    terminal_overflow: Arc<AtomicBool>,
    text: String,
    origin: Option<serde_json::Value>,
    clients: SessionClients,
    client: Arc<reqwest::Client>,
    auto_approve: bool,
    remote: Option<super::remote::RemoteManager>,
    turns: std::sync::Weak<super::session::SessionTurnState>,
) -> Result<StopReason, agent_client_protocol::Error> {
    let turn = scheduled_turn.begin().await;
    // Running from here; the checkpoint is taken once the turn holds the
    // session, so a queued prompt never snapshots a turn still editing.
    let _status = crate::threads::status::turn(&session_id);
    // A client that loads the session mid-turn is sent the history from
    // before this prompt, the prompt, and what the turn sent since.
    let _lease = crate::worktrees::lease::editing(&cwd).map_err(|message| {
        agent_client_protocol::Error::internal_error().data(serde_json::json!({"message":message}))
    })?;
    let _live = clients.begin_turn(state.lock().await.history.len(), Some(text.clone()));
    let user_index = crate::checkpoints::next_user_index(&state.lock().await.history);
    crate::checkpoints::before_turn(&session_id, &cwd, &text, Some(user_index)).await;
    // ACP turns get the same identity as terminal turns. Remote projection,
    // cancel, and the live transcript all key off it.
    let turn_id = {
        let mut state = state.lock().await;
        state.status = crate::app::AppStatus::Streaming;
        state.current_turn_started_at = Some(std::time::Instant::now());
        state.current_turn_token_usage = None;
        state.current_turn_token_usage_is_estimated = false;
        super::steer::begin(&mut state, &session_id);
        state.begin_turn_identity()
    };
    // Unscoped debug lines and operational events follow the session whose
    // turn is running. The process-wide active session below is only the
    // fallback: concurrent turns of other sessions overwrite it.
    let result = crate::logger::scope_session(session_id.clone(), async {
        crate::tools::set_active_session_id(Some(session_id.clone()));
        crate::sessions::set_active_session_id(&session_id);
        let (workspace_root, sandbox_mode) = {
            let mut state = state.lock().await;
            state.auto_confirm = auto_approve;
            // Subagents outlive this turn and do not run under its policy;
            // their approvals still have to reach the client.
            state.external_tool_approver = Some(super::permissions::external_tool_approver(
                clients.clone(),
                session_id.clone(),
            ));
            (
                state
                    .workspace_root
                    .clone()
                    .or_else(|| std::env::current_dir().ok()),
                state.effective_sandbox_mode(),
            )
        };
        crate::tools::set_active_workspace_context(
            workspace_root,
            Some(cwd.clone()),
            false,
            Some(sandbox_mode),
        );
        let stale_events = drain_task_events(&task_events, &terminal_backlog);
        for event in stale_events {
            if event.is_terminal() {
                known_task_ids
                    .lock()
                    .expect("ACP known task IDs mutex poisoned")
                    .remove(event.task_id().as_str());
            }
        }
        if terminal_overflow.load(Ordering::Acquire) {
            return Err(agent_client_protocol::Error::internal_error().data(
                "ACP background task completion backlog overflowed; session must be reopened",
            ));
        }
        // Slash commands answer in the transcript and never reach the model or
        // provider history, as for the remote client. `/goal` is the exception:
        // it becomes the turn's prompt.
        let (command, context_meta) = {
            let mut state = state.lock().await;
            let command = super::commands::classify(&mut state, &text);
            let context_meta = (command.is_some() && super::commands::is_context_report(&text))
                .then(|| super::usage::context_reply_meta(&state));
            (command, context_meta)
        };
        let agent_text = |text: String| {
            SessionUpdate::AgentMessageChunk(agent_client_protocol::schema::v1::ContentChunk::new(
                ContentBlock::Text(agent_client_protocol::schema::v1::TextContent::new(text)),
            ))
        };
        let compacting = matches!(command, Some(super::commands::AcpCommand::Compact));
        let text = match command {
            None => text,
            Some(super::commands::AcpCommand::Goal(prompt)) => {
                // The command card says what started; the goal prompt is the
                // user turn the model answers, as a session replay shows it.
                send_updates(
                    &clients,
                    &session_id,
                    vec![
                        agent_text(
                            "**Goal**\n\nContinuous mode is on until the goal is complete.".into(),
                        ),
                        SessionUpdate::UserMessageChunk(
                            agent_client_protocol::schema::v1::ContentChunk::new(
                                ContentBlock::Text(
                                    agent_client_protocol::schema::v1::TextContent::new(
                                        prompt.clone(),
                                    ),
                                ),
                            ),
                        ),
                    ],
                )?;
                prompt
            }
            Some(command) => {
                // `/compact` can take a while: the chat says so until its
                // card (or the reason it did not compact) replaces this line.
                if compacting {
                    send_updates(
                        &clients,
                        &session_id,
                        vec![super::usage::compaction_progress_card(
                            super::usage::CompactionPhase::Started,
                            "Compacting context…".to_owned(),
                        )],
                    )?;
                }
                let reply = super::commands::run(
                    command,
                    &state,
                    &client,
                    turn.cancel_token(),
                    |progress| {
                        let _ = send_updates(&clients, &session_id, vec![agent_text(progress)]);
                    },
                )
                .await;
                // A command such as `/compact` can change the context, so the
                // usage follows its reply.
                // A command such as `/fast` or `/effort` can change a session
                // option, so the client's controls are refreshed as well.
                // A `/compact` that compacted answers with the chat's
                // compaction card, its reply as the card's text.
                let (usage, options, compaction) = {
                    let mut state = state.lock().await;
                    let compaction = compacting
                        .then(|| state.pending_compaction_card.take())
                        .flatten()
                        .map(|stats| {
                            (
                                stats,
                                crate::app::compaction_summary(state.history.as_slice()),
                            )
                        });
                    (
                        super::usage::usage_update(&state),
                        SessionUpdate::ConfigOptionUpdate(
                            agent_client_protocol::schema::v1::ConfigOptionUpdate::new(
                                super::config::build_session_config_options(&state),
                            ),
                        ),
                        compaction,
                    )
                };
                let reply = match (compaction, agent_text(reply.clone()), context_meta) {
                    (Some((stats, summary)), _, _) => {
                        super::usage::compaction_card(Some(&stats), summary.as_deref(), Some(reply))
                    }
                    // It did not compact (too short, stale, the summary
                    // failed): the reason ends the "Compacting" line.
                    (None, _, _) if compacting => {
                        let reason = reply.trim_start_matches("**Compact**").trim_start();
                        crate::harness::compact_noop::nothing_to_compact(reason).unwrap_or_else(
                            || {
                                super::usage::compaction_progress_card(
                                    super::usage::CompactionPhase::Failed,
                                    reason.to_owned(),
                                )
                            },
                        )
                    }
                    (None, SessionUpdate::AgentMessageChunk(chunk), Some(meta)) => {
                        SessionUpdate::AgentMessageChunk(chunk.meta(meta))
                    }
                    (None, reply, _) => reply,
                };
                send_updates(&clients, &session_id, vec![reply, usage, options])?;
                return Ok(if turn.cancel_token().is_cancelled() {
                    StopReason::Cancelled
                } else {
                    StopReason::EndTurn
                });
            }
        };
        let (is_first_prompt, first_response) = {
            let mut state = state.lock().await;
            let first_response = state.history.is_empty();
            let is_first = !crate::sessions::session_has_content(&state.history)
                && crate::sessions::load_session_title(&session_id).is_none()
                && crate::app::actions::wants_generated_title(&text);
            state.session_title_tool_available = is_first && state.config.generate_session_titles;
            record_prompt(&mut state, &session_id, &text);
            if let Some(message) = state.history.last_mut() {
                message.origin = origin.clone();
            }
            if first_response {
                crate::sessions::save_session_history(&session_id, &state.history);
            }
            (is_first, first_response)
        };
        if is_first_prompt {
            spawn_session_title(&state, &client, &clients, &session_id, &text);
        }
        // Send the context and token usage as the turn begins, so a long
        // running turn keeps the client's meter current instead of only
        // updating once the turn ends.
        let opening_usage = super::usage::usage_update(&*state.lock().await);
        send_updates(&clients, &session_id, vec![opening_usage])?;

        let stream_buffer = Arc::new(Mutex::new(crate::network::StreamBuffer::new()));
        let policy = Arc::new(AcpPolicy {
            clients: clients.clone(),
            session_id: session_id.clone(),
            auto_approve,
        });
        let task_manager = crate::tools::background_task_manager();
        let mut turn_tasks = BackgroundTurnTasks::new(task_manager, &session_id, &known_task_ids);
        let (events, mut receiver) = crate::network::AgentUiEventSender::channel();
        let mut event_stream = AcpEventStream::new().with_cwd(cwd.clone());
        let text = match crate::worktrees::context(&session_id, &cwd).await {
            Some(note) => format!("{note}\n\n{text}"),
            None => text,
        };
        let mut context = run_prompt_turn(
            &client,
            &state,
            turn.cancel_token(),
            &policy,
            &stream_buffer,
            text,
            events.clone(),
            &mut receiver,
            &clients,
            &session_id,
            &mut event_stream,
            remote.as_ref(),
            first_response,
        )
        .await?;

        if matches!(
            context.lifecycle.stop_reason,
            Some(crate::network::lifecycle::StopReason::BackgroundPending)
        ) {
            turn_tasks.observe_live_tasks(task_manager, &session_id);
            turn_tasks.observe_retained_completions(task_manager.completions(&session_id));
            if turn_tasks.pending.is_empty() {
                // The detached task requested history/client updates only; do not
                // wait for its terminal event or schedule a model continuation.
                context.lifecycle.task_completed = true;
                context.lifecycle.stop_reason =
                    Some(crate::network::lifecycle::StopReason::Completed);
            } else {
                // The model is done until a background command it is owed
                // finishes. The turn ends here, as in the terminal, so the
                // chat is free meanwhile; a server that never exits used to
                // keep it busy for good (#2280). The command's completion
                // resumes the turn.
                send_activity(&clients, &session_id, "waiting", turn_tasks.pending.len());
                tokio::spawn(resume_after_background(BackgroundWakeup {
                    state: Arc::clone(&state),
                    lease: _lease,
                    cwd: cwd.clone(),
                    turns: turns.clone(),
                    session_id: session_id.clone(),
                    client: Arc::clone(&client),
                    clients: clients.clone(),
                    auto_approve,
                    remote: remote.clone(),
                    turn_tasks,
                    context,
                }));
                return Ok(StopReason::EndTurn);
            }
        }
        let harness_reason = context
            .lifecycle
            .stop_reason
            .as_ref()
            .map(ToString::to_string);
        Ok(acp_stop_reason(
            turn.cancel_token().is_cancelled(),
            harness_reason.as_deref(),
        ))
    })
    .await;
    {
        let mut state = state.lock().await;
        state.end_turn_identity(&turn_id);
        state.enter_idle();
        if state.active_turn_steerable_session.as_deref() == Some(session_id.as_str()) {
            state.active_turn_steerable_session = None;
        }
    }
    result
}

/// `_rustcode/session/activity`: what a thread does outside a prompt the
/// client sent. `waiting` when a turn parks on background commands
/// (`background` of them), `running` when their completion wakes it, `idle`
/// when that continuation ends. Without it the app showed nothing while a
/// woken turn worked.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcNotification,
)]
#[notification(method = "_rustcode/session/activity")]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionActivityNotification {
    pub session_id: String,
    pub state: String,
    pub background: usize,
}

/// `_rustcode/session/childActivity`: what the processes a harness started
/// are doing while its turn runs, sampled every 30 s
/// (`harness/child_activity.rs`). A build that prints nothing for minutes still
/// uses CPU, which the app's stall notice counts as progress. `processes` is 0
/// once the last child ended; `activeAgoMs` is how long ago the tree last
/// added CPU, absent while it has not.
#[derive(
    Debug, Clone, serde::Serialize, serde::Deserialize, agent_client_protocol::JsonRpcNotification,
)]
#[notification(method = "_rustcode/session/childActivity")]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionChildActivityNotification {
    pub session_id: String,
    pub processes: usize,
    pub cpu_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub busiest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_ago_ms: Option<u64>,
}

fn send_activity(clients: &SessionClients, session_id: &str, state: &str, background: usize) {
    debug_assert_eq!(clients.session_id(), session_id);
    let _ = clients.activity(state, background);
}

/// A turn parked on background commands, resumed once they finish.
struct BackgroundWakeup {
    lease: Option<std::fs::File>,
    state: Arc<Mutex<crate::app::AppState>>,
    cwd: PathBuf,
    /// Gone once the session closes, which ends the wait.
    turns: std::sync::Weak<super::session::SessionTurnState>,
    session_id: String,
    client: Arc<reqwest::Client>,
    clients: SessionClients,
    auto_approve: bool,
    remote: Option<super::remote::RemoteManager>,
    turn_tasks: BackgroundTurnTasks,
    context: crate::network::TurnContext,
}

/// How often a parked turn checks its background commands.
const BACKGROUND_WAKEUP_POLL: std::time::Duration = std::time::Duration::from_millis(250);

/// Wait for the commands `wakeup` is owed, then continue its turn under the
/// session's turn gate, streaming to the client as a prompt would. A prompt
/// sent meanwhile runs first; the continuation waits for it.
fn resume_after_background(
    wakeup: BackgroundWakeup,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(resume_after_background_inner(wakeup))
}

async fn resume_after_background_inner(mut wakeup: BackgroundWakeup) {
    let task_manager = crate::tools::background_task_manager();
    let session_id = wakeup.session_id.clone();
    loop {
        tokio::time::sleep(BACKGROUND_WAKEUP_POLL).await;
        if wakeup.turns.upgrade().is_none() {
            return;
        }
        let live = task_manager
            .list(&session_id)
            .into_iter()
            .map(|task| task.id.to_string())
            .collect::<HashSet<_>>();
        wakeup.turn_tasks.observe_finished(&live);
        if wakeup.turn_tasks.complete() {
            break;
        }
    }
    let Some(turns) = wakeup.turns.upgrade() else {
        return;
    };
    let scheduled = turns.schedule();
    drop(turns);
    let turn = scheduled.begin().await;
    let _status = crate::threads::status::turn(&session_id);
    let _live = wakeup
        .clients
        .begin_turn(wakeup.state.lock().await.history.len(), None);
    send_activity(&wakeup.clients, &session_id, "running", 0);
    let mut parked_again = false;
    let turn_id = {
        let mut state = wakeup.state.lock().await;
        state.status = crate::app::AppStatus::Streaming;
        state.current_turn_started_at = Some(std::time::Instant::now());
        state.begin_turn_identity()
    };
    let state = Arc::clone(&wakeup.state);
    crate::logger::scope_session(session_id.clone(), async {
        crate::tools::set_active_session_id(Some(session_id.clone()));
        crate::sessions::set_active_session_id(&session_id);
        crate::tools::set_active_workspace_context(
            state.lock().await.workspace_root.clone(),
            Some(wakeup.cwd.clone()),
            false,
            None,
        );
        let policy = Arc::new(AcpPolicy {
            clients: wakeup.clients.clone(),
            session_id: session_id.clone(),
            auto_approve: wakeup.auto_approve,
        });
        let stream_buffer = Arc::new(Mutex::new(crate::network::StreamBuffer::new()));
        let (events, mut receiver) = crate::network::AgentUiEventSender::channel();
        let mut event_stream = AcpEventStream::new().with_cwd(wakeup.cwd.clone());
        let context = run_prompt_continuation(
            &wakeup.client,
            &state,
            turn.cancel_token(),
            &policy,
            &stream_buffer,
            String::new(),
            events,
            &mut receiver,
            &wakeup.clients,
            &session_id,
            &mut event_stream,
            wakeup.context,
            wakeup.remote.as_ref(),
        )
        .await;
        // Parked again on a later command: wait for that one in turn.
        if let Ok(context) = context
            && matches!(
                context.lifecycle.stop_reason,
                Some(crate::network::lifecycle::StopReason::BackgroundPending)
            )
            && !turn.cancel_token().is_cancelled()
        {
            let mut turn_tasks = BackgroundTurnTasks {
                existing: wakeup.turn_tasks.pending,
                pending: HashSet::new(),
                terminal: HashSet::new(),
            };
            turn_tasks.observe_live_tasks(task_manager, &session_id);
            if !turn_tasks.pending.is_empty() {
                parked_again = true;
                send_activity(
                    &wakeup.clients,
                    &session_id,
                    "waiting",
                    turn_tasks.pending.len(),
                );
                tokio::spawn(resume_after_background(BackgroundWakeup {
                    state: Arc::clone(&state),
                    lease: wakeup.lease,
                    cwd: wakeup.cwd.clone(),
                    turns: wakeup.turns.clone(),
                    session_id: session_id.clone(),
                    client: Arc::clone(&wakeup.client),
                    clients: wakeup.clients.clone(),
                    auto_approve: wakeup.auto_approve,
                    remote: wakeup.remote.clone(),
                    turn_tasks,
                    context,
                }));
            }
        }
    })
    .await;
    if !parked_again {
        send_activity(&wakeup.clients, &session_id, "idle", 0);
    }
    let mut state = state.lock().await;
    state.end_turn_identity(&turn_id);
    state.enter_idle();
}

fn drain_task_events(
    task_events: &Arc<std::sync::Mutex<Receiver<TaskEvent>>>,
    terminal_backlog: &Arc<std::sync::Mutex<VecDeque<TaskEvent>>>,
) -> Vec<TaskEvent> {
    let receiver = task_events.lock().expect("ACP task event mutex poisoned");
    let mut events = Vec::new();
    while let Ok(event) = receiver.try_recv() {
        events.push(event);
    }
    drop(receiver);
    let mut backlog = terminal_backlog
        .lock()
        .expect("ACP terminal backlog mutex poisoned");
    let mut seen = events
        .iter()
        .map(|event| event.task_id().to_string())
        .collect::<HashSet<_>>();
    while let Some(event) = backlog.pop_front() {
        if seen.insert(event.task_id().to_string()) {
            events.push(event);
        }
    }
    events
}

async fn run_prompt_turn<P: crate::network::policy::TurnPolicy + 'static>(
    client: &Arc<reqwest::Client>,
    state: &Arc<Mutex<crate::app::AppState>>,
    cancel_token: &tokio_util::sync::CancellationToken,
    policy: &Arc<P>,
    stream_buffer: &Arc<Mutex<crate::network::StreamBuffer>>,
    text: String,
    events: crate::network::AgentUiEventSender,
    receiver: &mut crate::network::AgentUiEventReceiver,
    clients: &SessionClients,
    session_id: &str,
    event_stream: &mut AcpEventStream,
    remote: Option<&super::remote::RemoteManager>,
    first_response: bool,
) -> Result<crate::network::TurnContext, agent_client_protocol::Error> {
    forward_prompt_run(
        crate::network::ui_adapter::run_agent_turn_with_events_for_acp(
            client,
            state,
            cancel_token,
            policy,
            stream_buffer,
            text,
            events,
        ),
        receiver,
        clients,
        session_id,
        event_stream,
        state,
        cancel_token,
        remote,
        first_response,
    )
    .await
}

async fn run_prompt_continuation<P: crate::network::policy::TurnPolicy + 'static>(
    client: &Arc<reqwest::Client>,
    state: &Arc<Mutex<crate::app::AppState>>,
    cancel_token: &tokio_util::sync::CancellationToken,
    policy: &Arc<P>,
    stream_buffer: &Arc<Mutex<crate::network::StreamBuffer>>,
    text: String,
    events: crate::network::AgentUiEventSender,
    receiver: &mut crate::network::AgentUiEventReceiver,
    clients: &SessionClients,
    session_id: &str,
    event_stream: &mut AcpEventStream,
    context: crate::network::TurnContext,
    remote: Option<&super::remote::RemoteManager>,
) -> Result<crate::network::TurnContext, agent_client_protocol::Error> {
    forward_prompt_run(
        crate::network::ui_adapter::run_agent_turn_with_events_and_context_for_acp(
            client,
            state,
            cancel_token,
            policy,
            stream_buffer,
            text,
            events,
            context,
        ),
        receiver,
        clients,
        session_id,
        event_stream,
        state,
        cancel_token,
        remote,
        false,
    )
    .await
}

async fn forward_prompt_run<F>(
    run: F,
    receiver: &mut crate::network::AgentUiEventReceiver,
    clients: &SessionClients,
    session_id: &str,
    event_stream: &mut AcpEventStream,
    state: &Arc<Mutex<crate::app::AppState>>,
    cancel_token: &tokio_util::sync::CancellationToken,
    remote: Option<&super::remote::RemoteManager>,
    mut first_response: bool,
) -> Result<crate::network::TurnContext, agent_client_protocol::Error>
where
    F: std::future::Future<Output = crate::network::TurnContext>,
{
    use crate::network::AgentUiEvent;
    let mut run = Box::pin(run);
    let deadline = tokio::time::sleep(crate::threads::status::FIRST_RESPONSE_TIMEOUT);
    tokio::pin!(deadline);
    let mut timed_out = false;
    let mut title_tracker =
        SessionTitleTracker::new(crate::sessions::load_session_title(session_id));
    let asked = super::questions::AskedQuestions::default();
    let context = loop {
        tokio::select! {
            context = &mut run => break context,
            () = &mut deadline, if timed_out || (first_response && !cancel_token.is_cancelled()) => {
                if timed_out {
                    break crate::network::TurnContext::default();
                }
                timed_out = true;
                cancel_token.cancel();
                deadline.as_mut().reset(tokio::time::Instant::now() + std::time::Duration::from_secs(5));
            }
            event = receiver.recv() => {
                let Some(event) = event else { continue };
                if matches!(&event, AgentUiEvent::TextDelta { text } if !text.is_empty())
                    || matches!(&event, AgentUiEvent::ToolStarted { .. }
                        | AgentUiEvent::ApprovalRequested { .. }
                        | AgentUiEvent::QuestionRequested { .. }
                        | AgentUiEvent::RoundCompleted { .. })
                {
                    first_response = false;
                }
                let abort_background = matches!(
                    &event,
                    crate::network::AgentUiEvent::Cancelled { ..}
                ) || {
                    #[cfg(test)]
                    {
                        matches!(&event, crate::network::AgentUiEvent::Error { .. })
                    }
                    #[cfg(not(test))]
                    {
                        false
                    }
                };
                if abort_background {
                    crate::tools::abort_background_starts(session_id);
                }
                if matches!(&event, crate::network::AgentUiEvent::QuestionRequested { .. }) {
                    ask_pending_questions(clients, session_id, state, cancel_token, &asked)?;
                }
                let title_update = title_tracker.observe_event(&event, session_id);
                if let Some(remote) = remote {
                    remote.observe(session_id, &event);
                }
                send_updates(clients, session_id, event_stream.updates(event))?;
                if let Some(update) = title_update {
                    send_updates(clients, session_id, vec![update])?;
                }
            }
        }
    };
    if timed_out {
        crate::threads::status::first_response_timed_out(session_id);
        return Err(agent_client_protocol::Error::internal_error()
            .data("No response to the first message within two minutes."));
    }
    while let Ok(event) = receiver.try_recv() {
        if matches!(
            &event,
            crate::network::AgentUiEvent::QuestionRequested { .. }
        ) {
            ask_pending_questions(clients, session_id, state, cancel_token, &asked)?;
        }
        let title_update = title_tracker.observe_event(&event, session_id);
        if let Some(remote) = remote {
            remote.observe(session_id, &event);
        }
        send_updates(clients, session_id, event_stream.updates(event))?;
        if let Some(update) = title_update {
            send_updates(clients, session_id, vec![update])?;
        }
    }
    if let Some(title) = crate::sessions::load_session_title(session_id)
        && let Some(update) = title_tracker.observe_title(Some(title))
    {
        send_updates(clients, session_id, vec![update])?;
    }
    // Every run (the turn and each background continuation) ends with the
    // session's context and token usage, so the client's meter stays current.
    let usage = super::usage::usage_update(&*state.lock().await);
    send_updates(clients, session_id, vec![usage])?;
    Ok(context)
}

/// Forward the questions the turn is waiting on to the client. The question
/// is read from state, not from the event, so a stale event cannot pair old
/// text with a newer question's id.
fn ask_pending_questions(
    clients: &SessionClients,
    session_id: &str,
    state: &Arc<Mutex<crate::app::AppState>>,
    cancel_token: &tokio_util::sync::CancellationToken,
    asked: &super::questions::AskedQuestions,
) -> Result<(), agent_client_protocol::Error> {
    super::questions::spawn_question_requests(
        clients,
        session_id,
        Arc::clone(state),
        cancel_token.clone(),
        Arc::clone(asked),
    )
}

#[cfg(test)]
mod tests {
    use super::{BackgroundTurnTasks, SessionTitleTracker, drain_task_events, prompt_input_with};
    use agent_client_protocol::schema::v1::{ContentBlock, ImageContent, TextContent};
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use rustcode_tasks::TaskEvent;
    use std::collections::{HashSet, VecDeque};
    use std::path::PathBuf;
    use std::sync::Arc;

    fn image(bytes: &[u8], mime: &str) -> ContentBlock {
        ContentBlock::Image(ImageContent::new(STANDARD.encode(bytes), mime))
    }

    #[test]
    fn image_blocks_become_markers_in_block_order() {
        let mut saved = Vec::new();
        let prompt = vec![
            ContentBlock::Text(TextContent::new("compare")),
            image(b"png", "image/png"),
            ContentBlock::Text(TextContent::new("with")),
            image(b"jpg", "image/JPEG"),
            image(b"gif", "image/gif"),
            image(b"webp", "image/webp"),
        ];
        let input = prompt_input_with(&prompt, |bytes, extension| {
            saved.push((bytes.to_vec(), extension.to_string()));
            Ok(PathBuf::from(format!("/a/{}.{extension}", saved.len())))
        })
        .unwrap();
        assert_eq!(
            input.text,
            "compare\n![image](file:///a/1.png)\nwith\n![image](file:///a/2.jpg)\n\
             ![image](file:///a/3.gif)\n![image](file:///a/4.webp)\n"
        );
        assert_eq!(saved[1], (b"jpg".to_vec(), "jpg".to_string()));
    }

    #[test]
    fn text_only_prompt_has_no_images() {
        let prompt = vec![ContentBlock::Text(TextContent::new("hi"))];
        let input = prompt_input_with(&prompt, |_, _| unreachable!()).unwrap();
        assert_eq!(input.text, "hi");
    }

    #[test]
    fn rejects_unsupported_oversized_and_malformed_images() {
        let save = |_: &[u8], _: &str| -> std::io::Result<PathBuf> { unreachable!() };
        assert!(
            prompt_input_with(&[image(b"x", "image/tiff")], save)
                .unwrap_err()
                .contains("unsupported image type")
        );
        let huge = ContentBlock::Image(ImageContent::new(
            "A".repeat(super::MAX_ENCODED_IMAGE_LEN + 4),
            "image/png",
        ));
        assert!(
            prompt_input_with(&[huge], save)
                .unwrap_err()
                .contains("20 MiB")
        );
        let malformed = ContentBlock::Image(ImageContent::new("not base64!", "image/png"));
        assert!(
            prompt_input_with(&[malformed], save)
                .unwrap_err()
                .contains("base64")
        );
    }

    #[test]
    fn the_first_prompt_names_the_session_and_a_saved_title_stays() {
        let session_id = format!("acp-title-{}", std::process::id());
        let mut state = crate::app::AppState::new();
        super::record_prompt(&mut state, &session_id, "Fix the login redirect");
        assert_eq!(
            crate::sessions::load_session_title(&session_id).as_deref(),
            Some("Fix the login redirect")
        );

        crate::sessions::save_session_title(&session_id, "Named by hand");
        super::record_prompt(&mut state, &session_id, "a later prompt");
        assert_eq!(
            crate::sessions::load_session_title(&session_id).as_deref(),
            Some("Named by hand")
        );
    }

    #[test]
    fn title_tracker_emits_protocol_updates_when_persisted_title_changes() {
        let mut tracker = SessionTitleTracker::new(None);

        let update = tracker
            .observe_title(Some("Initial project title".to_owned()))
            .expect("new title should be announced");
        assert_eq!(
            serde_json::to_value(update).unwrap(),
            serde_json::json!({
                "sessionUpdate": "session_info_update",
                "title": "Initial project title"
            })
        );
        assert!(
            tracker
                .observe_title(Some("Initial project title".to_owned()))
                .is_none()
        );

        let update = tracker
            .observe_title(Some("Refined project title".to_owned()))
            .expect("changed title should be announced");
        assert_eq!(
            serde_json::to_value(update).unwrap()["title"],
            "Refined project title"
        );
    }

    #[test]
    fn a_parked_turn_wakes_once_its_tasks_leave_the_live_list() {
        let mut tracker = BackgroundTurnTasks {
            existing: HashSet::new(),
            pending: ["build".to_owned(), "tests".to_owned()]
                .into_iter()
                .collect(),
            terminal: HashSet::new(),
        };
        let live = |ids: &[&str]| {
            ids.iter()
                .map(|id| (*id).to_owned())
                .collect::<HashSet<_>>()
        };
        tracker.observe_finished(&live(&["build", "tests", "server"]));
        assert!(!tracker.complete());
        tracker.observe_finished(&live(&["tests", "server"]));
        assert!(!tracker.complete(), "one owed task still runs");
        // A server the turn is not owed keeps running; it does not hold it.
        tracker.observe_finished(&live(&["server"]));
        assert!(tracker.complete());
    }

    #[test]
    fn queued_completion_is_drained_before_a_new_prompt() {
        let (sender, receiver) = std::sync::mpsc::sync_channel(2);
        sender
            .send(TaskEvent::Finished {
                id: "previous-task".into(),
                session_id: "session".into(),
                call_id: None,
                command: "cargo test".to_owned(),
                notify_on_complete: true,
                output: Ok(rustcode_command::CommandOutput {
                    success: true,
                    exit_code: Some(0),
                    signal: None,
                    downstream_consumer_terminated: false,
                    stdout: Default::default(),
                    stderr: Default::default(),
                }),
            })
            .unwrap();
        let events = drain_task_events(
            &Arc::new(std::sync::Mutex::new(receiver)),
            &Arc::new(std::sync::Mutex::new(VecDeque::new())),
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].task_id().as_str(), "previous-task");
        assert!(events[0].is_terminal());
    }
}

pub(super) fn send_updates(
    clients: &SessionClients,
    session_id: &str,
    updates: Vec<SessionUpdate>,
) -> Result<(), agent_client_protocol::Error> {
    for update in updates {
        let pending_call_id = match &update {
            SessionUpdate::ToolCallUpdate(update)
                if update.fields.status
                    == Some(agent_client_protocol::schema::v1::ToolCallStatus::InProgress) =>
            {
                Some(update.tool_call_id.to_string())
            }
            _ => None,
        };
        debug_assert_eq!(clients.session_id(), session_id);
        let result = clients.update(update);
        if pending_call_id.is_some() {
            // The pending history result is the start barrier: release only
            // after its ACP notification was accepted by the connections.
            crate::tools::release_background_start(
                pending_call_id.as_deref().expect("pending call ID missing"),
            );
        }
        result?;
    }
    Ok(())
}
