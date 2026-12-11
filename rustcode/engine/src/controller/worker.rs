use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use rustcode_tasks::TaskSubscription;
use tokio::sync::{Mutex, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::app::AppState;

use super::*;

/// Starts the UI-neutral session worker on the supplied Tokio runtime.
pub struct InteractiveController;

impl InteractiveController {
    pub fn spawn(
        tokio_handle: &tokio::runtime::Handle,
        launch_dir: PathBuf,
    ) -> (ControllerHandle, mpsc::UnboundedReceiver<ControllerEvent>) {
        let (command_sender, command_receiver) = mpsc::unbounded_channel();
        let (update_sender, update_receiver) = mpsc::unbounded_channel();
        tokio_handle.spawn(controller_worker(
            command_receiver,
            update_sender,
            launch_dir,
        ));
        (ControllerHandle::new(command_sender), update_receiver)
    }
}

pub(super) struct ActiveSession {
    pub(super) generation: u64,
    pub(super) state: Arc<Mutex<AppState>>,
    pub(super) cancel_token: CancellationToken,
    pub(super) turn_task: Option<JoinHandle<()>>,
}

async fn controller_worker(
    mut commands: mpsc::UnboundedReceiver<Command>,
    updates: mpsc::UnboundedSender<ControllerEvent>,
    launch_dir: PathBuf,
) {
    let mut active: Option<ActiveSession> = None;
    let mut generation = 0;
    let mut auto_approve = true;
    let client = crate::http_client::shared_http_client().clone();
    let (provider_auth_sender, mut provider_auth_receiver) = mpsc::unbounded_channel::<(
        u64,
        String,
        anyhow::Result<crate::provider_auth::AuthCommandResult>,
    )>();
    let mut task_subscriptions = HashMap::<String, TaskSubscription>::new();
    let mut task_poll = tokio::time::interval(std::time::Duration::from_millis(25));
    task_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let _ = updates.send(ControllerEvent {
        generation,
        update: ControllerUpdate::Snapshot(empty_snapshot(generation, auto_approve)),
    });

    loop {
        poll_background_events(&mut active, &mut task_subscriptions, &client, &updates).await;
        tokio::select! {
            command = commands.recv() => {
                let Some(command) = command else { break };
                match command {
            Command::Shutdown => {
                if let Some(session) = active.take() {
                    retire_session(session, &updates).await;
                }
                break;
            }
            Command::StartNew(workspace) => {
                let workspace = workspace.canonicalize().ok().filter(|path| path.is_dir());
                let Some(workspace) = workspace else {
                    send_error(
                        &updates,
                        generation,
                        ControllerError::InvalidWorkspace(
                            "workspace must be an existing directory".to_owned(),
                        ),
                    );
                    continue;
                };
                if let Some(previous) = active.take() {
                    retire_session(previous, &updates).await;
                }
                generation += 1;
                let mut state = AppState::new_with_workspace_session(&workspace, None);
                state.workspace_root = Some(workspace.clone());
                state.task_working_directory = Some(workspace.clone());
                persist_session_workspace(&state.active_session_id, &workspace);
                // Native frontends do not have the TUI confirmation overlay.
                state.auto_confirm = auto_approve;
                let session = ActiveSession {
                    generation,
                    state: Arc::new(Mutex::new(state)),
                    cancel_token: CancellationToken::new(),
                    turn_task: None,
                };
                send_snapshot(&updates, generation, &session.state).await;
                active = Some(session);
            }
            Command::Resume {
                session_id,
                workspace,
            } => {
                let Some(workspace) = workspace.canonicalize().ok().filter(|path| path.is_dir())
                else {
                    send_error(
                        &updates,
                        generation,
                        ControllerError::InvalidWorkspace(
                            "workspace must be an existing directory".to_owned(),
                        ),
                    );
                    continue;
                };
                let Some(meta) = crate::sessions::session_meta_by_id(&session_id) else {
                    send_error(
                        &updates,
                        generation,
                        ControllerError::Session(format!("session not found: {session_id}")),
                    );
                    continue;
                };
                if crate::sessions::load_session_file(&meta.path).is_empty() {
                    send_error(
                        &updates,
                        generation,
                        ControllerError::Session(format!("session has no history: {session_id}")),
                    );
                    continue;
                }
                if let Some(previous) = active.take() {
                    retire_session(previous, &updates).await;
                }
                let mut state = AppState::new_with_workspace_session(&workspace, Some(&session_id));
                state.workspace_root = Some(workspace.clone());
                state.task_working_directory = Some(workspace.clone());
                if let Err(error) = crate::app::session_controller::SessionController::default()
                    .resume(
                        &mut state,
                        crate::app::SessionAction::Id(session_id.clone()),
                    )
                {
                    send_error(
                        &updates,
                        generation,
                        ControllerError::Session(error.to_string()),
                    );
                    continue;
                }
                let restored = crate::sessions::load_session_model(&session_id)
                    .is_some_and(|saved| state.apply_session_model(&saved));
                if !restored
                    && let Some(profile_name) = crate::sessions::load_session_settings(&session_id)
                        .map(|settings| settings.active_profile)
                {
                    restore_session_profile(&mut state, &profile_name);
                }
                generation += 1;
                state.auto_confirm = auto_approve;
                persist_session_workspace(&state.active_session_id, &workspace);
                let session = ActiveSession {
                    generation,
                    state: Arc::new(Mutex::new(state)),
                    cancel_token: CancellationToken::new(),
                    turn_task: None,
                };
                send_snapshot(&updates, generation, &session.state).await;
                active = Some(session);
            }
            Command::Submit(prompt) => {
                let Some(session) = active.as_mut() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                if let Some(command) = super::native_commands::parse(&prompt) {
                    run_native_slash(command, session, &mut generation, &updates, &provider_auth_sender).await;
                    continue;
                }
                match queue_prompt(&session.state, prompt).await {
                    QueuePrompt::Empty => {
                        send_snapshot(&updates, session.generation, &session.state).await;
                    }
                    QueuePrompt::Queued => {
                        send_snapshot(&updates, session.generation, &session.state).await;
                    }
                    QueuePrompt::Start(lease, starting_history_len) => {
                        session.turn_task = Some(spawn_turn(
                            session.generation,
                            Arc::clone(&session.state),
                            session.cancel_token.clone(),
                            client.clone(),
                            lease,
                            starting_history_len,
                            updates.clone(),
                        ));
                    }
                }
            }
            Command::SubmitWithMode { prompt, mode } => {
                let Some(session) = active.as_mut() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                if let Some(command) = super::native_commands::parse(&prompt) {
                    run_native_slash(command, session, &mut generation, &updates, &provider_auth_sender).await;
                    continue;
                }
                match queue_prompt_with_mode(&session.state, prompt, mode).await {
                    QueuePrompt::Empty | QueuePrompt::Queued => {
                        send_snapshot(&updates, session.generation, &session.state).await;
                    }
                    QueuePrompt::Start(lease, starting_history_len) => {
                        session.turn_task = Some(spawn_turn(
                            session.generation,
                            Arc::clone(&session.state),
                            session.cancel_token.clone(),
                            client.clone(),
                            lease,
                            starting_history_len,
                            updates.clone(),
                        ));
                    }
                }
            }
            Command::RestorePendingPrompt(prompt) => {
                let Some(session) = active.as_ref() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                let mut state = session.state.lock().await;
                if !pending_prompt_targets(session.generation, &state, &prompt) {
                    drop(state);
                    send_snapshot(&updates, session.generation, &session.state).await;
                    continue;
                }
                let mode = match prompt.kind {
                    PendingPromptKind::Steer => crate::app::DraftSubmitMode::Steer,
                    PendingPromptKind::Queue => crate::app::DraftSubmitMode::Queue,
                };
                let removed =
                    state.remove_pending_user_prompt(mode, prompt.position, &prompt.text);
                drop(state);
                if let Some(text) = removed {
                    let mut restored = prompt;
                    restored.text = text;
                    let _ = updates.send(ControllerEvent {
                        generation: session.generation,
                        update: ControllerUpdate::PromptRestored(restored),
                    });
                }
                send_snapshot(&updates, session.generation, &session.state).await;
            }
            Command::RemovePendingPrompt(prompt) => {
                let Some(session) = active.as_ref() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                let mut state = session.state.lock().await;
                if !pending_prompt_targets(session.generation, &state, &prompt) {
                    drop(state);
                    send_snapshot(&updates, session.generation, &session.state).await;
                    continue;
                }
                let mode = match prompt.kind {
                    PendingPromptKind::Steer => crate::app::DraftSubmitMode::Steer,
                    PendingPromptKind::Queue => crate::app::DraftSubmitMode::Queue,
                };
                state.remove_pending_user_prompt(mode, prompt.position, &prompt.text);
                drop(state);
                send_snapshot(&updates, session.generation, &session.state).await;
            }
            Command::Cancel => {
                crate::provider_auth::github_copilot::cancel_login();
                if let Some(session) = active.as_mut() {
                    cancel_active_turn(session, &updates).await;
                } else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                }
            }
            Command::CancelTurn { turn_id } => {
                let Some(session) = active.as_mut() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                if cancel_turn_for_turn(&session.state, &session.cancel_token, &turn_id).await {
                    cancel_active_turn(session, &updates).await;
                } else {
                    send_error(&updates, session.generation, ControllerError::StaleTurn);
                }
            }
            Command::SaveConfig => {
                if let Some(session) = active.as_ref() {
                    let state = session.state.lock().await;
                    super::config::save_config(&state.config);
                    send_snapshot_locked(&updates, session.generation, &state);
                } else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                }
            }
            Command::StopBackgroundTask {
                session_id,
                task_id,
            } => {
                stop_background_tasks(&session_id, task_id.as_deref());
                if let Some(session) = active.as_ref() {
                    let state = session.state.lock().await;
                    if state.active_session_id == session_id {
                        send_snapshot_locked(&updates, session.generation, &state);
                    }
                }
            }
            Command::SetAutoApprove(enabled) => {
                auto_approve = enabled;
                if let Some(session) = active.as_ref() {
                    let mut state = session.state.lock().await;
                    state.auto_confirm = enabled;
                    send_snapshot_locked(&updates, session.generation, &state);
                } else {
                    let _ = updates.send(ControllerEvent {
                        generation,
                        update: ControllerUpdate::Snapshot(sessionless_snapshot(
                            generation, auto_approve, &launch_dir,
                        )),
                    });
                }
            }
            Command::SelectModel(model) => {
                let Some(session) = active.as_ref() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                let mut state = session.state.lock().await;
                if let Some((model_name, api_base_url, profile_name)) = state
                    .config
                    .models
                    .iter()
                    .find(|profile| profile.name == model)
                    .or_else(|| state.config.models.iter().find(|profile| profile.model == model))
                    .map(|profile| {
                        (
                            profile.model.clone(),
                            profile.url.clone(),
                            profile.name.clone(),
                        )
                    })
                {
                    state.model_name = model_name;
                    state.api_base_url = api_base_url;
                    state.config.use_profile_for_session(profile_name.clone());
                    state.record_session_model();
                    crate::sessions::record_session_settings_for_profile(
                        &state.active_session_id,
                        &state.config,
                        &profile_name,
                    );
                    send_snapshot_locked(&updates, session.generation, &state);
                } else {
                    send_error(&updates, session.generation, ControllerError::Model(model));
                }
            }
            Command::ListSessions => {
                if let Some(session) = active.as_ref() {
                    let state = session.state.lock().await;
                    // The active transcript is added to this snapshot even
                    // before its queued history write has reached disk. Make
                    // it resumable before advertising it as a saved session.
                    if crate::sessions::session_has_content(&state.history) {
                        crate::sessions::save_session_history(
                            &state.active_session_id,
                            &state.history,
                        );
                        crate::sessions::flush_history();
                    }
                    // Same store listing the TUI picker uses; the desktop shell
                    // is the documented exception that renders the result per
                    // project and asks for the resume folder instead of
                    // filtering the list down to one (#1533).
                    let sessions = crate::app::actions::build_session_list(&state);
                    let mut snapshot = ControllerSnapshot::from_state(session.generation, &state);
                    snapshot.sessions = sessions
                        .into_iter()
                        .map(|session| SessionChoice::from_meta(&session))
                        .collect();
                    if crate::sessions::session_has_content(&state.history) {
                        snapshot
                            .sessions
                            .retain(|choice| choice.id != state.active_session_id);
                        snapshot.sessions.insert(
                            0,
                            SessionChoice {
                                id: state.active_session_id.clone(),
                                title: crate::sessions::load_session_title(&state.active_session_id)
                                    .unwrap_or_else(|| crate::sessions::session_title(&state.history)),
                                when: state
                                    .history
                                    .last()
                                    .map(|message| message.timestamp.clone())
                                    .unwrap_or_default(),
                                message_count: state.history.len(),
                                workspace: state
                                    .task_working_directory
                                    .clone()
                                    .or_else(|| state.effective_workspace_root()),
                            },
                        );
                    }
                    let _ = updates.send(ControllerEvent {
                        generation: session.generation,
                        update: ControllerUpdate::Snapshot(snapshot),
                    });
                } else {
                    let snapshot = sessionless_snapshot(generation, auto_approve, &launch_dir);
                    let _ = updates.send(ControllerEvent {
                        generation,
                        update: ControllerUpdate::Snapshot(snapshot),
                    });
                }
            }
            Command::AnswerQuestion(answer) => {
                let Some(session) = active.as_mut() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                match answer_question(&session.state, &mut session.cancel_token, answer).await {
                    Ok(()) => send_snapshot(&updates, session.generation, &session.state).await,
                    Err(error) => send_error(&updates, session.generation, error),
                }
            }
            Command::AnswerQuestionFor { question_id, reply } => {
                let Some(session) = active.as_ref() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                match apply_question_answer_for_question(&session.state, &question_id, reply).await
                {
                    Ok(()) => send_snapshot(&updates, session.generation, &session.state).await,
                    Err(QuestionRejection::Stale) => {
                        send_error(&updates, session.generation, ControllerError::StaleQuestion);
                    }
                    Err(QuestionRejection::Invalid(detail)) => send_error(
                        &updates,
                        session.generation,
                        ControllerError::InvalidAnswer(detail),
                    ),
                }
            }
            Command::Approval(_choice) => {
                let Some(session) = active.as_ref() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                send_error(
                    &updates,
                    session.generation,
                    ControllerError::Provider(
                        "approval decision requires the reviewed batch identity".to_owned(),
                    ),
                );
            }
            Command::ApprovalBatch { batch_id, choice } => {
                let Some(session) = active.as_mut() else {
                    send_error(&updates, generation, ControllerError::NoActiveSession);
                    continue;
                };
                match apply_approval(
                    &session.state,
                    &mut session.cancel_token,
                    &batch_id,
                    choice,
                )
                .await
                {
                    Ok(()) => send_snapshot(&updates, session.generation, &session.state).await,
                    Err(error) => send_error(&updates, session.generation, error),
                }
            }
                }
            }
            auth_result = provider_auth_receiver.recv() => {
                let Some((auth_generation, session_id, result)) = auth_result else {
                    continue;
                };
                let Some(session) = active.as_mut() else {
                    continue;
                };
                if session.generation != auth_generation {
                    continue;
                }
                let mut state = session.state.lock().await;
                if state.active_session_id != session_id {
                    continue;
                }
                finish_native_provider_auth(&mut state, result);
                send_snapshot_locked(&updates, session.generation, &state);
            }
            _ = task_poll.tick() => {}
        }
    }
    if let Some(session) = active {
        retire_session(session, &updates).await;
    }
}

