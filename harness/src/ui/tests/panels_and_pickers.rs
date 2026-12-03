use super::*;

#[test]
fn model_picker_keeps_multiple_models_visible_above_the_composer() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.config.models = (1..=5)
        .map(|number| rustcode::controller::ModelProfile {
            name: format!("model-{number}"),
            url: format!("http://localhost/{number}"),
            model: format!("model-{number}"),
            context_window: None,
            engine: Some("Local".to_owned()),
            api_key: None,
            env_key: None,
            tool_protocol: None,
            enable_thinking: None,
            reasoning_effort: None,
            max_tokens: None,
            supports_vision: None,
            ..Default::default()
        })
        .collect();
    state.show_model_picker = true;

    let mut terminal = Terminal::new(TestBackend::new(100, 12)).unwrap();
    terminal
        .draw(|frame| {
            render(frame, &mut state);
        })
        .unwrap();

    let rendered: String = terminal
        .backend()
        .buffer()
        .content
        .iter()
        .map(|cell| cell.symbol())
        .collect();
    let visible_models = (1..=5)
        .filter(|number| rendered.contains(&format!("model-{number}")))
        .count();

    assert!(
        visible_models >= 3,
        "the inline picker must show several choices, got {visible_models}: {rendered:?}"
    );
}

#[test]
fn filtered_model_picker_highlights_the_selected_visible_profile() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.config.models = (1..=3)
        .map(|number| rustcode::controller::ModelProfile {
            name: format!("profile-{number}"),
            url: format!("https://api.example.test/{number}"),
            model: format!("deepseek-coder-{number}"),
            ..Default::default()
        })
        .collect();
    state.show_model_picker = true;
    state.model_picker_search = "deepseek".to_owned();
    state.model_picker_index = 2;

    let rendered = render_state_to_text(&mut state, 100, 24);
    assert!(
        rendered.contains("› profile-3"),
        "the third filtered row should carry the selection marker: {rendered:?}"
    );
}

#[test]
fn command_picker_keeps_multiple_commands_visible_above_the_composer() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.show_command_picker = true;

    let mut terminal = Terminal::new(TestBackend::new(100, 12)).unwrap();
    terminal
        .draw(|frame| {
            render(frame, &mut state);
        })
        .unwrap();

    let rendered: String = terminal
        .backend()
        .buffer()
        .content
        .iter()
        .map(|cell| cell.symbol())
        .collect();
    let visible_commands = ["New thread", "Fork thread", "Archive thread"]
        .iter()
        .filter(|command| rendered.contains(**command))
        .count();

    assert_eq!(
        visible_commands, 3,
        "the inline picker must show its first three commands: {rendered:?}"
    );
}

#[test]
fn inline_command_suggestions_render_above_the_composer() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.input_buffer = "/".to_owned();
    state.cursor_position = 1;
    state.active_suggestion_index = Some(0);

    let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
    terminal
        .draw(|frame| {
            render(frame, &mut state);
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    let row_text = |row: u16| {
        (0..100)
            .map(|column| buffer[(column, row)].symbol())
            .collect::<String>()
    };
    let composer_row = (0..20)
        .rev()
        .find(|row| row_text(*row).contains("› /"))
        .expect("composer input row should be visible");
    let popup_row = (0..20)
        .find(|row| row_text(*row).contains("/cancel"))
        .expect("inline command popup should be visible");

    assert!(
        popup_row < composer_row,
        "popup should be above the composer: composer={composer_row}, popup={popup_row}"
    );
    let hint_row = (0..20)
        .find(|row| row_text(*row).contains("navigate"))
        .expect("completion navigation hint should be visible under the composer");
    assert!(
        hint_row > composer_row,
        "the hint belongs under the composer: composer={composer_row}, hint={hint_row}"
    );
    assert!(
        row_text(hint_row).contains("enter select"),
        "the hint should name the keys that select a command: {:?}",
        row_text(hint_row)
    );
}

#[test]
fn command_popup_keeps_composer_on_the_same_bottom_row() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.input_buffer = "/".to_owned();
    state.cursor_position = 1;
    state.active_suggestion_index = Some(0);
    let with_popup = render_state_to_text(&mut state, 80, 24);
    state.input_buffer = "draft".to_owned();
    state.cursor_position = 5;
    state.active_suggestion_index = None;
    let without_popup = render_state_to_text(&mut state, 80, 24);
    let input_row = |rendered: &str, needle: &str| {
        rendered
            .lines()
            .enumerate()
            .filter(|(_, line)| line.contains(needle))
            .map(|(index, _)| index)
            .last()
            .expect("composer row")
    };
    assert_eq!(
        input_row(&with_popup, "› /"),
        input_row(&without_popup, "› draft")
    );
}

#[test]
fn busy_command_surfaces_stay_above_input_without_an_activity_row() {
    let _theme_guard = lock_theme_test();
    for (width, height) in [(80, 24), (60, 18), (100, 30)] {
        for panel in [false, true] {
            let mut state = RenderState::new();
            state.status = AppStatus::Streaming;
            state.running_tools = vec!["run_command".to_owned()];
            state
                .history
                .push(ChatMessage::new("assistant", "latest transcript"));
            if panel {
                state.show_status_modal = true;
            } else {
                state.input_buffer = "/verbosity".to_owned();
                state.cursor_position = state.input_buffer.len();
                state.active_suggestion_index = Some(0);
            }
            let rendered = render_state_to_text(&mut state, width, height);
            let row = |text: &str| {
                rendered
                    .lines()
                    .position(|line| line.contains(text))
                    .unwrap_or_else(|| panic!("missing {text:?}: {rendered}"))
            };
            let surface = if panel {
                "Thread status"
            } else {
                "Show or set verbosity"
            };
            if panel {
                // A panel without typed input leaves the composer row blank.
                assert!(rendered.contains(surface), "{rendered}");
                assert!(!rendered.contains("Ask RustCode"), "{rendered}");
                continue;
            }
            let composer = rendered
                .lines()
                .enumerate()
                .filter(|(_, line)| line.contains("› /verbosity"))
                .map(|(row, _)| row)
                .last()
                .unwrap();
            assert!(
                row(surface) < composer,
                "surface must remain above composer: {rendered}"
            );
            if !panel {
                assert!(composer < row("context left"), "{rendered}");
            }
        }
    }
}

