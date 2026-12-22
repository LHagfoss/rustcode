use super::*;

pub(crate) async fn handle_app_event(
    app_event: AppEvent,
    ctx: InputContext<'_>,
) -> Result<InputFlow, Box<dyn Error>> {
    let InputContext {
        terminal_runtime,
        app_state,
        client,
        current_cancel_token,
        needs_redraw,
        frame_requester,
        terminal_focused,
        transcript_state,
        app_event_sender,
        agent_ui_event_sender,
        composer,
        demo_state,
    } = ctx;
    match app_event {
        AppEvent::ApprovalDecision(decision) => {
            apply_approval_decision(&app_state, current_cancel_token, decision).await;
            *needs_redraw = true;
        }
        AppEvent::AnswerQuestion(answer) => {
            apply_question_answer(&app_state, current_cancel_token, answer).await;
            *needs_redraw = true;
        }
        AppEvent::UpdateDecision(decision) => {
            let update_version = {
                let mut state = app_state.lock().await;
                let latest = match state.update_check {
                    rustcode_core::update::UpdateState::Available(latest) => Some(latest),
                    _ => None,
                };
                latest.filter(|_| apply_update_decision(&mut state, decision))
            };
            if let Some(update_version) = update_version {
                match run_update_command(terminal_runtime, &client, update_version).await {
                    Ok(()) => {
                        println!("🎉 Update ran successfully! Please restart rustcode.")
                    }
                    Err(error) => eprintln!("Update failed: {error}"),
                }
                return Ok(InputFlow::Exit { update: true });
            }
            *needs_redraw = true;
        }
        AppEvent::OpenOverlay(overlay) => {
            let mut state = app_state.lock().await;
            open_overlay(&mut state, overlay);
            state.request_redraw();
            *needs_redraw = true;
        }
        event @ (AppEvent::NewSession
        | AppEvent::ResumeSession(_)
        | AppEvent::ForkSession(_)
        | AppEvent::ClearSession
        | AppEvent::ArchiveSession
        | AppEvent::DeleteSession(_)) => {
            let mut state = app_state.lock().await;
            if let Err(error) = apply_session_event(&mut state, current_cancel_token, event) {
                state.set_notice(error.to_string());
                state.request_redraw();
            }
            *needs_redraw = true;
        }
        AppEvent::CloseOverlay => {
            let mut state = app_state.lock().await;
            state.overlays().close_all();
            state.request_redraw();
            *needs_redraw = true;
        }
        AppEvent::RequestDraw => {
            app_state.lock().await.request_redraw();
            *needs_redraw = true;
        }
        AppEvent::SelectSubagent(id) => {
            let mut state = app_state.lock().await;
            if let Err(error) = apply_subagent_selection(&mut state, id) {
                state.set_notice(error.to_string());
            }
            transcript_state.reset();
            *needs_redraw = true;
        }
        AppEvent::CancelActiveTurn => {
            if demo_state.is_none() {
                terminal_agent::app::handle_escape(&app_state, current_cancel_token).await;
                *needs_redraw = true;
            }
        }
        AppEvent::Tui(ev) if demo_state.is_some() => match ev {
            TuiEvent::Key(key)
                if key.code == KeyCode::Esc
                    && !key.modifiers.contains(event::KeyModifiers::CONTROL)
                    && !key.modifiers.contains(event::KeyModifiers::ALT)
                    && !key.modifiers.contains(event::KeyModifiers::SUPER) =>
            {
                *demo_state = None;
                *needs_redraw = true;
            }
            TuiEvent::Key(key)
                if key.code == KeyCode::Tab
                    && !key.modifiers.contains(event::KeyModifiers::CONTROL)
                    && !key.modifiers.contains(event::KeyModifiers::ALT)
                    && !key.modifiers.contains(event::KeyModifiers::SUPER) =>
            {
                if let Some(demo) = demo_state {
                    demo.toggle_question_preview();
                    *needs_redraw = true;
                }
            }
            TuiEvent::Resize { .. } | TuiEvent::Draw => *needs_redraw = true,
            _ => {}
        },
        AppEvent::Tui(ev) => match ev {
            TuiEvent::Key(key) => {
                *needs_redraw = true;
                app_state.lock().await.mark_user_activity();
                let is_ctrl = key.modifiers.contains(event::KeyModifiers::CONTROL);
                let is_cmd = key.modifiers.contains(event::KeyModifiers::SUPER);

                if is_ctrl && key.code == KeyCode::Char(' ') && !app_state.lock().await.modal_open()
                {
                    let snapshot = {
                        let state = app_state.lock().await;
                        ui::render_snapshot::render_snapshot(
                            &terminal_agent::controller::render_state(&state),
                        )
                    };
                    transcript_state
                        .selection
                        .begin_keyboard_with_snapshot(snapshot, transcript_state.scroll_rows());
                    return Ok(InputFlow::ContinueIteration);
                }
                if transcript_state.panel_selection_area.is_none()
                    && transcript_state.selection.is_keyboard_mode()
                {
                    if is_keyboard_range_key(key) {
                        transcript_state.selection.move_keyboard(key.code);
                        return Ok(InputFlow::ContinueIteration);
                    }
                }

                if is_copy_or_exit_chord(key) {
                    return Ok(handle_copy_or_exit_chord(&app_state, transcript_state).await);
                }
                if is_cmd_copy_chord(key) {
                    return Ok(handle_cmd_copy_chord(&app_state, transcript_state).await);
                }

                if selection_owns_key(transcript_state, key) {
                    let selection = if transcript_state.panel_selection_area.is_some() {
                        &mut transcript_state.panel_selection
                    } else {
                        &mut transcript_state.selection
                    };
                    selection.clear();
                    return Ok(InputFlow::ContinueIteration);
                }

                if key.code == KeyCode::Esc && app_state.lock().await.has_composer_selection() {
                    app_state.lock().await.clear_composer_selection();
                    return Ok(InputFlow::ContinueIteration);
                }

                let transcript_navigation = is_transcript_navigation(key);
                clear_selection_for_composer_key(transcript_state, key);

                {
                    let mut s = app_state.lock().await;
                    s.clear_ctrl_c_exit_arming();
                }

                if (is_ctrl || is_cmd)
                    && (key.code == KeyCode::Char('k') || key.code == KeyCode::Char('K'))
                {
                    let mut s = app_state.lock().await;
                    s.request_clear_screen();
                    *needs_redraw = true;
                    return Ok(InputFlow::ContinueIteration);
                }
                if is_ctrl && (key.code == KeyCode::Char('l') || key.code == KeyCode::Char('L')) {
                    let mut s = app_state.lock().await;
                    s.request_clear_screen();
                    *needs_redraw = true;
                    return Ok(InputFlow::ContinueIteration);
                }

                {
                    let selected = {
                        let state = app_state.lock().await;
                        state
                            .show_update_prompt
                            .then_some(state.update_prompt_index)
                    };
                    if let Some(selected) = selected {
                        match key.code {
                            KeyCode::Up => {
                                let mut state = app_state.lock().await;
                                state.update_prompt_index =
                                    state.update_prompt_index.saturating_sub(1);
                            }
                            KeyCode::Down => {
                                let mut state = app_state.lock().await;
                                state.update_prompt_index = (state.update_prompt_index + 1).min(2);
                            }
                            KeyCode::Enter => {
                                let decision = match selected {
                                    0 => UpdateDecision::UpdateNow,
                                    1 => UpdateDecision::Skip,
                                    _ => UpdateDecision::SkipUntilNextVersion,
                                };
                                let _ = app_event_sender.send(AppEvent::UpdateDecision(decision));
                            }
                            KeyCode::Esc => {
                                let _ = app_event_sender
                                    .send(AppEvent::UpdateDecision(UpdateDecision::Skip));
                            }
                            _ => {}
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }
                }

                {
                    let selected = {
                        let s = app_state.lock().await;
                        (s.status == AppStatus::AwaitingToolConfirmation && !s.user_overlay_open())
                            .then(|| {
                                let prefix = s
                                    .pending_tool_confirmation
                                    .as_ref()
                                    .filter(|items| {
                                        items.len() == 1 && items[0].rememberable_prefix.is_some()
                                            || items.len() == 1
                                                && items[0].forbidden_prefix.is_some()
                                    })
                                    .and_then(|items| items[0].rememberable_prefix.clone());
                                let forbidden_prefix = s
                                    .pending_tool_confirmation
                                    .as_ref()
                                    .filter(|items| items.len() == 1)
                                    .and_then(|items| items[0].forbidden_prefix.clone());
                                (s.tool_confirmation_selected, prefix, forbidden_prefix)
                            })
                    };
                    if let Some((selected, prefix, forbidden_prefix)) = selected {
                        if let Some(event) = ui::approval_event_for_key(
                            key,
                            selected,
                            prefix.as_deref(),
                            forbidden_prefix.as_deref(),
                        ) {
                            let _ = app_event_sender.send(event);
                        } else {
                            if is_shift_tab(key) {
                                let mut s = app_state.lock().await;
                                s.overlays().toggle_auto_confirm();
                            } else {
                                match key.code {
                                    KeyCode::Tab => {
                                        let mut s = app_state.lock().await;
                                        s.overlays().toggle_auto_confirm();
                                    }
                                    KeyCode::Up => {
                                        let mut s = app_state.lock().await;
                                        s.overlays().move_approval_selection(-1);
                                    }
                                    KeyCode::Down => {
                                        let mut s = app_state.lock().await;
                                        s.overlays().move_approval_selection(1);
                                    }
                                    _ => {}
                                }
                            }
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }
                }

                {
                    let s = app_state.lock().await;
                    if s.status == AppStatus::AwaitingQuestion && !s.user_overlay_open() {
                        let typing = s
                            .pending_question
                            .as_ref()
                            .map(|q| q.custom_input.is_some())
                            .unwrap_or(false);
                        drop(s);

                        if typing {
                            let action = match key.code {
                                KeyCode::Tab => {
                                    app_state.lock().await.focus_question(1);
                                    QuestionEditAction::Handled
                                }
                                KeyCode::BackTab => {
                                    app_state.lock().await.focus_question(-1);
                                    QuestionEditAction::Handled
                                }
                                KeyCode::Esc => {
                                    let mut s = app_state.lock().await;
                                    if let Some(q) = s.pending_question.as_mut() {
                                        q.custom_input = None;
                                        q.custom_cursor = 0;
                                    }
                                    QuestionEditAction::Handled
                                }
                                _ => {
                                    let mut s = app_state.lock().await;
                                    s.pending_question
                                        .as_mut()
                                        .map_or(QuestionEditAction::Handled, |q| {
                                            handle_question_custom_key(q, key)
                                        })
                                }
                            };
                            match action {
                                QuestionEditAction::Submit => {
                                    let answer_event = {
                                        let s = app_state.lock().await;
                                        s.pending_question
                                            .as_ref()
                                            .map(ui::question_custom_answer_event)
                                    };
                                    if let Some(answer_event) = answer_event {
                                        let _ = app_event_sender.send(answer_event);
                                    }
                                }
                                QuestionEditAction::Paste => {
                                    if let Some(text) =
                                        terminal_agent::clipboard::read_text_from_clipboard()
                                    {
                                        let mut s = app_state.lock().await;
                                        if let Some(q) = s.pending_question.as_mut() {
                                            insert_question_answer_text(q, &text);
                                        }
                                    }
                                }
                                QuestionEditAction::Handled => {}
                            }
                            *needs_redraw = true;
                            return Ok(InputFlow::ContinueIteration);
                        }

                        match key.code {
                            KeyCode::Up => {
                                let mut s = app_state.lock().await;
                                if let Some(q) = s.pending_question.as_mut() {
                                    q.selected = q.selected.saturating_sub(1);
                                }
                            }
                            KeyCode::Down => {
                                let mut s = app_state.lock().await;
                                if let Some(q) = s.pending_question.as_mut() {
                                    let last = q.options.len();
                                    q.selected = (q.selected + 1).min(last);
                                    if q.selected == last {
                                        q.activate_custom_input();
                                    }
                                }
                            }
                            KeyCode::Tab => {
                                let mut s = app_state.lock().await;
                                s.focus_question(1);
                            }
                            KeyCode::BackTab => {
                                let mut s = app_state.lock().await;
                                s.focus_question(-1);
                            }
                            KeyCode::Char(' ') => {
                                let mut s = app_state.lock().await;
                                if let Some(q) = s.pending_question.as_mut() {
                                    if q.selected == q.options.len() {
                                        q.activate_custom_input();
                                    } else if q.is_multi_select
                                        && let Some(c) = q.chosen.get_mut(q.selected)
                                    {
                                        *c = !*c;
                                    }
                                }
                            }
                            KeyCode::Char(d @ '1'..='9') => {
                                let idx = (d as usize) - ('1' as usize);
                                let mut s = app_state.lock().await;
                                if let Some(q) = s.pending_question.as_mut()
                                    && idx < q.options.len()
                                {
                                    q.selected = idx;
                                    if q.is_multi_select {
                                        if let Some(c) = q.chosen.get_mut(idx) {
                                            *c = !*c;
                                        }
                                    } else {
                                        let answer_event = ui::question_answer_event(q);
                                        if let Some(answer_event) = answer_event {
                                            let _ = app_event_sender.send(answer_event);
                                        }
                                    }
                                }
                            }
                            KeyCode::Char(c) => {
                                let mut s = app_state.lock().await;
                                if let Some(q) = s.pending_question.as_mut() {
                                    if q.selected == q.options.len() {
                                        q.activate_custom_input();
                                        q.insert_char(c);
                                    }
                                }
                            }
                            KeyCode::Enter => {
                                let mut s = app_state.lock().await;
                                let is_custom_slot = s
                                    .pending_question
                                    .as_ref()
                                    .map(|q| q.selected == q.options.len())
                                    .unwrap_or(false);
                                if is_custom_slot {
                                    if let Some(q) = s.pending_question.as_mut() {
                                        q.activate_custom_input();
                                    }
                                } else if let Some(q) = s.pending_question.as_ref()
                                    && let Some(answer_event) = ui::question_answer_event(q)
                                {
                                    let _ = app_event_sender.send(answer_event);
                                }
                            }
                            KeyCode::Esc => {
                                let _ = app_event_sender.send(ui::question_cancel_event());
                            }
                            _ => {}
                        }
                        *needs_redraw = true;
                        return Ok(InputFlow::ContinueIteration);
                    }
                }

                {
                    let s = app_state.lock().await;
                    if s.settings_picker
                        == Some(terminal_agent::controller::SettingsPicker::Verbosity)
                    {
                        drop(s);
                        match key.code {
                            KeyCode::Up => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index = s.modal_picker_index.saturating_sub(1);
                            }
                            KeyCode::Down => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index =
                                    s.modal_picker_index.saturating_add(1).min(1);
                            }
                            KeyCode::Enter => {
                                let mut s = app_state.lock().await;
                                let new_verbosity = match s.modal_picker_index {
                                    0 => Verbosity::Low,
                                    1 => Verbosity::High,
                                    _ => Verbosity::Low,
                                };
                                s.verbosity = new_verbosity.clone();
                                s.config.verbosity = new_verbosity;
                                terminal_agent::controller::save_config(&s.config);
                                s.close_modal_status();
                            }
                            KeyCode::Esc => {
                                let mut s = app_state.lock().await;
                                s.close_modal_status();
                            }
                            _ => {}
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }

                    if s.settings_picker
                        == Some(terminal_agent::controller::SettingsPicker::Thinking)
                    {
                        drop(s);
                        match key.code {
                            KeyCode::Up => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index = s.modal_picker_index.saturating_sub(1);
                            }
                            KeyCode::Down => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index =
                                    s.modal_picker_index.saturating_add(1).min(2);
                            }
                            KeyCode::Enter => {
                                let mut s = app_state.lock().await;
                                let value = match s.modal_picker_index {
                                    0 => Some(true),
                                    1 => Some(false),
                                    _ => None,
                                };
                                let url = s.api_base_url.clone();
                                if let Some(profile) =
                                    s.config.models.iter_mut().find(|p| p.url == url)
                                {
                                    profile.enable_thinking = value;
                                }
                                terminal_agent::controller::save_config(&s.config);
                                s.close_modal_status();
                            }
                            KeyCode::Esc => {
                                let mut s = app_state.lock().await;
                                s.close_modal_status();
                            }
                            _ => {}
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }

                    if s.settings_picker == Some(terminal_agent::controller::SettingsPicker::Effort)
                    {
                        drop(s);
                        match key.code {
                            KeyCode::Up => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index = s.modal_picker_index.saturating_sub(1);
                            }
                            KeyCode::Down => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index =
                                    s.modal_picker_index.saturating_add(1).min(3);
                            }
                            KeyCode::Enter => {
                                let mut s = app_state.lock().await;
                                let value = match s.modal_picker_index {
                                    0 => Some("low".to_string()),
                                    1 => Some("medium".to_string()),
                                    2 => Some("high".to_string()),
                                    _ => None,
                                };
                                let url = s.api_base_url.clone();
                                if let Some(profile) =
                                    s.config.models.iter_mut().find(|p| p.url == url)
                                {
                                    profile.reasoning_effort = value;
                                }
                                terminal_agent::controller::save_config(&s.config);
                                s.close_modal_status();
                            }
                            KeyCode::Esc => {
                                let mut s = app_state.lock().await;
                                s.close_modal_status();
                            }
                            _ => {}
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }

                    if s.settings_picker
                        == Some(terminal_agent::controller::SettingsPicker::Protocol)
                    {
                        drop(s);
                        match key.code {
                            KeyCode::Up => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index = s.modal_picker_index.saturating_sub(1);
                            }
                            KeyCode::Down => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index =
                                    s.modal_picker_index.saturating_add(1).min(2);
                            }
                            KeyCode::Enter => {
                                let mut s = app_state.lock().await;
                                let (protocol, label) = match s.modal_picker_index {
                                    0 => (
                                        terminal_agent::config::ToolProtocol::Json,
                                        "JSON (```tool)",
                                    ),
                                    1 => (
                                        terminal_agent::config::ToolProtocol::Native,
                                        "Native ([TOOL_CALLS])",
                                    ),
                                    _ => (
                                        terminal_agent::config::ToolProtocol::ApiNative,
                                        "ApiNative (schema in request `tools`, structured `tool_calls` back)",
                                    ),
                                };
                                let url = s.api_base_url.clone();
                                let scoped = s
                                    .config
                                    .models
                                    .iter_mut()
                                    .find(|profile| profile.url == url);
                                if let Some(profile) = scoped {
                                    profile.tool_protocol = Some(protocol);
                                } else {
                                    s.config.tool_protocol = protocol;
                                }
                                terminal_agent::controller::save_config(&s.config);
                                let active_model = s.model_name.clone();
                                s.set_transient_notice(format!(
                                    "Switched tool protocol to {label} for model '{active_model}'."
                                ));
                                s.close_modal_status();
                            }
                            KeyCode::Esc => {
                                let mut s = app_state.lock().await;
                                s.close_modal_status();
                            }
                            _ => {}
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }

                    if s.settings_picker == Some(terminal_agent::controller::SettingsPicker::Yolo) {
                        drop(s);
                        match key.code {
                            KeyCode::Up => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index = s.modal_picker_index.saturating_sub(1);
                            }
                            KeyCode::Down => {
                                let mut s = app_state.lock().await;
                                s.modal_picker_index =
                                    s.modal_picker_index.saturating_add(1).min(1);
                            }
                            KeyCode::Enter => {
                                let mut s = app_state.lock().await;
                                let enable = s.modal_picker_index == 0;
                                s.auto_confirm = enable;
                                let status = if enable { "enabled" } else { "disabled" };
                                s.set_transient_notice(format!("YOLO mode {status}"));
                                s.close_modal_status();
                            }
                            KeyCode::Esc => {
                                let mut s = app_state.lock().await;
                                s.close_modal_status();
                            }
                            _ => {}
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }
                }

                let mut s = app_state.lock().await;
                if s.show_subagent_picker {
                    let total = s.subagents.len() + 1;
                    match subagent_picker_action(key.code) {
                        Some(SubagentPickerAction::Close) => {
                            s.show_subagent_picker = false;
                        }
                        Some(SubagentPickerAction::MoveUp) => {
                            s.subagent_picker_index = picker_selection_for_key(
                                s.subagent_picker_index,
                                total,
                                KeyCode::Up,
                            )
                            .unwrap_or(s.subagent_picker_index);
                        }
                        Some(SubagentPickerAction::MoveDown) => {
                            s.subagent_picker_index = picker_selection_for_key(
                                s.subagent_picker_index,
                                total,
                                KeyCode::Down,
                            )
                            .unwrap_or(s.subagent_picker_index);
                        }
                        Some(SubagentPickerAction::Select) => {
                            let selected = s.subagent_picker_index.min(total.saturating_sub(1));
                            let id = if selected == 0 {
                                0
                            } else {
                                s.subagents[selected - 1].id
                            };
                            s.show_subagent_picker = false;
                            drop(s);
                            let _ = app_event_sender.send(AppEvent::SelectSubagent(id));
                            return Ok(InputFlow::ContinueIteration);
                        }
                        None => {}
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.tasks_panel.is_some() {
                    if let Some(input) = tasks_panel_input_for_key(key.code) {
                        terminal_agent::controller::tasks_panel_input(&mut s, input);
                    }
                    return Ok(InputFlow::ContinueIteration);
                }
                if s.command_panel.is_some() {
                    match key.code {
                        KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q') | KeyCode::Char('Q') => {
                            s.command_panel = None;
                        }
                        KeyCode::Up => s.modal_scroll_row = s.modal_scroll_row.saturating_sub(1),
                        KeyCode::Down => s.modal_scroll_row = s.modal_scroll_row.saturating_add(1),
                        KeyCode::PageUp => {
                            s.modal_scroll_row = s.modal_scroll_row.saturating_sub(10)
                        }
                        KeyCode::PageDown => {
                            s.modal_scroll_row = s.modal_scroll_row.saturating_add(10)
                        }
                        _ => {}
                    }
                    return Ok(InputFlow::ContinueIteration);
                }
                if s.show_context_modal {
                    match key.code {
                        KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q') | KeyCode::Char('Q') => {
                            s.show_context_modal = false;
                        }
                        _ => {}
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_status_modal {
                    if matches!(
                        key.code,
                        KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q') | KeyCode::Char('Q')
                    ) {
                        s.show_status_modal = false;
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_stats_modal {
                    if matches!(
                        key.code,
                        KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q') | KeyCode::Char('Q')
                    ) {
                        s.show_stats_modal = false;
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_session_modal {
                    if matches!(
                        key.code,
                        KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q') | KeyCode::Char('Q')
                    ) {
                        s.show_session_modal = false;
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_history_picker {
                    if key.modifiers.contains(event::KeyModifiers::CONTROL)
                        && key.code == KeyCode::Char('d')
                    {
                        let idx = s
                            .history_picker_index
                            .min(s.history_picker_sessions.len().saturating_sub(1));
                        s.pending_delete_session_idx = Some(idx);
                        drop(s);
                        return Ok(InputFlow::ContinueIteration);
                    }

                    if let Some(del_idx) = s.pending_delete_session_idx {
                        match key.code {
                            KeyCode::Char('y') | KeyCode::Enter => {
                                let action = s
                                    .history_picker_sessions
                                    .get(del_idx)
                                    .and_then(
                                        terminal_agent::app::session_controller::session_id_from_meta,
                                    )
                                    .map(terminal_agent::app::events::SessionAction::Id);
                                s.pending_delete_session_idx = None;
                                if let Some(action) = action {
                                    let _ = app_event_sender.send(AppEvent::DeleteSession(action));
                                }
                            }
                            KeyCode::Esc | KeyCode::Char('n') => {
                                s.pending_delete_session_idx = None;
                            }
                            _ => {}
                        }
                        drop(s);
                        return Ok(InputFlow::ContinueIteration);
                    }

                    match key.code {
                        KeyCode::Esc => {
                            s.show_history_picker = false;
                        }
                        KeyCode::Up => {
                            let len = s.history_picker_sessions.len();
                            s.history_picker_index =
                                picker_selection_for_key(s.history_picker_index, len, key.code)
                                    .unwrap_or(s.history_picker_index);
                        }
                        KeyCode::Down => {
                            let len = s.history_picker_sessions.len();
                            s.history_picker_index =
                                picker_selection_for_key(s.history_picker_index, len, key.code)
                                    .unwrap_or(s.history_picker_index);
                        }
                        KeyCode::Enter => {
                            let idx = s
                                .history_picker_index
                                .min(s.history_picker_sessions.len().saturating_sub(1));
                            if let Some(action) = s
                                .history_picker_sessions
                                .get(idx)
                                .and_then(
                                    terminal_agent::app::session_controller::session_id_from_meta,
                                )
                                .map(terminal_agent::app::events::SessionAction::Id)
                            {
                                let _ = app_event_sender.send(AppEvent::ResumeSession(action));
                            }
                        }
                        _ => {}
                    }

                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_mcp_config {
                    let (existing_mcp_always_include, existing_mcp_client_id) = s
                        .mcp_edit_state
                        .as_ref()
                        .and_then(|edit_state| edit_state.edit_index)
                        .and_then(|idx| s.config.mcp_servers.get(idx))
                        .map(|server| (server.always_include, server.client_id.clone()))
                        .unwrap_or_default();
                    if let Some(ref mut edit_state) = s.mcp_edit_state {
                        if crate::ui::keymap::KeyMap::from_environment().resolve(key)
                            == crate::ui::keymap::KeyAction::Paste
                        {
                            if let Some(payload) = clipboard_paste_payload() {
                                insert_mcp_edit_paste(edit_state, &payload);
                            }
                            drop(s);
                            *needs_redraw = true;
                            return Ok(InputFlow::ContinueIteration);
                        }
                        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
                        let alt = key.modifiers.contains(KeyModifiers::ALT);
                        let super_key = key.modifiers.contains(KeyModifiers::SUPER);

                        match key.code {
                            KeyCode::Esc => {
                                s.mcp_edit_state = None;
                            }
                            KeyCode::Up => {
                                let prev = if edit_state.active_field == 0 {
                                    2
                                } else {
                                    edit_state.active_field - 1
                                };
                                edit_state.set_active_field(prev);
                            }
                            KeyCode::Down | KeyCode::Tab => {
                                let next = (edit_state.active_field + 1) % 3;
                                edit_state.set_active_field(next);
                            }
                            KeyCode::Left => {
                                if alt || ctrl {
                                    edit_state.move_cursor_word_left();
                                } else {
                                    edit_state.move_cursor_left();
                                }
                            }
                            KeyCode::Right => {
                                if alt || ctrl {
                                    edit_state.move_cursor_word_right();
                                } else {
                                    edit_state.move_cursor_right();
                                }
                            }
                            KeyCode::Home => {
                                edit_state.move_cursor_home();
                            }
                            KeyCode::End => {
                                edit_state.move_cursor_end();
                            }
                            KeyCode::Backspace => {
                                if super_key {
                                    edit_state.delete_line_left();
                                } else if alt || ctrl {
                                    edit_state.delete_word_left();
                                } else {
                                    edit_state.delete_char_left();
                                }
                            }
                            KeyCode::Delete => {
                                edit_state.delete_char_right();
                            }
                            KeyCode::Char(c) => {
                                if ctrl && (c == 'w' || c == 'W') {
                                    edit_state.delete_word_left();
                                } else if ctrl && (c == 'u' || c == 'U') {
                                    edit_state.delete_line_left();
                                } else if !ctrl && !super_key {
                                    edit_state.insert_char(c);
                                }
                            }
                            KeyCode::Enter => {
                                let name = edit_state.name_input.trim().to_string();
                                let command = edit_state.command_input.trim().to_string();
                                let args = edit_state
                                    .args_input
                                    .split_whitespace()
                                    .map(|s| s.to_string())
                                    .collect::<Vec<_>>();

                                let remote = command.starts_with("http://")
                                    || command.starts_with("https://");
                                if !name.is_empty() && !command.is_empty() {
                                    let url = remote.then(|| command.clone());
                                    let new_srv = terminal_agent::config::McpServerConfig {
                                        name: name.clone(),
                                        command: if remote { String::new() } else { command },
                                        args: if remote { Vec::new() } else { args },
                                        env: std::collections::HashMap::new(),
                                        url,
                                        headers: std::collections::HashMap::new(),
                                        client_id: existing_mcp_client_id,
                                        enabled: true,
                                        always_include: existing_mcp_always_include,
                                    };

                                    if edit_state.is_add {
                                        s.config.mcp_servers.push(new_srv);
                                    } else if let Some(idx) = edit_state.edit_index
                                        && idx < s.config.mcp_servers.len()
                                    {
                                        let old_name = s.config.mcp_servers[idx].name.clone();
                                        s.config.mcp_servers[idx] = new_srv;
                                        if old_name != name {
                                            terminal_agent::mcp::shutdown_server(&old_name).await;
                                        }
                                    }

                                    terminal_agent::controller::save_config(&s.config);

                                    let name_clone = name.clone();
                                    tokio::spawn(async move {
                                        let _ =
                                            terminal_agent::mcp::start_server_by_name(&name_clone)
                                                .await;
                                    });

                                    s.mcp_edit_state = None;
                                }
                            }
                            _ => {}
                        }
                    } else {
                        match key.code {
                            KeyCode::Esc => {
                                s.show_mcp_config = false;
                            }
                            KeyCode::Up => {
                                let len = s.config.mcp_servers.len();
                                s.mcp_picker_index =
                                    picker_selection_for_key(s.mcp_picker_index, len, key.code)
                                        .unwrap_or(s.mcp_picker_index);
                            }
                            KeyCode::Down => {
                                let len = s.config.mcp_servers.len();
                                s.mcp_picker_index =
                                    picker_selection_for_key(s.mcp_picker_index, len, key.code)
                                        .unwrap_or(s.mcp_picker_index);
                            }
                            KeyCode::Char('a') | KeyCode::Char('A') => {
                                s.mcp_edit_state = Some(terminal_agent::app::McpEditState {
                                    is_add: true,
                                    edit_index: None,
                                    name_input: String::new(),
                                    command_input: String::new(),
                                    args_input: String::new(),
                                    active_field: 0,
                                    cursor_pos: 0,
                                });
                            }
                            KeyCode::Char('e') | KeyCode::Char('E') => {
                                let idx = s.mcp_picker_index;
                                if let Some(srv) = s.config.mcp_servers.get(idx) {
                                    s.mcp_edit_state = Some(terminal_agent::app::McpEditState {
                                        is_add: false,
                                        edit_index: Some(idx),
                                        name_input: srv.name.clone(),
                                        command_input: if srv.is_remote() {
                                            srv.url.clone().unwrap_or_default()
                                        } else {
                                            srv.command.clone()
                                        },
                                        args_input: srv.args.join(" "),
                                        active_field: 0,
                                        cursor_pos: srv.name.len(),
                                    });
                                }
                            }
                            KeyCode::Char('d') | KeyCode::Char('D') => {
                                let idx = s.mcp_picker_index;
                                if idx < s.config.mcp_servers.len() {
                                    let removed = s.config.mcp_servers.remove(idx);
                                    terminal_agent::controller::save_config(&s.config);
                                    let name_clone = removed.name.clone();
                                    tokio::spawn(async move {
                                        terminal_agent::mcp::shutdown_server(&name_clone).await;
                                    });
                                    if s.mcp_picker_index >= s.config.mcp_servers.len()
                                        && s.mcp_picker_index > 0
                                    {
                                        s.mcp_picker_index -= 1;
                                    }
                                }
                            }
                            KeyCode::Enter => {
                                let idx = s.mcp_picker_index;
                                if let Some(srv) = s.config.mcp_servers.get_mut(idx) {
                                    srv.enabled = !srv.enabled;
                                    let name_clone = srv.name.clone();
                                    let enabled = srv.enabled;
                                    terminal_agent::controller::save_config(&s.config);
                                    tokio::spawn(async move {
                                        if enabled {
                                            let _ = terminal_agent::mcp::start_server_by_name(
                                                &name_clone,
                                            )
                                            .await;
                                        } else {
                                            terminal_agent::mcp::shutdown_server(&name_clone).await;
                                        }
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_model_picker {
                    if crate::ui::keymap::KeyMap::from_environment().resolve(key)
                        == crate::ui::keymap::KeyAction::Paste
                    {
                        if let Some(payload) = clipboard_paste_payload() {
                            insert_picker_search_text(&mut s, PickerSearchTarget::Model, &payload);
                        }
                        drop(s);
                        return Ok(InputFlow::ContinueIteration);
                    }
                    match key.code {
                        KeyCode::Esc => {
                            s.show_model_picker = false;
                        }
                        KeyCode::Up => {
                            let len = terminal_agent::app::get_picker_items_count(&s);
                            s.model_picker_index =
                                picker_selection_for_key(s.model_picker_index, len, key.code)
                                    .unwrap_or(s.model_picker_index);
                        }
                        KeyCode::Down => {
                            let len = terminal_agent::app::get_picker_items_count(&s);
                            s.model_picker_index =
                                picker_selection_for_key(s.model_picker_index, len, key.code)
                                    .unwrap_or(s.model_picker_index);
                        }
                        KeyCode::Enter => {
                            terminal_agent::app::select_picker_model(&mut s);
                            s.show_model_picker = false;
                            terminal_agent::app::spawn_context_window_detection(
                                Arc::clone(&app_state),
                                client.clone(),
                            );
                        }
                        _ => {
                            handle_picker_search_key(&mut s, PickerSearchTarget::Model, key);
                        }
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_theme_picker {
                    let themes = crate::ui::theme::load_available_themes();
                    let len = themes.len();
                    match key.code {
                        KeyCode::Esc => {
                            s.config.theme = s.theme_picker_initial.clone();
                            s.show_theme_picker = false;
                        }
                        KeyCode::Up | KeyCode::Char('k') => {
                            s.theme_picker_index =
                                move_picker_selection(s.theme_picker_index, len, false);
                            if len > 0 {
                                s.config.theme = themes[s.theme_picker_index].name.clone();
                            }
                        }
                        KeyCode::Down | KeyCode::Char('j') => {
                            s.theme_picker_index =
                                move_picker_selection(s.theme_picker_index, len, true);
                            if len > 0 {
                                s.config.theme = themes[s.theme_picker_index].name.clone();
                            }
                        }
                        KeyCode::Enter => {
                            let selected = themes[s.theme_picker_index.min(len.saturating_sub(1))]
                                .name
                                .clone();
                            s.config.theme = selected.clone();
                            s.show_theme_picker = false;
                            terminal_agent::controller::save_config(&s.config);
                            s.set_transient_notice(format!("Theme set to '{}'", selected));
                        }
                        _ => {}
                    }
                    drop(s);
                    return Ok(InputFlow::ContinueIteration);
                }

                if s.show_command_picker {
                    let filtered_items = filtered_command_picker_items(&s.command_picker_search);

                    if crate::ui::keymap::KeyMap::from_environment().resolve(key)
                        == crate::ui::keymap::KeyAction::Paste
                    {
                        if let Some(payload) = clipboard_paste_payload() {
                            insert_picker_search_text(
                                &mut s,
                                PickerSearchTarget::Command,
                                &payload,
                            );
                        }
                        drop(s);
                        return Ok(InputFlow::ContinueIteration);
                    }

                    let mut exit_flag = false;
                    match key.code {
                        KeyCode::Esc => {
                            s.show_command_picker = false;
                        }
                        KeyCode::Up => {
                            let len = filtered_items.len();
                            s.command_picker_index =
                                picker_selection_for_key(s.command_picker_index, len, key.code)
                                    .unwrap_or(s.command_picker_index);
                        }
                        KeyCode::Down => {
                            let len = filtered_items.len();
                            s.command_picker_index =
                                picker_selection_for_key(s.command_picker_index, len, key.code)
                                    .unwrap_or(s.command_picker_index);
                        }
                        KeyCode::Enter => {
                            let idx = s
                                .command_picker_index
                                .min(filtered_items.len().saturating_sub(1));
                            if !filtered_items.is_empty() {
                                let item = filtered_items[idx];
                                s.show_command_picker = false;
                                if item.shortcut == "ctrl+c" {
                                    exit_flag = true;
                                } else {
                                    s.input_buffer = item.shortcut.to_owned();
                                    s.cursor_position = s.input_buffer.len();
                                    drop(s);
                                    if open_demo_if_requested(app_state, demo_state).await {
                                        *needs_redraw = true;
                                        return Ok(InputFlow::ContinueIteration);
                                    }
                                    let should_exit =
                                        terminal_agent::app::handle_enter_with_ui_events(
                                            app_state,
                                            client,
                                            current_cancel_token,
                                            agent_ui_event_sender.clone(),
                                            &|| {
                                                crate::ui::theme::load_available_themes()
                                                    .into_iter()
                                                    .map(|theme| theme.name)
                                                    .collect()
                                            },
                                        )
                                        .await;
                                    *needs_redraw = true;
                                    return Ok(if should_exit {
                                        InputFlow::Exit { update: false }
                                    } else {
                                        InputFlow::ContinueIteration
                                    });
                                }
                            } else {
                                s.show_command_picker = false;
                            }
                        }
                        _ => {
                            handle_picker_search_key(&mut s, PickerSearchTarget::Command, key);
                        }
                    }
                    drop(s);
                    if exit_flag {
                        return Ok(InputFlow::Exit { update: false });
                    }
                    return Ok(InputFlow::ContinueIteration);
                }
                drop(s);
                if transcript_navigation {
                    let page = terminal_runtime.terminal().area().height.saturating_sub(4) as usize;
                    let page = if transcript_state.selection.is_dragging() {
                        1
                    } else {
                        page.max(1)
                    };
                    if transcript_state.selection.is_active() {
                        let direction = if matches!(key.code, KeyCode::PageUp | KeyCode::Up) {
                            -1
                        } else {
                            1
                        };
                        transcript_state.selection.queue_scroll(direction, page);
                        frame_requester.schedule_frame();
                    } else if matches!(key.code, KeyCode::PageUp | KeyCode::Up) {
                        transcript_state.scroll_up(page);
                    } else {
                        transcript_state.scroll_down(page);
                    }
                    return Ok(InputFlow::ContinueIteration);
                }
                if return_to_latest_for_key(transcript_state, key.code) {
                    return Ok(InputFlow::ContinueIteration);
                }
                if key.code == KeyCode::Enter
                    && !key.modifiers.intersects(
                        event::KeyModifiers::SHIFT
                            | event::KeyModifiers::CONTROL
                            | event::KeyModifiers::ALT,
                    )
                    && open_demo_if_requested(app_state, demo_state).await
                {
                    return Ok(InputFlow::ContinueIteration);
                }
                match {
                    let mut state = app_state.lock().await;
                    composer.handle_key(&mut state, key)
                } {
                    ui::ComposerAction::Handled => {
                        *needs_redraw = true;
                        return Ok(InputFlow::ContinueIteration);
                    }
                    ui::ComposerAction::Submit => {
                        if terminal_agent::app::handle_enter_with_ui_events(
                            &app_state,
                            &client,
                            current_cancel_token,
                            agent_ui_event_sender.clone(),
                            &|| {
                                crate::ui::theme::load_available_themes()
                                    .into_iter()
                                    .map(|t| t.name)
                                    .collect()
                            },
                        )
                        .await
                        {
                            return Ok(InputFlow::Exit { update: false });
                        }
                        *needs_redraw = true;
                        return Ok(InputFlow::ContinueIteration);
                    }
                    ui::ComposerAction::ClearScreen => {
                        terminal_runtime.terminal().clear()?;
                        return Ok(InputFlow::ContinueIteration);
                    }
                    ui::ComposerAction::Paste => {
                        if let Some(payload) = clipboard_paste_payload() {
                            let mut state = app_state.lock().await;
                            insert_clipboard_paste(composer, &mut state, &payload);
                        }
                        *needs_redraw = true;
                        return Ok(InputFlow::ContinueIteration);
                    }
                    action @ (ui::ComposerAction::ToggleExpandAll
                    | ui::ComposerAction::ToggleExpandStep) => {
                        let step = matches!(action, ui::ComposerAction::ToggleExpandStep);
                        let mut state = app_state.lock().await;
                        let width = terminal_runtime.terminal().area().width;
                        toggle_tool_expansion(&mut state, width, step);
                        *needs_redraw = true;
                        return Ok(InputFlow::ContinueIteration);
                    }
                    ui::ComposerAction::Unhandled => {}
                }

                match key.code {
                    KeyCode::Esc => {
                        let mut s = app_state.lock().await;
                        if s.dismiss_completion() {
                        } else if s.sel_start.is_some() || s.sel_end.is_some() {
                            s.clear_selection();
                        } else if !s.input_buffer.is_empty()
                            && matches!(s.status, AppStatus::Idle)
                            && s.running_tools.is_empty()
                        {
                            s.input_buffer.clear();
                            s.cursor_position = 0;
                        } else {
                            drop(s);
                            terminal_agent::app::handle_escape(&app_state, current_cancel_token)
                                .await;
                        }
                        *needs_redraw = true;
                    }
                    KeyCode::Up => {
                        let mut s = app_state.lock().await;
                        let completion_len = terminal_agent::app::get_completion_len(
                            &s.input_buffer,
                            s.cursor_position,
                        );
                        if s.active_suggestion_index.is_some() && completion_len > 0 {
                            let current = s.active_suggestion_index.unwrap_or(0);
                            s.active_suggestion_index = Some(if current == 0 {
                                completion_len - 1
                            } else {
                                current - 1
                            });
                        } else {
                            s.active_suggestion_index = None;
                            if s.input_buffer.is_empty() || s.history_index.is_some() {
                                let pulled = s.history_index.is_none() && s.pop_queued_prompt();
                                if !pulled {
                                    s.history_up();
                                }
                            } else {
                                s.move_cursor_line_up();
                            }
                        }
                    }
                    KeyCode::Down => {
                        let mut s = app_state.lock().await;
                        let completion_len = terminal_agent::app::get_completion_len(
                            &s.input_buffer,
                            s.cursor_position,
                        );
                        if s.active_suggestion_index.is_some() && completion_len > 0 {
                            let current = s.active_suggestion_index.unwrap_or(0);
                            s.active_suggestion_index = Some(if current + 1 >= completion_len {
                                0
                            } else {
                                current + 1
                            });
                        } else {
                            s.active_suggestion_index = None;
                            if s.history_index.is_some() {
                                s.history_down();
                            } else {
                                s.move_cursor_line_down();
                            }
                        }
                    }
                    KeyCode::Left => {
                        let mut s = app_state.lock().await;
                        if key.modifiers.is_empty()
                            && s.input_buffer.is_empty()
                            && !s.subagents.is_empty()
                        {
                            open_overlay(&mut s, terminal_agent::app::events::Overlay::Subagents);
                            return Ok(InputFlow::ContinueIteration);
                        }
                        let shift = key.modifiers.contains(event::KeyModifiers::SHIFT);
                        let alt = key.modifiers.contains(event::KeyModifiers::ALT)
                            || key.modifiers.contains(event::KeyModifiers::META);
                        if alt
                            && !shift
                            && s.input_buffer.is_empty()
                            && let Some(id) = sessions::adjacent_context_id(&s, false)
                        {
                            drop(s);
                            let _ = app_event_sender.send(AppEvent::SelectSubagent(id));
                            return Ok(InputFlow::ContinueIteration);
                        }
                        if shift && s.composer_selection_anchor.is_none() {
                            s.composer_selection_anchor = Some(s.cursor_position);
                        }
                        if alt {
                            s.move_cursor_word_left();
                        } else {
                            s.move_cursor_left();
                        }
                        if !shift {
                            s.composer_selection_anchor = None;
                        } else if s.composer_selection_anchor == Some(s.cursor_position) {
                            s.composer_selection_anchor = None;
                        }
                    }
                    KeyCode::Right => {
                        let mut s = app_state.lock().await;
                        if key.modifiers.is_empty()
                            && let Some(id) = agent_context_return_target(&s, key.code)
                        {
                            drop(s);
                            let _ = app_event_sender.send(AppEvent::SelectSubagent(id));
                            return Ok(InputFlow::ContinueIteration);
                        }
                        let shift = key.modifiers.contains(event::KeyModifiers::SHIFT);
                        let alt = key.modifiers.contains(event::KeyModifiers::ALT)
                            || key.modifiers.contains(event::KeyModifiers::META);
                        if alt
                            && !shift
                            && s.input_buffer.is_empty()
                            && let Some(id) = sessions::adjacent_context_id(&s, true)
                        {
                            drop(s);
                            let _ = app_event_sender.send(AppEvent::SelectSubagent(id));
                            return Ok(InputFlow::ContinueIteration);
                        }
                        if shift && s.composer_selection_anchor.is_none() {
                            s.composer_selection_anchor = Some(s.cursor_position);
                        }
                        if alt {
                            s.move_cursor_word_right();
                        } else {
                            s.move_cursor_right();
                        }
                        if !shift {
                            s.composer_selection_anchor = None;
                        } else if s.composer_selection_anchor == Some(s.cursor_position) {
                            s.composer_selection_anchor = None;
                        }
                    }
                    KeyCode::Home => {
                        let mut s = app_state.lock().await;
                        let shift = key.modifiers.contains(event::KeyModifiers::SHIFT);
                        if shift && s.composer_selection_anchor.is_none() {
                            s.composer_selection_anchor = Some(s.cursor_position);
                        }
                        s.move_cursor_to_start();
                        if !shift {
                            s.composer_selection_anchor = None;
                        } else if s.composer_selection_anchor == Some(s.cursor_position) {
                            s.composer_selection_anchor = None;
                        }
                    }
                    KeyCode::End => {
                        let mut s = app_state.lock().await;
                        let shift = key.modifiers.contains(event::KeyModifiers::SHIFT);
                        if shift && s.composer_selection_anchor.is_none() {
                            s.composer_selection_anchor = Some(s.cursor_position);
                        }
                        s.move_cursor_to_end();
                        if !shift {
                            s.composer_selection_anchor = None;
                        } else if s.composer_selection_anchor == Some(s.cursor_position) {
                            s.composer_selection_anchor = None;
                        }
                    }
                    KeyCode::Char('l') if key.modifiers.contains(event::KeyModifiers::CONTROL) => {
                        terminal_runtime.terminal().clear()?;
                    }
                    KeyCode::Enter => {
                        let modifiers = key.modifiers;
                        if modifiers.contains(event::KeyModifiers::SHIFT)
                            || modifiers.contains(event::KeyModifiers::CONTROL)
                            || modifiers.contains(event::KeyModifiers::ALT)
                        {
                            let mut s = app_state.lock().await;
                            s.insert_char('\n');
                            s.reset_suggestion_cycle();
                        } else {
                            if open_demo_if_requested(app_state, demo_state).await {
                                return Ok(InputFlow::ContinueIteration);
                            }
                            if terminal_agent::app::handle_enter_with_ui_events(
                                &app_state,
                                &client,
                                current_cancel_token,
                                agent_ui_event_sender.clone(),
                                &|| {
                                    crate::ui::theme::load_available_themes()
                                        .into_iter()
                                        .map(|t| t.name)
                                        .collect()
                                },
                            )
                            .await
                            {
                                return Ok(InputFlow::Exit { update: false });
                            }
                        }
                    }
                    KeyCode::Char('v') | KeyCode::Char('V')
                        if key.modifiers.contains(event::KeyModifiers::CONTROL)
                            || key.modifiers.contains(event::KeyModifiers::SUPER)
                            || key.modifiers.contains(event::KeyModifiers::META) =>
                    {
                        if let Some(payload) = clipboard_paste_payload() {
                            let mut s = app_state.lock().await;
                            insert_clipboard_paste(composer, &mut s, &payload);
                        }
                    }
                    KeyCode::Char('p') | KeyCode::Char('n')
                        if key.modifiers.contains(event::KeyModifiers::CONTROL) =>
                    {
                        let mut s = app_state.lock().await;
                        let completion_len = terminal_agent::app::get_completion_len(
                            &s.input_buffer,
                            s.cursor_position,
                        );
                        if s.active_suggestion_index.is_some() && completion_len > 0 {
                            let current = s.active_suggestion_index.unwrap_or(0);
                            s.active_suggestion_index = Some(if key.code == KeyCode::Char('p') {
                                if current == 0 {
                                    completion_len - 1
                                } else {
                                    current - 1
                                }
                            } else if current + 1 >= completion_len {
                                0
                            } else {
                                current + 1
                            });
                        } else if key.code == KeyCode::Char('p') {
                            s.show_command_picker = true;
                            s.command_picker_index = 0;
                            s.command_picker_search.clear();
                        }
                    }

                    KeyCode::Char(c) => {
                        let mut s = app_state.lock().await;
                        let ctrl = key.modifiers.contains(event::KeyModifiers::CONTROL);
                        let alt = key.modifiers.contains(event::KeyModifiers::ALT)
                            || key.modifiers.contains(event::KeyModifiers::META);
                        let cmd = key.modifiers.contains(event::KeyModifiers::SUPER);

                        if c == '\x7f' || c == '\x08' || c == '\x17' {
                            if alt || cmd || c == '\x17' {
                                s.delete_word_backspace();
                            } else {
                                s.delete_char_backspace();
                            }
                            s.reset_suggestion_cycle();
                        } else if cmd {
                            if c == 'u' {
                                s.kill_line_to_start();
                                s.reset_suggestion_cycle();
                            }
                        } else if (alt && c == 'b') || c == '∫' {
                            if s.input_buffer.is_empty()
                                && let Some(id) = sessions::adjacent_context_id(&s, false)
                            {
                                drop(s);
                                let _ = app_event_sender.send(AppEvent::SelectSubagent(id));
                                return Ok(InputFlow::ContinueIteration);
                            }
                            s.move_cursor_word_left();
                        } else if (alt && c == 'f') || c == 'ƒ' {
                            if s.input_buffer.is_empty()
                                && let Some(id) = sessions::adjacent_context_id(&s, true)
                            {
                                drop(s);
                                let _ = app_event_sender.send(AppEvent::SelectSubagent(id));
                                return Ok(InputFlow::ContinueIteration);
                            }
                            s.move_cursor_word_right();
                        } else if (alt && c == 'd') || c == '∂' {
                            s.delete_word_forward();
                            s.reset_suggestion_cycle();
                        } else if ctrl && c == 'j' {
                            s.insert_char('\n');
                            s.reset_suggestion_cycle();
                        } else if ctrl && c == 'a' {
                            s.move_cursor_to_start();
                        } else if ctrl && c == 'e' {
                            s.move_cursor_to_end();
                        } else if ctrl && c == 'u' {
                            s.kill_line_to_start();
                            s.reset_suggestion_cycle();
                        } else if ctrl && c == 'w' {
                            s.delete_word_backspace();
                            s.reset_suggestion_cycle();
                        } else if c == '?' && !ctrl && !alt && !cmd && s.input_buffer.is_empty() {
                            s.history.push(ChatMessage::new(
                                "system",
                                terminal_agent::app::build_help_text(),
                            ));
                            s.request_redraw();
                        } else if !ctrl && !alt && !c.is_control() {
                            s.insert_char(c);
                            s.reset_suggestion_cycle();
                        }
                    }
                    KeyCode::Backspace => {
                        let mut s = app_state.lock().await;
                        let alt = key.modifiers.contains(event::KeyModifiers::ALT)
                            || key.modifiers.contains(event::KeyModifiers::META);
                        let ctrl = key.modifiers.contains(event::KeyModifiers::CONTROL);
                        let cmd = key.modifiers.contains(event::KeyModifiers::SUPER);
                        if cmd {
                            s.kill_line_to_start();
                        } else if alt || ctrl {
                            s.delete_word_backspace();
                        } else {
                            s.delete_char_backspace();
                        }
                        s.reset_suggestion_cycle();
                    }
                    KeyCode::Delete => {
                        let mut s = app_state.lock().await;
                        let alt = key.modifiers.contains(event::KeyModifiers::ALT)
                            || key.modifiers.contains(event::KeyModifiers::META);
                        let cmd = key.modifiers.contains(event::KeyModifiers::SUPER);
                        if cmd {
                            s.kill_line_to_start();
                        } else if alt {
                            s.delete_word_forward();
                        } else {
                            s.delete_char_delete();
                        }
                        s.reset_suggestion_cycle();
                    }
                    _ => {}
                }
            }
            TuiEvent::Mouse(mouse) => {
                match mouse.kind {
                    event::MouseEventKind::Down(event::MouseButton::Left)
                        if transcript_state
                            .follow_control()
                            .area()
                            .is_some_and(|area| {
                                area.contains(ratatui::layout::Position::new(
                                    mouse.column,
                                    mouse.row,
                                ))
                            }) =>
                    {
                        transcript_state.jump_to_latest();
                        frame_requester.schedule_frame();
                    }
                    event::MouseEventKind::Down(event::MouseButton::Left)
                        if transcript_state
                            .panel_target_at(mouse.column, mouse.row)
                            .is_some() =>
                    {
                        let keys = match transcript_state
                            .panel_target_at(mouse.column, mouse.row)
                            .expect("checked")
                        {
                            ui::PanelTarget::Escape => vec![KeyCode::Esc],
                            ui::PanelTarget::ListRow(rows) => {
                                let step = if rows < 0 { KeyCode::Up } else { KeyCode::Down };
                                let mut keys = vec![step; rows.unsigned_abs()];
                                keys.push(KeyCode::Enter);
                                keys
                            }
                        };
                        for key in keys {
                            let _ = app_event_sender.send(AppEvent::Tui(TuiEvent::Key(
                                event::KeyEvent::new(key, event::KeyModifiers::NONE),
                            )));
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }
                    event::MouseEventKind::Moved => {
                        if transcript_state.hover_at(mouse.column, mouse.row) {
                            frame_requester.schedule_frame();
                        }
                        return Ok(InputFlow::ContinueIteration);
                    }
                    event::MouseEventKind::Down(event::MouseButton::Left)
                        if transcript_state.tasks_chip_at(mouse.column, mouse.row) =>
                    {
                        let mut state = app_state.lock().await;
                        if !state.modal_open() {
                            terminal_agent::controller::show_tasks_panel(&mut state);
                        }
                        *needs_redraw = true;
                        return Ok(InputFlow::ContinueIteration);
                    }
                    event::MouseEventKind::ScrollUp | event::MouseEventKind::ScrollDown
                        if app_state.lock().await.tasks_panel.is_some() =>
                    {
                        let input = if mouse.kind == event::MouseEventKind::ScrollUp {
                            terminal_agent::controller::TasksPanelInput::Up
                        } else {
                            terminal_agent::controller::TasksPanelInput::Down
                        };
                        let mut state = app_state.lock().await;
                        terminal_agent::controller::tasks_panel_input(&mut state, input);
                        *needs_redraw = true;
                    }
                    event::MouseEventKind::ScrollUp
                        if transcript_state.panel_selection_area.is_some() =>
                    {
                        let mut state = app_state.lock().await;
                        scroll_panel_selection(transcript_state, &mut state.modal_scroll_row, -1);
                        frame_requester.schedule_frame();
                    }
                    event::MouseEventKind::ScrollDown
                        if transcript_state.panel_selection_area.is_some() =>
                    {
                        let mut state = app_state.lock().await;
                        scroll_panel_selection(transcript_state, &mut state.modal_scroll_row, 1);
                        frame_requester.schedule_frame();
                    }
                    event::MouseEventKind::ScrollUp if transcript_state.selection.is_active() => {
                        transcript_state
                            .selection
                            .queue_scroll(-1, ui::WHEEL_SCROLL_LINES);
                    }
                    event::MouseEventKind::ScrollDown if transcript_state.selection.is_active() => {
                        transcript_state
                            .selection
                            .queue_scroll(1, ui::WHEEL_SCROLL_LINES);
                    }
                    event::MouseEventKind::ScrollUp => {
                        transcript_state.scroll_up(ui::WHEEL_SCROLL_LINES);
                    }
                    event::MouseEventKind::ScrollDown => {
                        transcript_state.scroll_down(ui::WHEEL_SCROLL_LINES);
                    }
                    _ => {
                        if matches!(
                            mouse.kind,
                            event::MouseEventKind::Down(event::MouseButton::Left)
                                | event::MouseEventKind::Drag(event::MouseButton::Left)
                                | event::MouseEventKind::Up(event::MouseButton::Left)
                        ) {
                            let mut state = app_state.lock().await;
                            let in_composer = !state.modal_open()
                                && state.status != AppStatus::AwaitingQuestion
                                && state.status != AppStatus::AwaitingToolConfirmation
                                && state.input_text_area.is_some();
                            if in_composer {
                                let area = state.input_text_area.expect("checked");
                                let rect = ratatui::layout::Rect::new(
                                    area.x,
                                    area.y,
                                    area.width,
                                    area.height,
                                );
                                let cursor_opt = ui::composer_cursor_from_mouse(
                                    &state.input_buffer,
                                    state.cursor_position,
                                    state.get_command_suggestion().as_deref(),
                                    rect,
                                    mouse.column,
                                    mouse.row,
                                );
                                let clamped = cursor_opt.or_else(|| {
                                    if mouse.row < area.y {
                                        Some(0)
                                    } else if mouse.row >= area.y.saturating_add(area.height) {
                                        Some(state.input_buffer.len())
                                    } else {
                                        None
                                    }
                                });
                                match mouse.kind {
                                    event::MouseEventKind::Down(event::MouseButton::Left)
                                        if mouse.modifiers.is_empty() =>
                                    {
                                        if let Some(cursor) = cursor_opt {
                                            state.cursor_position = cursor;
                                            state.composer_selection_anchor = Some(cursor);
                                            state.composer_selecting = true;
                                            state.reset_suggestion_cycle();
                                            state.request_redraw();
                                            transcript_state.selection.clear();
                                            frame_requester.schedule_frame();
                                            return Ok(InputFlow::ContinueIteration);
                                        }
                                    }
                                    event::MouseEventKind::Drag(event::MouseButton::Left)
                                        if state.composer_selecting =>
                                    {
                                        if let Some(cursor) = clamped {
                                            state.cursor_position = cursor;
                                            state.request_redraw();
                                            frame_requester.schedule_frame();
                                            return Ok(InputFlow::ContinueIteration);
                                        }
                                        frame_requester.schedule_frame();
                                        return Ok(InputFlow::ContinueIteration);
                                    }
                                    event::MouseEventKind::Up(event::MouseButton::Left)
                                        if state.composer_selecting =>
                                    {
                                        if let Some(cursor) = clamped {
                                            state.cursor_position = cursor;
                                        }
                                        state.composer_selecting = false;
                                        if state.composer_selection_anchor
                                            == Some(state.cursor_position)
                                        {
                                            state.composer_selection_anchor = None;
                                        }
                                        state.request_redraw();
                                        frame_requester.schedule_frame();
                                        return Ok(InputFlow::ContinueIteration);
                                    }
                                    _ => {}
                                }
                            }
                            if mouse.kind == event::MouseEventKind::Down(event::MouseButton::Left)
                                && mouse.modifiers.is_empty()
                                && state.has_composer_selection()
                            {
                                state.clear_composer_selection();
                            }
                        }
                        if transcript_state.panel_selection_area.is_some() {
                            let selected = transcript_state.panel_selection.mouse(mouse);
                            if let Some(text) = selected {
                                report_selection_copy(
                                    app_state,
                                    &text,
                                    terminal_agent::clipboard::copy_to_clipboard,
                                )
                                .await;
                            }
                            frame_requester.schedule_frame();
                            return Ok(InputFlow::ContinueIteration);
                        }
                        match mouse.kind {
                            event::MouseEventKind::Down(event::MouseButton::Left) => {
                                transcript_state.tool_click = transcript_state
                                    .tool_block_at(mouse.column, mouse.row)
                                    .filter(|_| mouse.modifiers.is_empty())
                                    .map(|block| ((mouse.column, mouse.row), block));
                            }
                            event::MouseEventKind::Up(event::MouseButton::Left) => {}
                            _ => transcript_state.tool_click = None,
                        }
                        let selected = if mouse.kind
                            == event::MouseEventKind::Down(event::MouseButton::Left)
                            && !(mouse.modifiers.contains(KeyModifiers::SHIFT)
                                && transcript_state.selection.has_selection())
                        {
                            let snapshot = {
                                let state = app_state.lock().await;
                                ui::render_snapshot::render_snapshot(
                                    &terminal_agent::controller::render_state(&state),
                                )
                            };
                            let scroll_rows = transcript_state.scroll_rows();
                            transcript_state.selection.begin_with_snapshot(
                                mouse,
                                snapshot,
                                scroll_rows,
                            );
                            None
                        } else {
                            transcript_state.selection.mouse(mouse)
                        };
                        if mouse.kind == event::MouseEventKind::Up(event::MouseButton::Left)
                            && let Some((pressed, block)) = transcript_state.tool_click.take()
                            && pressed == (mouse.column, mouse.row)
                            && !transcript_state.selection.has_selection()
                        {
                            let mut state = app_state.lock().await;
                            if !state.modal_open() {
                                let width = terminal_runtime.terminal().area().width;
                                toggle_tool_block(&mut state, width, block);
                                *needs_redraw = true;
                            }
                        }
                        if let Some(text) = selected {
                            report_selection_copy(
                                app_state,
                                &text,
                                terminal_agent::clipboard::copy_to_clipboard,
                            )
                            .await;
                        }
                        frame_requester.schedule_frame();
                        return Ok(InputFlow::ContinueIteration);
                    }
                }
                frame_requester.schedule_frame();
                return Ok(InputFlow::ContinueIteration);
            }
            TuiEvent::FocusGained => {
                *terminal_focused = true;
                *needs_redraw = true;
            }
            TuiEvent::FocusLost => {
                *terminal_focused = false;
                *needs_redraw = true;
            }
            TuiEvent::Paste(text) => {
                transcript_state.selection.clear();
                app_state.lock().await.mark_user_activity();
                if text.trim().is_empty()
                    && let Some(img_markdown) =
                        terminal_agent::clipboard::paste_image_from_clipboard()
                {
                    let mut s = app_state.lock().await;
                    if !s.show_mcp_config && s.status != AppStatus::AwaitingQuestion {
                        composer.handle_paste(&mut s, &img_markdown);
                    }
                    *needs_redraw = true;
                    return Ok(InputFlow::ContinueIteration);
                }
                let mut s = app_state.lock().await;
                if s.show_model_picker {
                    insert_picker_search_text(&mut s, PickerSearchTarget::Model, &text);
                    *needs_redraw = true;
                    return Ok(InputFlow::ContinueIteration);
                }
                if s.show_command_picker {
                    insert_picker_search_text(&mut s, PickerSearchTarget::Command, &text);
                    *needs_redraw = true;
                    return Ok(InputFlow::ContinueIteration);
                }
                let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
                if s.status == AppStatus::AwaitingQuestion && !s.user_overlay_open() {
                    if let Some(q) = s.pending_question.as_mut() {
                        if q.custom_input.is_some() {
                            insert_question_answer_text(q, &normalized);
                        }
                    }
                } else if s.show_mcp_config {
                    if let Some(ref mut edit_state) = s.mcp_edit_state {
                        insert_mcp_edit_paste(edit_state, &normalized);
                    }
                } else {
                    composer.handle_paste(&mut s, &normalized);
                }
                *needs_redraw = true;
            }
            TuiEvent::Resize { .. } => {
                *needs_redraw = true;
            }
            TuiEvent::Draw => *needs_redraw = true,
        },
        _ => {}
    }
    Ok(InputFlow::ContinueLoop)
}