async fn run_native_slash(
    command: super::native_commands::NativeSlashCommand,
    session: &mut ActiveSession,
    generation: &mut u64,
    updates: &mpsc::UnboundedSender<ControllerEvent>,
    provider_auth_sender: &mpsc::UnboundedSender<(
        u64,
        String,
        anyhow::Result<crate::provider_auth::AuthCommandResult>,
    )>,
) {
    use super::native_commands::{HELP, NativeSlashCommand};

    match command {
        NativeSlashCommand::New | NativeSlashCommand::Clear => {
            crate::provider_auth::github_copilot::cancel_login();
            if session.turn_task.is_some() {
                cancel_active_turn_inner(session, updates, false).await;
            }
            let mut state = session.state.lock().await;
            if let Err(error) =
                crate::app::session_controller::SessionController::default().start_fresh(&mut state)
            {
                send_error(
                    updates,
                    session.generation,
                    ControllerError::Session(error.to_string()),
                );
                return;
            }
            *generation += 1;
            session.generation = *generation;
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Cancel => {
            crate::provider_auth::github_copilot::cancel_login();
            if session.turn_task.is_some() {
                cancel_active_turn(session, updates).await;
            } else {
                let mut state = session.state.lock().await;
                state.set_notice("No active turn to stop.");
                send_snapshot_locked(updates, session.generation, &state);
            }
        }
        NativeSlashCommand::Help => {
            let mut state = session.state.lock().await;
            state.set_notice(HELP);
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Info => {
            let mut state = session.state.lock().await;
            let snapshot = ControllerSnapshot::from_state(session.generation, &state);
            let session_id = snapshot.session_id.as_deref().unwrap_or("none");
            let model = snapshot.selected_model.as_deref().unwrap_or("unknown");
            let turn = if snapshot.turn_active {
                "active"
            } else {
                "inactive"
            };
            state.set_notice(format!(
                "Session: {session_id}\nModel: {model}\nTurn: {turn}\nQueue: {}",
                snapshot.queued_count
            ));
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Context => {
            let mut state = session.state.lock().await;
            let context = super::ContextSummary::from_state(&state);
            let source = if context.provider_counted {
                "provider-counted"
            } else {
                "estimated"
            };
            state.set_notice(format!(
                "Context: {} of {} tokens · {}% left ({source})\nUser: {}\nAssistant: {}\nTools: {}\nSystem, tool definitions and skills: {}",
                context.used_tokens,
                context.context_window,
                context.remaining_percent(),
                context.user_tokens,
                context.assistant_tokens,
                context.tool_tokens,
                context.overhead_tokens(),
            ));
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Perf => {
            let mut state = session.state.lock().await;
            let report = state
                .last_turn_performance
                .as_ref()
                .map(|perf| perf.report())
                .unwrap_or_else(|| "No turn telemetry available yet.".into());
            state.set_notice(report);
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Status => {
            let mut state = session.state.lock().await;
            let report = native_status_report(&state);
            state.set_notice(report);
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Usage => {
            let mut state = session.state.lock().await;
            let report = native_usage_report(&state);
            state.set_notice(report);
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::ProviderAuth(input) => {
            let (config, session_id) = {
                let mut state = session.state.lock().await;
                state.set_notice("Provider authentication is running…");
                send_snapshot_locked(updates, session.generation, &state);
                (state.config.clone(), state.active_session_id.clone())
            };
            let auth_generation = session.generation;
            let sender = provider_auth_sender.clone();
            let auth_state = session.state.clone();
            let auth_updates = updates.clone();
            let cancel = session.cancel_token.clone();
            tokio::spawn(async move {
                let (progress_sender, mut progress) = tokio::sync::mpsc::channel(8);
                let future = crate::provider_auth::execute_command_with_progress(
                    &input,
                    &config,
                    &cancel,
                    Some(progress_sender),
                );
                tokio::pin!(future);
                let result = loop {
                    tokio::select! {
                        result = &mut future => break result,
                        Some(message) = progress.recv() => {
                            let mut state = auth_state.lock().await;
                            if state.active_session_id != session_id { cancel.cancel(); continue; }
                            state.set_notice(message);
                            send_snapshot_locked(&auth_updates, auth_generation, &state);
                        }
                    }
                };
                let _ = sender.send((auth_generation, session_id, result));
            });
        }
        NativeSlashCommand::Model(None) => {
            let mut state = session.state.lock().await;
            let choices = state
                .config
                .models
                .iter()
                .map(|profile| {
                    let selected =
                        if profile.model == state.model_name && profile.url == state.api_base_url {
                            " (current)"
                        } else {
                            ""
                        };
                    format!("{}{}", profile.name, selected)
                })
                .collect::<Vec<_>>();
            state.set_notice(format!(
                "Model profiles: {}\nUse /model <profile> to switch.",
                choices.join(", ")
            ));
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Model(Some(model)) => {
            let mut state = session.state.lock().await;
            if let Some((model_name, api_base_url, profile_name)) = state
                .config
                .models
                .iter()
                .find(|profile| profile.name == model)
                .or_else(|| {
                    state
                        .config
                        .models
                        .iter()
                        .find(|profile| profile.model == model)
                })
                .map(|profile| {
                    (
                        profile.model.clone(),
                        profile.url.clone(),
                        profile.name.clone(),
                    )
                })
            {
                state.model_name = model_name;
                state.api_base_url = api_base_url;
                state.config.use_profile_for_session(profile_name.clone());
                crate::sessions::record_session_settings_for_profile(
                    &state.active_session_id,
                    &state.config,
                    &profile_name,
                );
                state.set_notice(format!("Switched to model profile '{profile_name}'."));
                send_snapshot_locked(updates, session.generation, &state);
            } else {
                state.set_notice(format!(
                    "Unknown model profile: {model}. Use /model to list profiles."
                ));
                send_snapshot_locked(updates, session.generation, &state);
            }
        }
        NativeSlashCommand::ChangeTitle(None) => {
            let mut state = session.state.lock().await;
            state.set_notice("Usage: /change_title <title>");
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::ChangeTitle(Some(title)) => {
            let mut state = session.state.lock().await;
            crate::sessions::save_session_title(&state.active_session_id, &title);
            state.invalidate_session_title_cache();
            state.history_picker_sessions = crate::app::actions::build_session_list(&state);
            state.set_notice(format!("Chat renamed to '{title}'."));
            send_snapshot_locked(updates, session.generation, &state);
        }
        NativeSlashCommand::Unknown(name) => {
            let mut state = session.state.lock().await;
            state.set_notice(format!(
                "Unknown native command: {name}. Use /help to see available commands."
            ));
            send_snapshot_locked(updates, session.generation, &state);
        }
    }
}

fn finish_native_provider_auth(
    state: &mut AppState,
    result: anyhow::Result<crate::provider_auth::AuthCommandResult>,
) {
    let message = apply_provider_auth_result(state, result);
    state.set_notice(message);
}

/// Install what a provider auth command produced and return its message.
pub(crate) fn apply_provider_auth_result(
    state: &mut AppState,
    result: anyhow::Result<crate::provider_auth::AuthCommandResult>,
) -> String {
    match result {
        Ok(result) => {
            if result.profile.is_some() || !result.profiles.is_empty() {
                let profile = crate::provider_auth::apply_auth_result(&mut state.config, &result);
                if let Some(profile) = profile {
                    let profile_name = profile.name.clone();
                    state.model_name = profile.model.clone();
                    state.api_base_url = profile.url.clone();
                    crate::sessions::record_session_settings_for_profile(
                        &state.active_session_id,
                        &state.config,
                        &profile_name,
                    );
                }
                crate::config::save_entire_config(&state.config);
            }
            result.message
        }
        Err(error) => format!("Provider authentication failed: {error:#}"),
    }
}

pub(crate) fn native_status_report(state: &AppState) -> String {
    let provider = crate::provider_auth::provider_summary(&state.config);
    let turn = if state.has_active_turn() {
        "active"
    } else {
        "inactive"
    };
    let count = |role: &str| {
        state
            .history
            .iter()
            .filter(|message| message.role == role)
            .count()
    };
    let mut report = format!(
        "{provider}\nSession: {}\nModel: {}\nTurn: {turn}\nQueue: {}\nMessages: {} user · {} assistant · {} tool calls",
        state.active_session_id,
        state.model_name,
        state.pending_queue.len(),
        count("user"),
        count("assistant"),
        count("tool"),
    );
    if let Some(usage) = state.current_token_usage.as_ref() {
        report.push_str(&format!(
            "\nLast turn: {} prompt + {} completion = {} tokens",
            usage.prompt_tokens, usage.completion_tokens, usage.total_tokens
        ));
    }
    report
}

pub(crate) fn native_usage_report(state: &AppState) -> String {
    let provider = crate::provider_auth::provider_usage_summary(&state.config);
    let local = state
        .current_turn_token_usage
        .as_ref()
        .or(state.current_token_usage.as_ref());
    let local_summary = match local {
        Some(usage) => format!(
            "Current session turn: {} prompt + {} completion = {} tokens{}",
            usage.prompt_tokens,
            usage.completion_tokens,
            usage.total_tokens,
            if state.current_turn_token_usage_is_estimated {
                " (estimated)"
            } else {
                ""
            }
        ),
        None => "Current session turn: no token data yet".to_owned(),
    };
    format!(
        "{}\n{provider}\n{local_summary}\nUsage help: provider usage is shown only when the provider exposes it; local token totals describe this session.",
        crate::provider_auth::provider_summary(&state.config),
    )
}

fn restore_session_profile(state: &mut AppState, profile_name: &str) {
    if let Some(profile) = state
        .config
        .models
        .iter()
        .find(|profile| profile.name == profile_name || profile.model == profile_name)
    {
        state.model_name = profile.model.clone();
        state.api_base_url = profile.url.clone();
        state.config.use_profile_for_session(profile.name.clone());
    }
}

#[cfg(test)]
mod worker_tests {
    use super::{
        finish_native_provider_auth, native_status_report, native_usage_report,
        restore_session_profile,
    };
    use crate::app::AppState;
    use crate::config::{ApiProtocol, ModelProfile};
    use crate::provider_auth::{AuthCommandResult, AuthMethod, CredentialRef};

    #[test]
    fn restoring_profile_keeps_credential_identity_selected() {
        let mut state = AppState::new();
        state.config.models.push(ModelProfile {
            name: "openai-chatgpt-account-b".into(),
            url: "https://api.openai.com/v1/responses".into(),
            model: "gpt-5-codex".into(),
            ..ModelProfile::default()
        });

        restore_session_profile(&mut state, "openai-chatgpt-account-b");

        assert_eq!(state.config.default.big(), "openai-chatgpt-account-b");
        assert_eq!(state.model_name, "gpt-5-codex");
        assert_eq!(state.api_base_url, "https://api.openai.com/v1/responses");
    }

    #[test]
    fn provider_auth_catalog_installs_every_profile_and_activates_selection() {
        let mut state = AppState::new();
        let binding = CredentialRef {
            provider: "openai".into(),
            account: "native-catalog-test-account".into(),
            method: AuthMethod::ChatGpt,
        };
        let profile = |name: &str, model: &str| ModelProfile {
            name: name.into(),
            model: model.into(),
            url: "https://api.openai.com/v1/responses".into(),
            engine: Some("openai".into()),
            api_protocol: Some(ApiProtocol::Responses),
            credential: Some(binding.clone()),
            ..Default::default()
        };
        let selected = profile("openai-plan-selected", "gpt-plan-selected");
        let other = profile("openai-plan-other", "gpt-plan-other");
        finish_native_provider_auth(
            &mut state,
            Ok(AuthCommandResult {
                message: "Model catalog refreshed.".into(),
                profile: Some(selected.clone()),
                profiles: vec![selected.clone(), other.clone()],
            }),
        );

        assert!(
            state
                .config
                .models
                .iter()
                .any(|item| item.model == other.model)
        );
        assert!(
            state
                .config
                .models
                .iter()
                .any(|item| item.model == selected.model)
        );
        assert_eq!(state.config.default.big(), selected.name);
        assert_eq!(state.model_name, selected.model);
        assert!(
            state
                .history
                .last()
                .is_some_and(|item| item.content == "Model catalog refreshed.")
        );
    }

    #[test]
    fn native_status_and_usage_include_session_data_without_quota_claims() {
        let mut state = AppState::new();
        state.current_turn_token_usage = Some(crate::app::TokenUsage {
            prompt_tokens: 20,
            completion_tokens: 8,
            total_tokens: 28,
            ..Default::default()
        });
        state.current_turn_token_usage_is_estimated = true;

        let status = native_status_report(&state);
        assert!(status.contains(&format!("Session: {}", state.active_session_id)));
        assert!(status.contains("Provider:"));
        assert!(status.contains("Turn: inactive"));

        let usage = native_usage_report(&state);
        assert!(usage.contains("20 prompt + 8 completion = 28 tokens (estimated)"));
        assert!(usage.contains("Usage help:"));
        assert!(!usage.to_ascii_lowercase().contains("quota remaining"));
    }
}

async fn retire_session(
    mut session: ActiveSession,
    updates: &mpsc::UnboundedSender<ControllerEvent>,
) {
    crate::provider_auth::github_copilot::cancel_login();
    if session.turn_task.is_some() {
        cancel_active_turn_inner(&mut session, updates, false).await;
    } else {
        session.cancel_token.cancel();
    }
    let state = session.state.lock().await;
    crate::sessions::save_session_history(&state.active_session_id, &state.history);
    crate::sessions::flush_history();
}

async fn poll_background_events(
    active: &mut Option<ActiveSession>,
    subscriptions: &mut HashMap<String, TaskSubscription>,
    client: &reqwest::Client,
    updates: &mpsc::UnboundedSender<ControllerEvent>,
) {
    let active_session_id = if let Some(session) = active.as_ref() {
        Some(session.state.lock().await.active_session_id.clone())
    } else {
        None
    };
    if let Some(session_id) = active_session_id.as_ref() {
        subscriptions.entry(session_id.clone()).or_insert_with(|| {
            crate::tools::background_task_manager().subscribe_session(session_id.clone())
        });
    }

    let mut events = Vec::new();
    let mut disconnected = Vec::new();
    for (session_id, subscription) in subscriptions.iter_mut() {
        loop {
            match subscription.try_recv() {
                Ok(event) => events.push(event),
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    disconnected.push(session_id.clone());
                    break;
                }
            }
        }
    }

    for event in events {
        let event_session_id = event.session_id().as_str().to_owned();
        let belongs_to_active = active_session_id.as_deref() == Some(&event_session_id);
        let Some(session) = active.as_mut().filter(|_| belongs_to_active) else {
            if let Some(session) = active.as_ref() {
                crate::controller::apply_background_task_event(&session.state, event).await;
            }
            continue;
        };
        if crate::controller::apply_background_task_event(&session.state, event).await {
            start_pending_turn(session, client, updates).await;
            send_snapshot(updates, session.generation, &session.state).await;
        }
    }

    if let Some(session) = active.as_mut() {
        start_pending_turn(session, client, updates).await;
    }

    let manager = crate::tools::background_task_manager();
    let mut late_events = Vec::new();
    for (session_id, subscription) in subscriptions.iter_mut() {
        if active_session_id.as_deref() == Some(session_id.as_str())
            || manager.has_running(session_id)
        {
            continue;
        }
        loop {
            match subscription.try_recv() {
                Ok(event) => late_events.push(event),
                Err(std::sync::mpsc::TryRecvError::Empty) => break,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    disconnected.push(session_id.clone());
                    break;
                }
            }
        }
    }
    for event in late_events {
        if let Some(session) = active.as_ref() {
            crate::controller::apply_background_task_event(&session.state, event).await;
        }
    }

    subscriptions.retain(|session_id, _| {
        active_session_id.as_deref() == Some(session_id.as_str()) || manager.has_running(session_id)
    });
    for session_id in disconnected {
        subscriptions.remove(&session_id);
    }
}

async fn start_pending_turn(
    session: &mut ActiveSession,
    client: &reqwest::Client,
    updates: &mpsc::UnboundedSender<ControllerEvent>,
) {
    let pending = {
        let mut state = session.state.lock().await;
        if state.summary_in_flight || state.orchestrator_running || state.pending_queue.is_empty() {
            None
        } else {
            let starting_history_len = state.history.len();
            state.claim_orchestrator().map(|lease| {
                state.status = crate::app::AppStatus::Queued;
                (lease, starting_history_len)
            })
        }
    };
    if let Some((lease, starting_history_len)) = pending {
        session.turn_task = Some(spawn_turn(
            session.generation,
            Arc::clone(&session.state),
            session.cancel_token.clone(),
            client.clone(),
            lease,
            starting_history_len,
            updates.clone(),
        ));
    }
}

fn persist_session_workspace(session_id: &str, workspace: &std::path::Path) {
    // Preserve an already-recorded task worktree: this record refreshes the
    // cwd, it must not erase the session's isolated task workspace (#1496).
    let task_workspace_id = crate::sessions::load_session_workspace(session_id)
        .and_then(|previous| previous.task_workspace_id);
    let _ = crate::sessions::save_session_workspace(
        session_id,
        &rustcode_session::SessionWorkspace {
            cwd: workspace.to_path_buf(),
            additional_directories: Vec::new(),
            task_workspace_id,
        },
    );
}

fn empty_snapshot(generation: u64, auto_approve: bool) -> ControllerSnapshot {
    ControllerSnapshot {
        context: Default::default(),
        generation,
        workspace: None,
        session_id: None,
        sessions: Vec::new(),
        models: Vec::new(),
        selected_model: None,
        transcript: Vec::new(),
        live_response: String::new(),
        queued_count: 0,
        can_steer: false,
        pending_prompts: Vec::new(),
        turn_active: false,
        auto_approve,
        pending_question: None,
        pending_approval: None,
        pending_approval_batch: None,
        background_tasks: Vec::new(),
    }
}

/// Snapshot for the no-active-session path: keeps the configured models and
/// the saved sessions so a background reply (toggling ask mode, listing
/// chats) never wipes state the view already shows.
fn sessionless_snapshot(
    generation: u64,
    auto_approve: bool,
    launch_dir: &std::path::Path,
) -> ControllerSnapshot {
    let mut state = AppState::new_with_workspace_session(launch_dir, Some(""));
    state.auto_confirm = auto_approve;
    state.workspace_root = Some(launch_dir.to_path_buf());
    state.task_working_directory = Some(launch_dir.to_path_buf());
    state.history_picker_sessions = crate::app::actions::build_session_list(&state);
    let mut snapshot = ControllerSnapshot::from_state(generation, &state);
    snapshot.session_id = None;
    snapshot
}

async fn send_snapshot(
    updates: &mpsc::UnboundedSender<ControllerEvent>,
    generation: u64,
    state: &Arc<Mutex<AppState>>,
) {
    let state = state.lock().await;
    send_snapshot_locked(updates, generation, &state);
}

fn send_snapshot_locked(
    updates: &mpsc::UnboundedSender<ControllerEvent>,
    generation: u64,
    state: &AppState,
) {
    let _ = updates.send(ControllerEvent {
        generation,
        update: ControllerUpdate::Snapshot(ControllerSnapshot::from_state(generation, state)),
    });
}

fn send_error(
    updates: &mpsc::UnboundedSender<ControllerEvent>,
    generation: u64,
    error: ControllerError,
) {
    let _ = updates.send(ControllerEvent {
        generation,
        update: ControllerUpdate::Error(error),
    });
}

pub(super) enum QueuePrompt {
    Empty,
    Queued,
    Start(crate::app::OrchestratorLease, usize),
}

pub(super) fn pending_prompt_targets(
    generation: u64,
    state: &AppState,
    prompt: &PendingPrompt,
) -> bool {
    prompt.generation == generation && prompt.session_id == state.active_session_id
}

pub(super) async fn queue_prompt(state: &Arc<Mutex<AppState>>, prompt: String) -> QueuePrompt {
    queue_prompt_inner(state, prompt, None).await
}

pub(super) async fn queue_prompt_with_mode(
    state: &Arc<Mutex<AppState>>,
    prompt: String,
    mode: PromptSubmitMode,
) -> QueuePrompt {
    let mode = match mode {
        PromptSubmitMode::Steer => crate::app::DraftSubmitMode::Steer,
        PromptSubmitMode::Queue => crate::app::DraftSubmitMode::Queue,
    };
    queue_prompt_inner(state, prompt, Some(mode)).await
}

async fn queue_prompt_inner(
    state: &Arc<Mutex<AppState>>,
    prompt: String,
    mode: Option<crate::app::DraftSubmitMode>,
) -> QueuePrompt {
    let mut state = state.lock().await;
    let outcome = match mode {
        Some(mode) => crate::app::submit_plain_prompt_with_mode(&mut state, prompt, mode),
        None => crate::app::submit_plain_prompt(&mut state, prompt),
    };
    if outcome == crate::app::SubmitOutcome::Empty {
        return QueuePrompt::Empty;
    }
    let starting_history_len = state.history.len();
    let lease = if !state.orchestrator_running {
        let lease = state.claim_orchestrator();
        if lease.is_some() {
            state.status = crate::app::AppStatus::Queued;
        }
        lease
    } else {
        None
    };
    lease.map_or(QueuePrompt::Queued, |lease| {
        QueuePrompt::Start(lease, starting_history_len)
    })
}

pub(super) async fn cancel_active_turn(
    session: &mut ActiveSession,
    updates: &mpsc::UnboundedSender<ControllerEvent>,
) {
    cancel_active_turn_inner(session, updates, true).await;
}

async fn cancel_active_turn_inner(
    session: &mut ActiveSession,
    updates: &mpsc::UnboundedSender<ControllerEvent>,
    publish_snapshot: bool,
) {
    {
        let mut state = session.state.lock().await;
        if let Some(response) = state.tool_confirmation_response.take() {
            let _ = response.send(crate::app::ToolConfirmationResponse::Deny);
        }
        if let Some(response) = state.question_response.take() {
            let _ = response.send("User cancelled prompt.".to_owned());
        }
        state.pending_tool_confirmation = None;
        state.pending_approval_details = None;
        state.pending_approval_batch_id = None;
        state.pending_question = None;
        state.clear_question_chain();
    }
    session.cancel_token.cancel();
    if let Some(turn_task) = session.turn_task.take()
        && turn_task.await.is_err()
    {
        send_error(
            updates,
            session.generation,
            ControllerError::Provider("turn worker stopped unexpectedly".to_owned()),
        );
    }
    {
        let mut state = session.state.lock().await;
        state.enter_idle();
        state.clear_active_turn_projection();
    }
    // The old queue has unwound before this fresh token is used for another
    // turn in the same session.
    session.cancel_token = CancellationToken::new();
    if publish_snapshot {
        send_snapshot(updates, session.generation, &session.state).await;
    }
}

pub(super) async fn answer_question(
    state: &Arc<Mutex<AppState>>,
    cancel_token: &mut CancellationToken,
    answer: String,
) -> Result<(), ControllerError> {
    let answer = {
        let state = state.lock().await;
        let Some(question) = state.pending_question.as_ref() else {
            return Err(ControllerError::Session(
                "there is no pending question".to_owned(),
            ));
        };
        if state.question_response.is_none() {
            return Err(ControllerError::Session(
                "the pending question has no response channel".to_owned(),
            ));
        }
        if question.options.iter().any(|option| option == &answer) {
            crate::app::QuestionAnswer::Selected(answer)
        } else {
            crate::app::QuestionAnswer::Custom(answer)
        }
    };
    crate::controller::apply_question_answer(state, cancel_token, answer).await;
    Ok(())
}

pub(super) async fn apply_approval(
    state: &Arc<Mutex<AppState>>,
    cancel_token: &mut CancellationToken,
    batch_id: &str,
    choice: ApprovalChoice,
) -> Result<(), ControllerError> {
    let decision = match choice {
        ApprovalChoice::Approve => crate::app::ApprovalDecision::Approve,
        ApprovalChoice::Deny => crate::app::ApprovalDecision::Deny,
    };
    if crate::controller::apply_approval_decision_for_batch(state, cancel_token, batch_id, decision)
        .await
    {
        Ok(())
    } else {
        Err(ControllerError::Session(
            "the pending tool approval changed before the decision arrived".to_owned(),
        ))
    }
}

fn spawn_turn(
    generation: u64,
    state: Arc<Mutex<AppState>>,
    cancel_token: CancellationToken,
    client: reqwest::Client,
    lease: crate::app::OrchestratorLease,
    starting_history_len: usize,
    updates: mpsc::UnboundedSender<ControllerEvent>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let (event_sender, mut event_receiver) =
            crate::network::ui_adapter::AgentUiEventSender::channel();
        let queue_state = Arc::clone(&state);
        let recovery_lease = lease.clone();
        let queue_task = tokio::spawn(crate::network::process_queue_orchestrator_with_ui_events(
            client,
            queue_state,
            cancel_token,
            Arc::new(crate::network::policy::InteractivePolicy),
            event_sender,
            lease,
        ));
        let mut queue_task = queue_task;
        let mut event_stream_open = true;
        let mut queue_result = None;
        while event_stream_open || queue_result.is_none() {
            tokio::select! {
                event = event_receiver.recv(), if event_stream_open => {
                    match event {
                        Some(event) => {
                            for public in events::from_agent_ui_event(generation, event) {
                                let _ = updates.send(public);
                            }
                        }
                        None => event_stream_open = false,
                    }
                }
                result = &mut queue_task, if queue_result.is_none() => {
                    queue_result = Some(result);
                }
            }
        }
        if matches!(&queue_result, Some(Err(_))) {
            let mut state = state.lock().await;
            state.release_orchestrator(&recovery_lease);
            state.enter_idle();
            state.clear_active_turn_projection();
            drop(state);
            send_error(
                &updates,
                generation,
                ControllerError::Provider("turn worker stopped unexpectedly".to_owned()),
            );
        }
        let snapshot = {
            let state = state.lock().await;
            let provider_error =
                state
                    .history
                    .iter()
                    .skip(starting_history_len)
                    .find_map(|message| {
                        (message.role == "system"
                            && (message.content.starts_with("Error from LLM Provider:")
                                || message
                                    .content
                                    .starts_with("[Recoverable provider interruption:")))
                        .then(|| message.content.clone())
                    });
            (
                ControllerSnapshot::from_state(generation, &state),
                provider_error,
            )
        };
        if let Some(message) = snapshot.1 {
            send_error(&updates, generation, ControllerError::Provider(message));
        }
        let _ = updates.send(ControllerEvent {
            generation,
            update: ControllerUpdate::Snapshot(snapshot.0),
        });
    })
}