#[test]
fn context_and_settings_panels_survive_controller_tool_events_and_completion() {
    use rustcode::controller::{AgentUiEvent, SettingsPicker, ToolResult, ToolResultMetadata};
    let _theme_guard = lock_theme_test();
    for settings in [false, true] {
        let mut state = RenderState::new();
        state.status = AppStatus::Streaming;
        state.show_context_modal = !settings;
        state.settings_picker = settings.then_some(SettingsPicker::Verbosity);
        state.modal_picker_index = 1;
        let mut transcript = TranscriptState::default();
        for event in [
            AgentUiEvent::TextDelta {
                text: "Streaming thought".to_owned(),
            },
            AgentUiEvent::ToolStarted {
                name: "get_time".to_owned(),
                id: "panel-call".to_owned(),
                detail: None,
                summary: None,
            },
            AgentUiEvent::ToolFinished {
                id: "panel-call".to_owned(),
                result: ToolResult {
                    tool_name: "get_time".to_owned(),
                    content: "12:30".to_owned(),
                    diff: None,
                    file_preview: None,
                    metadata: ToolResultMetadata {
                        success: true,
                        ..Default::default()
                    },
                },
            },
            AgentUiEvent::TurnFinished {
                content: "Done".to_owned(),
                completed: true,
                timing: None,
            },
        ] {
            transcript.apply_agent_event(&event);
            match event {
                AgentUiEvent::ToolStarted { name, .. } => state.running_tools.push(name),
                AgentUiEvent::ToolFinished { .. } => {
                    state.running_tools.clear();
                }
                AgentUiEvent::TurnFinished { .. } => state.status = AppStatus::Idle,
                _ => {}
            }
            for (width, height) in [(80, 24), (60, 18)] {
                let rendered = render_state_to_text_with_transcript(
                    &mut state,
                    &mut transcript,
                    width,
                    height,
                );
                assert!(
                    rendered.contains(if settings {
                        "Output verbosity"
                    } else {
                        "context usage"
                    }),
                    "panel vanished: {rendered}"
                );
                assert_eq!(state.modal_picker_index, 1);
            }
        }
        state.show_context_modal = false;
        state.settings_picker = None;
        let rendered = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
        assert!(!rendered.contains(if settings {
            "Output verbosity"
        } else {
            "context usage"
        }));
    }
}

#[test]
fn remote_panel_uses_the_full_viewport_and_restores_the_composer_on_close() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.input_buffer = "saved draft".into();
    state.command_panel = Some(rustcode::controller::CommandPanel {
        title: "Remote",
        content: (0..60)
            .map(|row| format!("Remote row {row:02}  content"))
            .collect::<Vec<_>>()
            .join("\n"),
    });
    let mut transcript = TranscriptState::default();
    for height in [24, 48] {
        let rendered =
            render_state_to_text_with_transcript(&mut state, &mut transcript, 80, height);
        assert_eq!(
            rendered.lines().nth(1).unwrap().trim(),
            "Remote",
            "{rendered}"
        );
        assert!(
            rendered.contains(&format!("Remote row {:02}", height - 6)),
            "{rendered}"
        );
        assert_eq!(
            transcript.panel_selection_area.unwrap(),
            ratatui::layout::Rect::new(2, 3, 76, height - 5)
        );
        assert!(transcript.tasks_chip.is_none());
        assert!(!rendered.contains("saved draft"));
    }
    state.modal_scroll_row = 12;
    let scrolled = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    assert!(
        scrolled.contains("Remote row 12") && !scrolled.contains("Remote row 00"),
        "{scrolled}"
    );

    state.command_panel = None;
    state.modal_scroll_row = 0;
    let closed = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    assert!(closed.contains("saved draft"), "{closed}");
    assert!(transcript.panel_selection_area.is_none());
    assert_eq!(state.input_buffer, "saved draft");
}

#[test]
fn command_panel_overscroll_keeps_short_content_visible_after_resize() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.command_panel = Some(rustcode::controller::CommandPanel {
        title: "Help",
        content: "Last visible row".into(),
    });
    state.modal_scroll_row = u16::MAX;
    let mut transcript = TranscriptState::default();
    for (width, height) in [(40, 12), (80, 24)] {
        let rendered =
            render_state_to_text_with_transcript(&mut state, &mut transcript, width, height);
        assert!(rendered.contains("Last visible row"), "{rendered}");
    }
}

#[test]
fn command_panel_overscroll_retains_the_last_wrapped_row() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.command_panel = Some(rustcode::controller::CommandPanel {
        title: "Help",
        content: format!(
            "{}\n\nTHE LAST ROW",
            "Long wrapped paragraph with several words. ".repeat(100)
        ),
    });
    state.modal_scroll_row = u16::MAX;
    let mut transcript = TranscriptState::default();
    for (width, height) in [(40, 12), (80, 24)] {
        let rendered =
            render_state_to_text_with_transcript(&mut state, &mut transcript, width, height);
        assert!(rendered.contains("THE LAST ROW"), "{rendered}");
        assert!(transcript.panel_max_scroll_row > 0);
    }
}

#[test]
fn command_panel_limit_tracks_wrapping_empty_content_and_viewport_resize() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.command_panel = Some(rustcode::controller::CommandPanel {
        title: "Remote",
        content: (0..60)
            .map(|row| format!("Row {row:02}  content\n"))
            .collect(),
    });
    let mut transcript = TranscriptState::default();
    render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    let small_limit = transcript.panel_max_scroll_row;
    assert!(small_limit > 0);
    render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 48);
    assert_eq!(small_limit - transcript.panel_max_scroll_row, 24);

    state.command_panel.as_mut().unwrap().content = "Word wrapped content. ".repeat(100);
    render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 24);
    let wide_limit = transcript.panel_max_scroll_row;
    render_state_to_text_with_transcript(&mut state, &mut transcript, 40, 24);
    assert!(transcript.panel_max_scroll_row > wide_limit);

    for content in ["", "Short content"] {
        state.command_panel.as_mut().unwrap().content = content.into();
        render_state_to_text_with_transcript(&mut state, &mut transcript, 40, 24);
        assert_eq!(transcript.panel_max_scroll_row, 0);
    }
    state.command_panel.as_mut().unwrap().content = "Word wrapped content. ".repeat(100);
    for (width, height) in [(4, 24), (40, 4)] {
        render_state_to_text_with_transcript(&mut state, &mut transcript, width, height);
        assert_eq!(transcript.panel_max_scroll_row, 0, "zero-size panel body");
    }
    state.command_panel = None;
    render_state_to_text_with_transcript(&mut state, &mut transcript, 40, 24);
    assert_eq!(transcript.panel_max_scroll_row, 0);
}

