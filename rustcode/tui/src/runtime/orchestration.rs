use super::*;
use std::sync::mpsc::TryRecvError;

impl AppRuntime {
    pub(crate) async fn run(self) -> Result<crate::run::ExitSummary, Box<dyn Error>> {
        let AppRuntime {
            terminal_runtime,
            app_state,
            discord_rpc,
            client,
            current_cancel_token,
            needs_redraw,
            was_responding,
            terminal_focused,
            transcript_cursor,
            transcript_state,
            stream_commits,
            replaying_transcript,
            terminal_size,
            tui_events,
            frame_requester,
            frame_stream,
            app_event_sender,
            app_event_receiver,
            agent_ui_event_sender,
            agent_ui_event_receiver,
            task_subscriptions,
            demo_state,
        } = self;
        let mut terminal_runtime = terminal_runtime
            .ok_or_else(|| Box::<dyn Error>::from("interactive terminal is unavailable"))?;
        let mut current_cancel_token = current_cancel_token;
        let mut needs_redraw = needs_redraw;
        let mut was_responding = was_responding;
        let mut terminal_focused = terminal_focused;
        let mut transcript_cursor = transcript_cursor;
        let mut transcript_state = transcript_state;
        let mut stream_commits = stream_commits;
        let mut replaying_transcript = replaying_transcript;
        let mut terminal_size = terminal_size;
        let mut tui_events = tui_events;
        let mut frame_stream = frame_stream;
        let mut app_event_receiver = app_event_receiver;
        let mut agent_ui_event_receiver = agent_ui_event_receiver;
        let mut task_subscriptions = task_subscriptions;
        let mut demo_state = demo_state;
        let update_exit;
        let mut last_progress_sent = std::time::Instant::now();
        let mut consecutive_skipped_frames = 0u32;
        let mut last_frame_at = std::time::Instant::now();
        let mut last_frame_cost = Duration::ZERO;
        let composer = ui::Composer::new();
        loop {
            let active_session_id = app_state.lock().await.active_session_id.clone();
            task_subscriptions
                .entry(active_session_id.clone())
                .or_insert_with(|| {
                    terminal_agent::tools::background_task_manager()
                        .subscribe_session(active_session_id.clone())
                });
            let mut task_events = Vec::new();
            let mut disconnected_sessions = Vec::new();
            for (session_id, subscription) in &mut task_subscriptions {
                loop {
                    match subscription.try_recv() {
                        Ok(event) => task_events.push(event),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => {
                            disconnected_sessions.push(session_id.clone());
                            break;
                        }
                    }
                }
            }
            for event in task_events {
                apply_background_task_event(&app_state, event).await;
                needs_redraw = true;
            }
            let manager = terminal_agent::tools::background_task_manager();
            let mut late_task_events = Vec::new();
            let mut late_disconnected_sessions = Vec::new();
            for (session_id, subscription) in &mut task_subscriptions {
                if session_id == &active_session_id || manager.has_running(session_id) {
                    continue;
                }
                loop {
                    match subscription.try_recv() {
                        Ok(event) => late_task_events.push(event),
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => {
                            late_disconnected_sessions.push(session_id.clone());
                            break;
                        }
                    }
                }
            }
            for event in late_task_events {
                apply_background_task_event(&app_state, event).await;
                needs_redraw = true;
            }

            let idle_summary_due = {
                let mut state = app_state.lock().await;
                let background_tasks_active =
                    terminal_agent::tools::has_background_tasks(&state.active_session_id);
                let due = state.should_start_conversation_recap(
                    std::time::Instant::now(),
                    background_tasks_active,
                );
                if due { state.claim_summary() } else { false }
            };
            if idle_summary_due {
                let state_clone = std::sync::Arc::clone(&app_state);
                let client_clone = client.clone();
                tokio::spawn(async move {
                    terminal_agent::app::generate_conversation_recap(
                        &state_clone,
                        &client_clone,
                        false,
                    )
                    .await;
                });
            }

            let stall_recovered = {
                let mut state = app_state.lock().await;
                let background_tasks_active =
                    terminal_agent::tools::has_background_tasks(&state.active_session_id);
                match state.check_stall_watchdog(background_tasks_active, std::time::Instant::now())
                {
                    None => None,
                    Some(recovery) => {
                        if recovery.reset_orchestrator {
                            state.invalidate_orchestrator();
                        }
                        let notice = if recovery.queue_preserved {
                            "[Watchdog: queued work stalled with no active turn for 5 minutes; state reset and queued prompts restarted. Reissue anything still missing.]"
                        } else {
                            "[Watchdog: turn showed no progress for 5 minutes with nothing running; state reset to Idle. Reissue the request if work is still needed.]"
                        };
                        state
                            .history
                            .push(terminal_agent::app::ChatMessage::new("system", notice));
                        let session_id = state.active_session_id.clone();
                        terminal_agent::config::save_session_history(&session_id, &state.history);
                        state.clear_active_turn_projection();
                        state.enter_idle();
                        state.request_redraw();
                        Some(recovery.queue_preserved)
                    }
                }
            };
            if let Some(queue_preserved) = stall_recovered {
                terminal_agent::logger::operational_event(
                    "turn.stall_recovered",
                    serde_json::json!({ "queue_preserved": queue_preserved }),
                );
                needs_redraw = true;
            }

            task_subscriptions.retain(|session_id, _| {
                session_id == &active_session_id || manager.has_running(session_id)
            });
            for session_id in disconnected_sessions {
                task_subscriptions.remove(&session_id);
            }
            for session_id in late_disconnected_sessions {
                task_subscriptions.remove(&session_id);
            }

            {
                let mut state = app_state.lock().await;
                let now = std::time::Instant::now();
                if state.expire_ctrl_c_exit_arming(now) {
                    needs_redraw = true;
                }
            }
            terminal_agent::controller::refresh_workspace_location_async(&app_state).await;

            let update_version = {
                let mut state = app_state.lock().await;
                if state.update_requested {
                    state.update_requested = false;
                    match state.update_check {
                        rustcode_core::update::UpdateState::Available(latest) => Some(Some(latest)),
                        _ => Some(None),
                    }
                } else {
                    None
                }
            };
            if let Some(target) = update_version {
                let target_version = match target {
                    Some(v) => Some(v),
                    None => match terminal_agent::update::check_for_update(&client).await {
                        Ok(rustcode_core::update::UpdateCheck::Available { latest, .. }) => {
                            Some(latest)
                        }
                        Ok(rustcode_core::update::UpdateCheck::UpToDate { current, latest }) => {
                            let mut state = app_state.lock().await;
                            state.update_check =
                                rustcode_core::update::UpdateState::UpToDate(latest);
                            state.set_notice(format!(
                                "✨ RustCode v{} is up to date (latest: v{}).",
                                rustcode_core::update::format_version(current),
                                rustcode_core::update::format_version(latest)
                            ));
                            needs_redraw = true;
                            None
                        }
                        Err(error) => {
                            let mut state = app_state.lock().await;
                            state.update_check = rustcode_core::update::UpdateState::Failed;
                            state.set_warning_notice(format!("Update check failed: {error}"));
                            needs_redraw = true;
                            None
                        }
                    },
                };
                if let Some(latest) = target_version {
                    match run_update_command(&mut terminal_runtime, &client, latest).await {
                        Ok(()) => println!("🎉 Update ran successfully! Please restart rustcode."),
                        Err(error) => eprintln!("Update failed: {error}"),
                    }
                    update_exit = true;
                    break;
                }
                continue;
            }

            if handle_terminal_resize(
                &mut terminal_runtime,
                &app_state,
                &mut terminal_size,
                &mut transcript_cursor,
                &mut transcript_state,
                &mut stream_commits,
                &mut replaying_transcript,
            )
            .await?
            {
                needs_redraw = true;
            }

            let (response_active, background_redraw) = {
                let mut s = app_state.lock().await;
                let background_active =
                    terminal_agent::tools::has_background_tasks(&s.active_session_id);
                s.clear_expired_transient_notice();
                terminal_agent::controller::refresh_tasks_panel(&mut s);
                (
                    s.status_state().is_active() || s.orchestrator_running || background_active,
                    s.take_redraw_request(),
                )
            };
            needs_redraw |= background_redraw;
            while let Ok(agent_event) = agent_ui_event_receiver.try_recv() {
                if matches!(&agent_event, AgentUiEvent::ApprovalRequested { .. }) {
                    let _ = app_event_sender.send(AppEvent::OpenOverlay(
                        terminal_agent::app::events::Overlay::ToolConfirmation,
                    ));
                }
                transcript_state.apply_agent_event(&agent_event);
                frame_requester.schedule_frame();
                needs_redraw = true;
            }
            if response_active {
                frame_requester.schedule_frame();
            }

            let should_drain_queue = {
                let state = app_state.lock().await;
                !state.summary_in_flight
                    && !state.orchestrator_running
                    && !state.pending_queue.is_empty()
            };
            if should_drain_queue
                && spawn_observed_orchestrator(
                    client.clone(),
                    Arc::clone(&app_state),
                    current_cancel_token.clone(),
                    agent_ui_event_sender.clone(),
                )
                .await
            {
                needs_redraw = true;
            }

            let response_just_finished = was_responding && !response_active;
            if terminal_agent::app::status::should_notify_response_finished(
                response_just_finished,
                terminal_focused,
            ) {
                notify_response_finished(&mut terminal_runtime);
            }
            was_responding = response_active;
            let should_draw = needs_redraw || frame_stream.try_next().is_some();
            let mut prefetched_event = None;
            if should_draw && last_frame_at.elapsed() < input_coalesce_window(last_frame_cost) {
                use futures_util::FutureExt as _;
                prefetched_event = tui_events
                    .next()
                    .now_or_never()
                    .filter(|event| !matches!(event, Ok(None)));
            }
            if prefetched_event.is_some() {
                needs_redraw = true;
            }

            if should_draw && prefetched_event.is_none() {
                last_frame_at = std::time::Instant::now();
                use futures_util::FutureExt as _;
                let mut frame_presented = true;
                let frame = std::panic::AssertUnwindSafe(render_frame(RenderFrameContext {
                    terminal_runtime: &mut terminal_runtime,
                    frame_requester: &frame_requester,
                    app_state: &app_state,
                    discord_rpc: &discord_rpc,
                    transcript_cursor: &mut transcript_cursor,
                    transcript_state: &mut transcript_state,
                    stream_commits: &mut stream_commits,
                    replaying_transcript: &mut replaying_transcript,
                    response_active,
                    response_just_finished,
                    last_progress_sent: &mut last_progress_sent,
                    frame_presented: &mut frame_presented,
                    demo_state: demo_state.as_ref().map(ui::DemoState::render_state),
                }))
                .catch_unwind()
                .await;
                last_frame_cost = last_frame_at.elapsed();
                match frame {
                    Ok(Ok(())) if frame_presented => {
                        consecutive_skipped_frames = 0;
                    }
                    Ok(Ok(())) => {
                        consecutive_skipped_frames = consecutive_skipped_frames.saturating_add(1);
                        {
                            let mut s = app_state.lock().await;
                            s.set_transient_notice(
                                "Display recovered from a bad frame; turn continues.",
                            );
                        }
                        terminal_agent::logger::operational_event(
                            "tui.frame_skipped",
                            serde_json::json!({
                                "consecutive_skipped_frames": consecutive_skipped_frames,
                            }),
                        );
                        frame_requester.schedule_frame();
                    }
                    Ok(Err(e)) => return Err(e),
                    Err(_) => {
                        consecutive_skipped_frames = 0;
                        {
                            let mut s = app_state.lock().await;
                            s.set_transient_notice(
                                "Render recovered from a panic; turn continues.",
                            );
                        }
                        terminal_agent::logger::operational_event(
                            "tui.render_recovery",
                            serde_json::json!({"recovered": true}),
                        );
                        frame_requester.schedule_frame();
                    }
                }
                needs_redraw = false;
            }

            let event_result = match prefetched_event {
                Some(event_result) => Some(event_result),
                None => tokio::time::timeout(EVENT_POLL_INTERVAL, tui_events.next())
                    .await
                    .ok(),
            };
            if let Some(event_result) = event_result {
                let Some(ev) = event_result? else {
                    continue;
                };
                #[cfg(unix)]
                if let TuiEvent::Key(key) = &ev
                    && terminal_runtime.is_fullscreen()
                    && key.modifiers.contains(KeyModifiers::CONTROL)
                    && matches!(key.code, KeyCode::Char('z') | KeyCode::Char('Z'))
                {
                    tui_events.pause();
                    let suspend_result = terminal_runtime.suspend().await;
                    tui_events.resume();
                    suspend_result?;
                    app_state.lock().await.request_clear_screen();
                    needs_redraw = true;
                    continue;
                }
                let _ = app_event_sender.send(AppEvent::Tui(ev));
            }

            let Some(app_event) = app_event_receiver.try_recv().ok() else {
                continue;
            };
            match handle_app_event(
                app_event,
                InputContext {
                    terminal_runtime: &mut terminal_runtime,
                    app_state: &app_state,
                    client: &client,
                    current_cancel_token: &mut current_cancel_token,
                    needs_redraw: &mut needs_redraw,
                    frame_requester: &frame_requester,
                    terminal_focused: &mut terminal_focused,
                    transcript_state: &mut transcript_state,
                    app_event_sender: &app_event_sender,
                    agent_ui_event_sender: &agent_ui_event_sender,
                    composer: &composer,
                    demo_state: &mut demo_state,
                },
            )
            .await?
            {
                InputFlow::ContinueIteration => continue,
                InputFlow::ContinueLoop => {}
                InputFlow::Exit { update } => {
                    update_exit = update;
                    break;
                }
            }
        }

        let supervisor = app_state.lock().await.subagent_supervisor.clone();
        supervisor.shutdown_and_wait().await;
        let mut exit_summary = {
            let s = app_state.lock().await;
            crate::run::ExitSummary::from_state(&s)
        };
        if update_exit {
            exit_summary.print_handoff = false;
        }
        terminal_agent::config::flush_history();
        restore_terminal(&mut terminal_runtime, exit_summary.composer_y)?;
        discord_rpc.shutdown();
        Ok(exit_summary)
    }
}