#[test]
fn command_output_panel_scrolls_wrapped_content_on_short_terminals() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.command_panel = Some(rustcode::controller::CommandPanel {
        title: "Help",
        content: (0..40).map(|row| format!("Unique help row {row:02} with a long description that wraps past the terminal edge")).collect::<Vec<_>>().join("\n\n"),
    });
    for (width, height) in [(40, 12), (80, 24)] {
        state.modal_scroll_row = 0;
        let start = render_state_to_text(&mut state, width, height);
        assert!(start.contains("Unique help row 00"));
        state.modal_scroll_row = 12;
        let scrolled = render_state_to_text(&mut state, width, height);
        assert!(scrolled.contains("Help"));
        assert!(!scrolled.contains("Unique help row 00"));
        assert!(scrolled.contains("Unique help row"));
        assert!(state.history.is_empty());
    }
}

#[test]
fn status_screen_uses_the_viewport_above_the_composer() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.show_status_modal = true;
    state.active_session_id = "status-test".to_owned();
    let rendered = render_state_to_text(&mut state, 80, 24);
    assert!(rendered.contains("Thread status"));
    assert!(rendered.contains("status-test"));
    // A read-only panel takes no typed input, so the composer row is blank.
    assert!(!rendered.contains("Ask RustCode to do anything"));
    assert!(
        rendered
            .lines()
            .next()
            .is_some_and(|line| line.trim().is_empty())
    );
}

#[test]
fn pickers_type_their_search_into_the_composer_and_other_panels_blank_it() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.input_buffer = "half-written draft".to_owned();
    state.show_command_picker = true;
    let empty = render_state_to_text(&mut state, 80, 24);
    assert!(empty.contains("› Type to filter"), "{empty}");
    assert!(!empty.contains("half-written draft"), "{empty}");

    state.command_picker_search = "usa".to_owned();
    let searching = render_state_to_text(&mut state, 80, 24);
    assert!(searching.contains("› usa"), "{searching}");
    assert!(!searching.contains("Type to filter"), "{searching}");
    assert!(!searching.contains("Commands · usa"), "{searching}");

    state.show_command_picker = false;
    state.show_model_picker = true;
    state.model_picker_search = "luna".to_owned();
    let models = render_state_to_text(&mut state, 80, 24);
    assert!(models.contains("› luna"), "{models}");

    state.show_model_picker = false;
    state.show_session_modal = true;
    let read_only = render_state_to_text(&mut state, 80, 24);
    assert!(read_only.contains("Thread"), "{read_only}");
    assert!(!read_only.contains('›'), "{read_only}");
    assert!(!read_only.contains("half-written draft"), "{read_only}");

    // Closing the panel hands the composer back with the draft intact.
    state.show_session_modal = false;
    let closed = render_state_to_text(&mut state, 80, 24);
    assert!(closed.contains("› half-written draft"), "{closed}");
}

#[test]
fn usage_panel_draws_a_bar_per_reported_subscription_window() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.show_stats_modal = true;
    let without = render_state_to_text(&mut state, 100, 40);
    assert!(!without.contains("% used"), "{without}");

    state.provider_rate_limits = Some(rustcode::controller::ProviderRateLimits {
        primary: Some(rustcode::controller::RateLimitWindow {
            used_percent: 9.0,
            window_minutes: Some(300),
            resets_at: None,
        }),
        secondary: Some(rustcode::controller::RateLimitWindow {
            used_percent: 33.0,
            window_minutes: Some(7 * 24 * 60),
            resets_at: Some(chrono::Utc::now().timestamp() + 3 * 24 * 60 * 60),
        }),
    });
    let usage = render_state_to_text(&mut state, 100, 40);
    let row = |text: &str| {
        usage
            .lines()
            .position(|line| line.contains(text))
            .unwrap_or_else(|| panic!("missing {text:?}: {usage}"))
    };
    assert_eq!(row("9% used"), row("Current thread (5h)") + 1, "{usage}");
    assert_eq!(row("Reset time not reported"), row("9% used") + 1);
    assert_eq!(row("33% used"), row("Current week (all models)") + 1);
    let reset = usage.lines().nth(row("33% used") + 1).expect("reset row");
    assert!(
        reset.contains("Resets ") && reset.contains(" at "),
        "{reset}"
    );
    // The taller panel still has room for the local totals under the bars.
    assert!(row("Thread turn") > row("33% used"), "{usage}");
    assert!(
        usage.contains("Local token totals are not provider billing totals."),
        "{usage}"
    );
    assert!(!usage.contains("chatgpt.com/settings/usage"), "{usage}");
}

#[test]
fn status_and_usage_show_bound_provider_identity_and_usage_guidance() {
    let _theme_guard = lock_theme_test();
    let account_id = "render-test-account-1687";
    let profile = rustcode::controller::ModelProfile {
        name: "chatgpt-render-test".into(),
        model: "gpt-test-model".into(),
        url: "https://api.openai.com/v1/responses".into(),
        engine: Some("openai".into()),
        api_protocol: Some(rustcode::controller::ApiProtocol::Responses),
        credential: Some(rustcode::controller::CredentialRef {
            provider: "openai".into(),
            account: account_id.into(),
            method: rustcode::controller::AuthMethod::ChatGpt,
        }),
        ..Default::default()
    };
    let mut state = RenderState::new();
    state.config.models.push(profile);
    state.config.default.set_big("chatgpt-render-test".into());
    state.model_name = "gpt-test-model".into();
    state.current_turn_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 20,
        completion_tokens: 8,
        total_tokens: 28,
        ..Default::default()
    });
    state.current_turn_token_usage_is_estimated = true;
    state.show_status_modal = true;
    let status = render_state_to_text(&mut state, 100, 30);
    assert!(status.contains("Thread status"), "{status:?}");
    assert!(status.contains("ChatGPT"), "{status:?}");
    assert!(status.contains(account_id), "{status:?}");
    assert!(status.contains("Method:"), "{status:?}");
    assert!(status.contains("State:"), "{status:?}");
    assert!(status.contains("gpt-test-model"), "{status:?}");

    state.show_status_modal = false;
    state.show_stats_modal = true;
    let usage = render_state_to_text(&mut state, 100, 30);
    assert!(usage.contains("Token usage"), "{usage:?}");
    assert!(usage.contains("chatgpt.com/settings/usage"), "{usage:?}");
    assert!(
        usage.contains("Local token totals are not provider billing totals."),
        "{usage:?}"
    );
    assert!(usage.contains(account_id), "{usage:?}");
    assert!(
        usage.contains("20 prompt + 8 completion = 28 tokens (estimated)"),
        "{usage:?}"
    );
}

#[test]
fn slash_command_modal_leaves_the_transcript_visible_above_it() {
    let _theme_guard = lock_theme_test();
    let row_of = |rendered: &str, needle: &str| {
        rendered
            .lines()
            .position(|line| line.contains(needle))
            .unwrap_or_else(|| panic!("missing {needle:?} in {rendered:?}"))
    };

    let cases: [(fn(&mut RenderState), &str); 5] = [
        (
            |state: &mut RenderState| state.show_status_modal = true,
            "Thread status",
        ),
        (
            |state: &mut RenderState| state.show_model_picker = true,
            "Select model",
        ),
        (
            |state: &mut RenderState| state.show_context_modal = true,
            "context usage",
        ),
        (
            |state: &mut RenderState| state.show_stats_modal = true,
            "Token usage",
        ),
        (
            |state: &mut RenderState| state.show_session_modal = true,
            "Thread",
        ),
    ];

    for (open_modal, modal_title) in cases {
        let mut state = RenderState::new();
        state
            .history
            .push(ChatMessage::new("system", "transcript stays above"));
        open_modal(&mut state);
        let rendered = render_state_to_text(&mut state, 80, 24);
        assert!(
            row_of(&rendered, "transcript stays above") < row_of(&rendered, modal_title),
            "modal covers the transcript: {rendered:?}"
        );
    }
}

#[test]
fn stats_and_session_panels_render_their_details_without_touching_the_transcript() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.show_stats_modal = true;
    let rendered = render_state_to_text(&mut state, 80, 24);
    assert!(rendered.contains("Token usage"), "{rendered:?}");
    assert!(rendered.contains("no token data yet"), "{rendered:?}");
    assert!(rendered.contains("esc to close"), "{rendered:?}");

    let mut state = RenderState::new();
    state.show_session_modal = true;
    state.active_session_id = "session-test".to_owned();
    state
        .history
        .push(ChatMessage::new("user", "one user turn"));
    let rendered = render_state_to_text(&mut state, 80, 24);
    assert!(rendered.contains("session-test"), "{rendered:?}");
    assert!(rendered.contains("1 user"), "{rendered:?}");
    assert_eq!(
        rendered.matches("one user turn").count(),
        1,
        "the panel summarises the turn instead of repeating it: {rendered:?}"
    );
}

#[test]
fn footer_stats_and_session_show_the_context_budget_and_session_total() {
    let _theme_guard = lock_theme_test();
    let usage =
        |prompt: u32, completion: u32, cached: Option<u32>| rustcode::controller::TokenUsage {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: prompt + completion,
            cached_tokens: cached,
            ..Default::default()
        };
    let mut state = RenderState::new();
    // Keep footer width independent of the checkout path and task branch.
    state.cwd_and_branch = "/repo:main".to_owned();
    state.active_context_window = 200_000;
    state.history.push(ChatMessage::new("user", "question"));
    let mut first = ChatMessage::new("assistant", "first");
    first.token_usage = Some(usage(10_000, 200, Some(4_000)));
    state.history.push(first);
    let mut second = ChatMessage::new("assistant", "second");
    second.token_usage = Some(usage(12_000, 345, None));
    state.history.push(second);
    state.current_token_usage = Some(usage(12_000, 345, None));

    let footer_of = |rendered: &str| {
        rendered
            .lines()
            .find(|line| line.contains("context left"))
            .unwrap_or_else(|| panic!("no footer: {rendered}"))
            .to_owned()
    };
    let rendered = render_state_to_text(&mut state, 100, 24);
    let footer = footer_of(&rendered);
    assert!(
        footer.ends_with("12k/200k · 94% context left  "),
        "{footer:?}"
    );

    // Before the provider reports a prompt count the figure is an estimate.
    state.current_token_usage = None;
    let rendered = render_state_to_text(&mut state, 100, 24);
    let footer = footer_of(&rendered);
    assert!(
        footer.contains("~") && footer.contains("/200k · "),
        "{footer:?}"
    );
    state.current_token_usage = Some(usage(12_000, 345, None));

    // A narrow row keeps the percentage and drops the absolute budget first.
    let rendered = render_state_to_text(&mut state, 34, 24);
    let footer = footer_of(&rendered);
    assert!(!footer.contains("/200k"), "{footer:?}");

    state.show_stats_modal = true;
    let stats = render_state_to_text(&mut state, 100, 40);
    let total = stats
        .lines()
        .find(|line| line.contains("Thread total"))
        .unwrap_or_else(|| panic!("no session total: {stats}"));
    assert!(
        total.contains("22,000 prompt + 545 completion = 22,545 tokens · 4,000 cached"),
        "{total:?}"
    );
    assert!(!total.contains("estimated"), "{total:?}");

    // The request still running is counted on top and labelled.
    state.token_usage_in_flight = true;
    state.current_turn_token_usage_is_estimated = true;
    state.current_round_token_usage = Some(usage(13_000, 55, None));
    let stats = render_state_to_text(&mut state, 100, 40);
    assert!(
        stats.contains("35,000 prompt + 600 completion = 35,600 tokens · 4,000 cached (estimated)"),
        "{stats}"
    );
    state.token_usage_in_flight = false;
    state.current_round_token_usage = None;

    state.show_stats_modal = false;
    state.show_session_modal = true;
    let session = render_state_to_text(&mut state, 100, 24);
    assert!(
        session.contains("12,000 of 200,000 tokens · 94% left (provider-counted)"),
        "{session}"
    );
    assert!(
        session.contains("22,000 prompt + 545 completion = 22,545 tokens · 4,000 cached"),
        "{session}"
    );
}

#[test]
fn session_panel_text_can_be_selected_and_copied_without_panel_padding() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
    use ratatui::{backend::TestBackend, style::Modifier};

    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.show_session_modal = true;
    state.active_session_id = "session-test".to_owned();
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();

    let area = transcript
        .panel_selection_area
        .expect("session panel exposes its body to selection");
    let buffer = terminal.backend().buffer();
    let (column, row) = (area.y..area.bottom())
        .find_map(|row| {
            let line = (area.x..area.right())
                .map(|column| buffer[(column, row)].symbol())
                .collect::<String>();
            line.find("session-test")
                .map(|offset| (area.x + offset as u16, row))
        })
        .expect("the selected body contains the session id");
    let end_column = column + "session-test".len() as u16 - 1;
    transcript.panel_selection.mouse(MouseEvent {
        kind: MouseEventKind::Down(MouseButton::Left),
        column,
        row,
        modifiers: KeyModifiers::NONE,
    });
    transcript.panel_selection.mouse(MouseEvent {
        kind: MouseEventKind::Drag(MouseButton::Left),
        column: end_column,
        row,
        modifiers: KeyModifiers::NONE,
    });
    transcript.panel_selection.mouse(MouseEvent {
        kind: MouseEventKind::Up(MouseButton::Left),
        column: end_column,
        row,
        modifiers: KeyModifiers::NONE,
    });

    assert_eq!(
        transcript.panel_selection.selected_text().as_deref(),
        Some("session-test")
    );
    assert!(
        !transcript.selection.has_selection(),
        "panel selection must remain independent from transcript selection"
    );
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    assert!(
        terminal.backend().buffer()[(column, row)]
            .modifier
            .contains(Modifier::REVERSED),
        "the selected panel text is visibly highlighted"
    );
    // The usage panel is a different height from the session panel (the
    // status panel is not, now that /session lists its token budget).
    state.show_session_modal = false;
    state.show_stats_modal = true;
    let previous_area = area;
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    assert_ne!(
        transcript.panel_selection_area,
        Some(previous_area),
        "the taller usage panel should have its own selection surface"
    );
    assert!(
        !transcript.panel_selection.has_selection(),
        "a resized usage panel must not inherit the session panel range"
    );
    assert!(transcript.panel_selection.selected_text().is_none());

    state.show_stats_modal = false;
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    assert!(transcript.panel_selection_area.is_none());
    assert!(!transcript.panel_selection.has_selection());
}

#[test]
fn info_command_panel_text_can_be_selected_and_copied() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
    use ratatui::backend::TestBackend;
    use unicode_width::UnicodeWidthStr;

    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.command_panel = Some(rustcode::controller::CommandPanel {
        title: "About RustCode",
        content: "Session: session-test\nModel: café 🙂\nTurn: inactive\nQueue: 0".into(),
    });
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();

    let area = transcript
        .panel_selection_area
        .expect("generic info panel exposes its body to selection");
    let buffer = terminal.backend().buffer();
    let (column, row) = (area.y..area.bottom())
        .find_map(|row| {
            let line = (area.x..area.right())
                .map(|column| buffer[(column, row)].symbol())
                .collect::<String>();
            line.find("café 🙂")
                .map(|offset| (area.x + offset as u16, row))
        })
        .expect("the info body contains accented and wide text");
    let selected = "café 🙂";
    let end_column = column + selected.width() as u16 - 1;
    for (kind, column) in [
        (MouseEventKind::Down(MouseButton::Left), column),
        (MouseEventKind::Drag(MouseButton::Left), end_column),
        (MouseEventKind::Up(MouseButton::Left), end_column),
    ] {
        transcript.panel_selection.mouse(MouseEvent {
            kind,
            column,
            row,
            modifiers: KeyModifiers::NONE,
        });
    }
    assert_eq!(
        transcript.panel_selection.selected_text().as_deref(),
        Some(selected)
    );
}

#[test]
fn inline_command_selection_is_distinct_from_typed_input() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::{backend::TestBackend, style::Modifier};

    for input in ["/mo", "/model"] {
        let mut state = RenderState::new();
        state.input_buffer = input.to_owned();
        state.cursor_position = input.len();
        state.active_suggestion_index = Some(0);
        state.history.push(rustcode::controller::ChatMessage::new(
            "user",
            "existing conversation",
        ));

        let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
        terminal
            .draw(|frame| {
                render(frame, &mut state);
            })
            .unwrap();
        let buffer = terminal.backend().buffer();
        let row_text = |row: u16| {
            (0..100)
                .map(|column| buffer[(column, row)].symbol())
                .collect::<String>()
        };

        let input_row = (0..20)
            .rev()
            .find(|row| row_text(*row).contains(input))
            .expect("composer input row should be visible");
        // Rows are read cell by cell, so convert the byte offset to a column:
        // the frame's `│` and the `›` prompt are wider in bytes than in cells.
        let row = row_text(input_row);
        let input_column = row[..row.find(input).expect("typed command should be visible")]
            .chars()
            .count() as u16;
        assert_eq!(
            buffer[(input_column, input_row)].fg,
            COLOR_TEXT(),
            "typed slash command should use the default text color"
        );
        assert!(
            !buffer[(input_column, input_row)]
                .modifier
                .contains(Modifier::BOLD),
            "typed slash command should use normal weight"
        );

        let filtered_cmds = rustcode::controller::filtered_commands(input);
        let snapshot = render_snapshot(&state);
        let mut popup_terminal = Terminal::new(TestBackend::new(100, 2)).unwrap();
        popup_terminal
            .draw(|frame| {
                crate::ui::modals::render_popup_menu(
                    frame,
                    &snapshot,
                    &filtered_cmds,
                    ratatui::layout::Rect::new(0, 0, 100, 2),
                );
            })
            .unwrap();
        let selected_cell = &popup_terminal.backend().buffer()[(2, 0)];
        assert_eq!(selected_cell.fg, ratatui::style::Color::Black);
        assert_eq!(selected_cell.bg, COLOR_PRIMARY());
        assert!(selected_cell.modifier.contains(Modifier::BOLD));
        assert_eq!(popup_terminal.backend().buffer()[(0, 0)].symbol(), "›");
    }
}

#[test]
fn inline_command_recommendations_style_unselected_rows_as_default_text() {
    let _theme_guard = lock_theme_test();

    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::{backend::TestBackend, style::Modifier};

    let mut state = RenderState::new();
    state.input_buffer = "/".to_owned();
    state.cursor_position = 1;
    state.active_suggestion_index = Some(1);

    let filtered_cmds = rustcode::controller::filtered_commands(&state.input_buffer);
    let snapshot = render_snapshot(&state);
    let mut terminal = Terminal::new(TestBackend::new(100, 2)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::modals::render_popup_menu(
                frame,
                &snapshot,
                &filtered_cmds,
                ratatui::layout::Rect::new(0, 0, 100, 2),
            );
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    let unselected_cell = &buffer[(2, 0)];
    assert_eq!(unselected_cell.fg, COLOR_TEXT());
    assert_eq!(
        unselected_cell.bg,
        COLOR_PANEL(),
        "unselected rows should sit on the panel background, not the transcript"
    );
    assert!(!unselected_cell.modifier.contains(Modifier::BOLD));
    assert_eq!(
        unselected_cell.symbol(),
        filtered_cmds[0].name[0..1].to_owned()
    );
}

#[test]
fn inline_command_popup_marks_selection_and_clips_descriptions_to_width() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::{backend::TestBackend, layout::Rect};

    let mut state = RenderState::new();
    state.input_buffer = "/".to_owned();
    state.active_suggestion_index = Some(0);
    let commands = rustcode::controller::filtered_commands("/");
    let snapshot = render_snapshot(&state);
    let mut terminal = Terminal::new(TestBackend::new(32, 1)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::modals::render_popup_menu(
                frame,
                &snapshot,
                &commands,
                Rect::new(0, 0, 32, 1),
            );
        })
        .unwrap();

    let row = (0..32)
        .map(|column| terminal.backend().buffer()[(column, 0)].symbol())
        .collect::<String>();
    assert!(row.starts_with("› /cancel"), "rendered: {row:?}");
    assert!(
        row.contains('…'),
        "long descriptions should be clipped: {row:?}"
    );
}

/// The popup finds a command the user mistyped and marks the characters that
/// matched, so a fuzzy hit is not a mystery (#1588).
#[test]
fn inline_command_popup_matches_fuzzily_and_marks_the_match() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::{backend::TestBackend, layout::Rect};

    // A transposed command name: neither an exact nor a prefix match, so it
    // matched nothing before.
    let mut state = RenderState::new();
    state.input_buffer = "/modle".to_owned();
    state.cursor_position = state.input_buffer.len();
    state.active_suggestion_index = Some(0);
    let commands = rustcode::controller::filtered_commands(&state.input_buffer);
    assert_eq!(
        commands.first().map(|command| command.name),
        Some("/model"),
        "the typo must still find the command"
    );
    let snapshot = render_snapshot(&state);
    let mut terminal = Terminal::new(TestBackend::new(60, 2)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::modals::render_popup_menu(
                frame,
                &snapshot,
                &commands,
                Rect::new(0, 0, 60, 2),
            );
        })
        .unwrap();

    let row = (0..60)
        .map(|column| terminal.backend().buffer()[(column, 0)].symbol())
        .collect::<String>();
    assert!(row.contains("/model"), "rendered: {row:?}");

    // A longer prefix keeps several rows, so the unselected ones carry the
    // match marking.
    let mut state = RenderState::new();
    state.input_buffer = "/mo".to_owned();
    state.cursor_position = state.input_buffer.len();
    state.active_suggestion_index = Some(0);
    let commands = rustcode::controller::filtered_commands(&state.input_buffer);
    let snapshot = render_snapshot(&state);
    let mut terminal = Terminal::new(TestBackend::new(60, 3)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::modals::render_popup_menu(
                frame,
                &snapshot,
                &commands,
                Rect::new(0, 0, 60, 3),
            );
        })
        .unwrap();
    let buffer = terminal.backend().buffer();
    let mut marked = String::new();
    for row in 0..3 {
        if buffer[(0, row)].symbol() == "›" {
            continue;
        }
        marked.extend(
            (0..60)
                .filter(|column| buffer[(*column, row)].fg == COLOR_PRIMARY())
                .map(|column| buffer[(column, row)].symbol().to_owned()),
        );
    }
    assert!(
        marked.contains("mo"),
        "the matched characters must be marked on unselected rows: {marked:?}"
    );
}

#[test]
fn status_panels_render_minimal_inline() {
    use crate::ui::render_status_panel;

    let mut lines = Vec::new();
    render_status_panel("Session status: 5 messages", 80, false, &mut lines);

    assert_eq!(
        lines.len(),
        5,
        "boxed info status panel includes top/bottom borders & padding"
    );
    assert!(lines[0].spans[0].content.contains(">_ RustCode"));
    assert!(
        lines[2].spans[1]
            .content
            .contains("Session status: 5 messages")
    );

    let mut notice_lines = Vec::new();
    render_status_panel(
        "Notice: background task finished",
        80,
        false,
        &mut notice_lines,
    );

    assert_eq!(notice_lines.len(), 1, "ordinary notice panel skips header");
    // The wrapper emits one span per word, so the indent is read off the row.
    assert!(
        notice_lines[0]
            .to_string()
            .starts_with("  Notice: background task finished")
    );

    let mut loop_recovery_lines = Vec::new();
    render_status_panel(
        "[Evidence-based recovery: signal=no_new_information streak=4 action=view_file]. Use a different, evidence-producing next step; do not repeat the same unchanged read, no-result search, no-op edit, or failed command.\nThe previous tool action repeated without making progress. Tools remain enabled for one recovery attempt.",
        80,
        false,
        &mut loop_recovery_lines,
    );
    assert_eq!(loop_recovery_lines.len(), 1);
    assert_eq!(loop_recovery_lines[0].spans[0].content, "! ");
    assert_eq!(
        loop_recovery_lines[0].spans[1].content,
        "Repetitive tool actions detected — nudging agent to make progress"
    );

    let mut loop_abort_lines = Vec::new();
    render_status_panel(
        "[Evidence-based recovery: signal=no_new_information streak=6 action=view_file]. Use a different, evidence-producing next step.\nCRITICAL — you are stuck in a loop. Tools are now DISABLED for this turn. Do NOT emit any tool calls.",
        80,
        false,
        &mut loop_abort_lines,
    );
    assert_eq!(loop_abort_lines.len(), 1);
    assert_eq!(loop_abort_lines[0].spans[0].content, "! ");
    assert_eq!(
        loop_abort_lines[0].spans[1].content,
        "Repetitive tool loop detected — stopping tools and requesting final response"
    );

    let mut stream_recovery_lines = Vec::new();
    render_status_panel(
        "[Recoverable provider interruption: the response stream failed after a partial textual tool call. The partial response was saved, but no tool call from it was executed.]",
        80,
        false,
        &mut stream_recovery_lines,
    );
    assert_eq!(stream_recovery_lines.len(), 1);
    assert_eq!(stream_recovery_lines[0].spans[0].content, "! ");
    assert_eq!(
        stream_recovery_lines[0].spans[1].content,
        "Provider stream interrupted — output saved safely; no tool was replayed (send `continue` or use --resume)"
    );

    let mut yolo_enabled_lines = Vec::new();
    render_status_panel("YOLO mode enabled", 80, false, &mut yolo_enabled_lines);
    assert_eq!(yolo_enabled_lines.len(), 2);
    assert_eq!(
        yolo_enabled_lines[1].spans[1].content,
        " YOLO mode enabled "
    );

    let mut yolo_disabled_lines = Vec::new();
    render_status_panel("YOLO mode disabled", 80, false, &mut yolo_disabled_lines);
    assert_eq!(yolo_disabled_lines.len(), 2);
    assert_eq!(
        yolo_disabled_lines[1].spans[1].content,
        " YOLO mode disabled "
    );

    let mut cancelled_lines = Vec::new();
    render_status_panel(
        "[harness: turn stopped — cancelled]",
        80,
        false,
        &mut cancelled_lines,
    );
    assert_eq!(cancelled_lines.len(), 2);
    let cancelled = cancelled_lines[1].to_string();
    assert!(cancelled.starts_with("─ User Stopped ─"));
    assert!(!cancelled.contains('✕'));
}

#[test]
fn status_panel_help_box_lines_have_uniform_width() {
    use crate::ui::render_status_panel;

    let help_text = rustcode::controller::build_help_text();
    let mut lines = Vec::new();
    let total_width = 100u16;
    render_status_panel(&help_text, total_width, false, &mut lines);

    assert!(lines.len() > 10, "help text should render a full card");

    let expected_box_width = lines[0].width();
    for (i, line) in lines.iter().enumerate() {
        assert_eq!(
            line.width(),
            expected_box_width,
            "line {i} ({:?}) must match box width {expected_box_width}",
            line.spans
                .iter()
                .map(|s| s.content.as_ref())
                .collect::<String>()
        );
    }
}

#[test]
fn command_panels_use_dynamic_titles_width_and_usage_section_spacing() {
    use crate::ui::render_status_panel;

    let mut usage_lines = Vec::new();
    render_status_panel(
        "Session usage:\nMessages: 2 user · 1 assistant · 0 tool calls\n  no token data yet - send a message first\n\nMonthly usage statistics:\n  2026-09: 1,024 prompt + 512 completion = 1,536 tokens (2 calls)",
        100,
        false,
        &mut usage_lines,
    );

    assert!(usage_lines[0].to_string().contains(">_ RustCode · Usage"));
    assert!(
        usage_lines[0].width() < 100,
        "a short command result should not stretch to the terminal edge: {usage_lines:?}"
    );
    let monthly_index = usage_lines
        .iter()
        .position(|line| line.to_string().contains("Monthly usage statistics"))
        .expect("monthly usage heading");
    assert!(monthly_index > 0);
    assert!(
        usage_lines[monthly_index - 1]
            .to_string()
            .trim_matches(['│', ' '])
            .is_empty(),
        "usage sections should have a visible blank row: {usage_lines:?}"
    );

    let mut info_lines = Vec::new();
    render_status_panel(
        "RustCode Info\nA short description",
        100,
        false,
        &mut info_lines,
    );
    assert!(info_lines[0].to_string().contains(">_ RustCode · Info"));
    assert!(
        info_lines
            .iter()
            .all(|line| !line.to_string().contains("RustCode Info")),
        "the panel title should replace the duplicated heading: {info_lines:?}"
    );
}

#[test]
fn session_command_uses_the_bordered_status_panel() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "system",
        "Session ID: session-123\nActive model: deepseek-v4.1-flash",
    ));
    let rendered = crate::ui::render_committed_history_block(&state, 0, 80)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(rendered[0].contains(">_ RustCode · Thread"));
    assert!(rendered.iter().any(|line| line.contains("session-123")));
}

#[test]
fn question_replaces_composer_with_borderless_bottom_pane() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "assistant",
        "The previous answer stays visible.",
    ));
    state.status = AppStatus::AwaitingQuestion;
    state.pending_question = Some(rustcode::controller::PendingQuestion::new(
        "Choose an option.".to_owned(),
        vec!["Option 1".to_owned(), "Option 2".to_owned()],
        false,
    ));
    let mut terminal = Terminal::new(TestBackend::new(80, 18)).unwrap();
    terminal
        .draw(|frame| {
            render(frame, &mut state);
        })
        .unwrap();
    let rendered = terminal
        .backend()
        .buffer()
        .content
        .iter()
        .map(|cell| cell.symbol())
        .collect::<String>();

    assert!(rendered.contains("Question"));
    assert!(rendered.contains("The previous answer stays visible."));
    assert!(
        !rendered.contains("unanswered"),
        "single questions show no chain chrome"
    );
    assert!(rendered.contains("› 1. Option 1"));
    assert!(rendered.contains("enter to submit answer"));
    assert!(!rendered.contains("Ask RustCode to do anything"));
    let rows = terminal
        .backend()
        .buffer()
        .content
        .chunks(80)
        .map(|cells| cells.iter().map(|cell| cell.symbol()).collect::<String>())
        .collect::<Vec<_>>();
    let question_row = rows
        .iter()
        .position(|row| row.contains("Question"))
        .expect("question panel row");
    assert!(
        rows[question_row..]
            .iter()
            .all(|row| !row.contains('╭') && !row.contains('╰')),
        "the question panel should stay borderless while the welcome panel remains in chat"
    );
}

#[test]
fn opening_question_keeps_transcript_rows_in_place_above_the_panel() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    for index in 0..12 {
        state.history.push(ChatMessage::new(
            "user",
            format!("conversation message {index}"),
        ));
    }
    let mut terminal = Terminal::new(TestBackend::new(60, 20)).unwrap();
    let mut transcript = TranscriptState::default();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let before_cells = terminal.backend().buffer().content.clone();
    let before = (0..20)
        .map(|row| {
            (0..60)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();

    state.status = AppStatus::AwaitingQuestion;
    state.pending_question = Some(rustcode::controller::PendingQuestion::new(
        "Choose an option.".to_owned(),
        vec!["Option 1".to_owned(), "Option 2".to_owned()],
        false,
    ));
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let after = (0..20)
        .map(|row| {
            (0..60)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();
    assert_eq!(
        &after[..6],
        &before[..6],
        "question should overlay the existing chat"
    );
    assert!(after.iter().any(|row| row.contains("Choose an option.")));

    state.status = AppStatus::Idle;
    state.pending_question = None;
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let restored = (0..20)
        .map(|row| {
            (0..60)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();
    assert_eq!(restored, before, "closing the question restores the chat");
    assert_eq!(terminal.backend().buffer().content, before_cells);
}

#[test]
fn slash_popup_is_flush_with_composer_when_tools_are_expanded() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("tool", "get_time: detail"));
    state.expanded_thoughts.insert(0);
    state.input_buffer = "/verbosity".to_owned();
    state.cursor_position = state.input_buffer.len();
    state.active_suggestion_index = Some(0);
    let rendered = render_state_to_text(&mut state, 80, 24);
    let rows = rendered.lines().collect::<Vec<_>>();
    assert!(!rendered.contains("expanded ·"), "{rendered}");
    let input = rows
        .iter()
        .rposition(|line| line.contains("› /verbosity"))
        .unwrap();
    let popup = rows
        .iter()
        .position(|line| line.contains("/verbosity"))
        .unwrap();
    assert_eq!(
        input - popup,
        2,
        "only composer top padding belongs between picker and input: {rendered}"
    );
}

// Panels declare nothing for the pointer: targets are read from the painted
// frame. This holds a real picker to that contract, so a picker that changes
// its marker or its hint fails here instead of silently losing its clicks.
#[test]
fn the_model_picker_frame_offers_its_rows_and_its_esc_hint_to_the_pointer() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    let mut second = state.config.models[0].clone();
    second.name = "second/model".into();
    let mut third = second.clone();
    third.name = "third/model".into();
    state.config.models.push(second);
    state.config.models.push(third);
    state.show_model_picker = true;

    let (width, height) = (100u16, 30u16);
    let mut transcript = TranscriptState::default();
    let mut terminal = crate::inline_terminal::InlineTerminal::new(
        ratatui::backend::TestBackend::new(width, height),
    )
    .unwrap();
    terminal
        .draw(|frame| {
            let snapshot = render_snapshot(&state);
            let _ = render_with_transcript_snapshot(frame, &snapshot, &mut transcript);
        })
        .unwrap();

    let mut targets = Vec::new();
    for y in 0..height {
        for x in 0..width {
            if let Some(target) = transcript.panel_target_at(x, y)
                && !targets.contains(&target)
            {
                targets.push(target);
            }
        }
    }
    assert!(
        targets.contains(&crate::ui::PanelTarget::Escape),
        "{targets:?}"
    );
    assert!(
        targets.contains(&crate::ui::PanelTarget::ListRow(1))
            && targets.contains(&crate::ui::PanelTarget::ListRow(2)),
        "{targets:?}"
    );
}

#[test]
fn visualization_headers_and_tree_nodes_are_click_targets_that_redraw() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;
    use rustcode::controller::ChatMessage;

    let table = r#"{"version":1,"type":"table","title":"Slow tests","columns":["Test","ms"],"rows":[["alpha",5],["beta",900],["gamma",40]]}"#;
    let tree = r#"{"version":1,"type":"tree","title":"ui","nodes":[{"label":"ui/","children":[{"label":"markdown.rs"},{"label":"modals/","children":[{"label":"theme.rs"}]}]}]}"#;
    let content = format!(
        "Timings:\n\n```rustcode-viz\n{table}\n```\n\nLayout:\n\n```rustcode-viz\n{tree}\n```"
    );
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "show me"));
    state
        .history
        .push(ChatMessage::new("assistant", content.clone()));
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 30)).unwrap();
    let mut draw = |transcript: &mut TranscriptState| {
        terminal
            .draw(|frame| {
                render_with_transcript(frame, &state, transcript);
            })
            .unwrap();
        let buffer = terminal.backend().buffer().clone();
        (0..30)
            .map(|row| {
                (0..80)
                    .map(|column| buffer[(column, row)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
    };
    let row_of = |rows: &[String], needle: &str| {
        rows.iter()
            .position(|row| row.contains(needle))
            .unwrap_or_else(|| panic!("{needle:?} is not painted: {rows:#?}")) as u16
    };
    let column_of = |rows: &[String], row: u16, needle: &str| {
        let text = &rows[usize::from(row)];
        let byte = text.find(needle).unwrap();
        UnicodeWidthStr::width(&text[..byte]) as u16
    };

    let rows = draw(&mut transcript);
    let header = row_of(&rows, "Test");
    let ms = column_of(&rows, header, "ms");
    let target = transcript.viz_target_at(ms, header).expect("header target");
    assert_eq!(target.message, 1);
    assert_eq!(target.ordinal, 0);
    assert_eq!(
        target.action,
        visualization::VizAction::Sort {
            column: 1,
            descending: false
        }
    );
    // Body rows and prose are not targets.
    assert_eq!(transcript.viz_target_at(ms, row_of(&rows, "alpha")), None);
    assert_eq!(transcript.viz_target_at(4, row_of(&rows, "Timings:")), None);

    // Sorting ascending puts the numbers in numeric order and marks the
    // header.
    let snapshot = render_snapshot(&state);
    transcript.apply_viz_target(&snapshot, target);
    let rows = draw(&mut transcript);
    assert!(rows[usize::from(row_of(&rows, "Test"))].contains("ms ▲"));
    let (alpha, gamma, beta) = (
        row_of(&rows, "alpha"),
        row_of(&rows, "gamma"),
        row_of(&rows, "beta"),
    );
    assert!(alpha < gamma && gamma < beta, "{rows:#?}");

    // Clicking the sorted header again flips it.
    let header = row_of(&rows, "Test");
    let target = transcript
        .viz_target_at(column_of(&rows, header, "ms"), header)
        .unwrap();
    assert_eq!(
        target.action,
        visualization::VizAction::Sort {
            column: 1,
            descending: true
        }
    );
    transcript.apply_viz_target(&snapshot, target);
    let rows = draw(&mut transcript);
    assert!(rows[usize::from(row_of(&rows, "Test"))].contains("ms ▼"));
    assert!(row_of(&rows, "beta") < row_of(&rows, "alpha"));

    // A tree node with children folds, and its subtree is counted.
    let modals = row_of(&rows, "▾ modals/");
    let target = transcript
        .viz_target_at(column_of(&rows, modals, "modals/"), modals)
        .expect("tree node target");
    assert_eq!(target.ordinal, 1);
    assert_eq!(
        transcript.viz_target_at(4, row_of(&rows, "markdown.rs")),
        None,
        "leaves are not targets"
    );
    transcript.apply_viz_target(&snapshot, target);
    let rows = draw(&mut transcript);
    assert!(
        rows[usize::from(row_of(&rows, "▸ modals/"))].contains("1 hidden"),
        "{rows:#?}"
    );
    assert!(!rows.iter().any(|row| row.contains("theme.rs")));
    // The table keeps its own state.
    assert!(rows.iter().any(|row| row.contains("ms ▼")));

    // Opening it again restores the subtree; the canonical text never
    // changed.
    let modals = row_of(&rows, "▸ modals/");
    let target = transcript
        .viz_target_at(column_of(&rows, modals, "modals/"), modals)
        .unwrap();
    transcript.apply_viz_target(&snapshot, target);
    let rows = draw(&mut transcript);
    assert!(rows.iter().any(|row| row.contains("theme.rs")));
    assert_eq!(state.history.get(1).unwrap().content, content);
}

#[test]
fn scroll_speed_picker_shows_the_value_bar_and_keys() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.settings_picker = Some(rustcode::controller::SettingsPicker::ScrollSpeed);
    state.modal_picker_index = 3;
    state.config.scroll_lines = Some(3);
    let text = render_state_to_text(&mut state, 100, 30);
    assert!(text.contains("Scroll speed"), "{text}");
    assert!(text.contains("‹ 3 lines per wheel tick ›"), "{text}");
    assert!(text.contains("(active)"), "{text}");
    assert!(text.contains("■■■·"), "{text}");
    assert!(text.contains("adjust ←/→"), "{text}");
}
