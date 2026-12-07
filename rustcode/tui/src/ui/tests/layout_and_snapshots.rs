use super::*;
use crate::ui::render_snapshot::set_current_response;

fn render_snapshot_to_text(state: &RenderState, width: u16, height: u16) -> String {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    struct CellAppearance {
        foreground: ratatui::style::Color,
        background: ratatui::style::Color,
        modifiers: ratatui::style::Modifier,
    }

    impl From<&ratatui::buffer::Cell> for CellAppearance {
        fn from(cell: &ratatui::buffer::Cell) -> Self {
            Self {
                foreground: cell.fg,
                background: cell.bg,
                modifiers: cell.modifier,
            }
        }
    }

    let snapshot = render_snapshot(&state);
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            let _ = render_with_transcript_snapshot(frame, &snapshot, &mut transcript);
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    let mut appearances = Vec::new();
    let mut symbol_rows = Vec::with_capacity(height as usize);
    let mut appearance_rows = Vec::with_capacity(height as usize);

    for row in 0..height {
        let mut symbols = String::new();
        let mut row_appearances = Vec::with_capacity(width as usize);

        for column in 0..width {
            let cell = &buffer[(column, row)];
            symbols.push_str(cell.symbol());

            let appearance = CellAppearance::from(cell);
            let appearance_id = appearances
                .iter()
                .position(|existing| *existing == appearance)
                .unwrap_or_else(|| {
                    appearances.push(appearance);
                    appearances.len() - 1
                });
            row_appearances.push(format!("{appearance_id:02}"));
        }

        symbol_rows.push(symbols);
        appearance_rows.push(row_appearances.join(" "));
    }

    let appearance_palette = appearances
        .iter()
        .enumerate()
        .map(|(id, appearance)| {
            format!(
                "{id:02}: fg={:?}, bg={:?}, modifiers={:?}",
                appearance.foreground, appearance.background, appearance.modifiers
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    format!(
        "{}\n\ncell appearances:\n{}\n\nappearance palette:\n{}",
        symbol_rows.join("\n"),
        appearance_rows.join("\n"),
        appearance_palette
    )
}

#[test]
fn render_snapshot_preserves_existing_ui_output() {
    let _theme_guard = lock_theme_test();
    let mut states = Vec::new();

    states.push(RenderState::new());

    let mut streaming = RenderState::new();
    streaming.history.push(ChatMessage::new("user", "hello"));
    streaming.status = AppStatus::Streaming;
    set_current_response(&mut streaming, "streamed output");
    states.push(streaming);

    let mut approval = RenderState::new();
    approval.status = AppStatus::AwaitingToolConfirmation;
    approval.pending_tool_confirmation = Some(vec![rustcode::controller::ToolConfirmation {
        request_id: None,
        tool_name: "run_command".to_owned(),
        path: "cargo test".to_owned(),
        content_preview: String::new(),
        content_bytes: 0,
        rememberable_prefix: Some("cargo test".to_owned()),
        forbidden_prefix: None,
    }]);
    states.push(approval);

    let mut question = RenderState::new();
    question.status = AppStatus::AwaitingQuestion;
    question.pending_question = Some(rustcode::controller::PendingQuestion::new(
        "Proceed?".to_owned(),
        vec!["Yes".to_owned(), "No".to_owned()],
        false,
    ));
    states.push(question);

    let mut picker = RenderState::new();
    picker.show_model_picker = true;
    states.push(picker);

    let mut selected_subagent = RenderState::new();
    let child = rustcode::controller::SubAgentView {
        id: 7,
        name: "reviewer".to_owned(),
        task: "review the patch".to_owned(),
        history: std::sync::Arc::new(vec![ChatMessage::new("assistant", "subagent response")]),
        status: rustcode::controller::SubAgentStatus::Running,
        active_turn: true,
        parent_id: Some(3),
        model: None,
        elapsed_ms: 0,
    };
    selected_subagent.subagents.push(child.clone());
    selected_subagent.selected_subagent = Some(child);
    selected_subagent.selected_subagent_id = Some(7);
    states.push(selected_subagent);

    states[0].active_session_id = "session-test-123".to_owned();

    for state in &mut states {
        state.config = rustcode::controller::AppConfig::default();
        state.model_name = "gemini-3.6-flash".to_owned();
        state.api_base_url = "http://localhost:3000/v1/chat/completions".to_owned();
        state.cwd_and_branch = "/repo:main".to_owned();
    }
    theme::set_active_theme("default");

    let appearance_oracle = render_snapshot_to_text(&states[0], 1, 1);
    assert!(
        appearance_oracle.contains("fg=")
            && appearance_oracle.contains("bg=")
            && appearance_oracle.contains("modifiers="),
        "render oracle must include complete cell appearance"
    );

    // These fixtures are the independent rendering oracle: changing the
    // snapshot renderer changes a terminal cell and fails this test.
    fn expand_golden_fixture(fixture: &str) -> String {
        let version = env!("CARGO_PKG_VERSION");
        fixture
            .trim_end()
            .replace('␠', " ")
            .lines()
            .map(|line| {
                let Some(version_start) = line.find("v0.00.0") else {
                    return line.to_owned();
                };
                let version_end = version_start + "v0.00.0".len();
                let suffix = &line[version_end..];
                let Some(border_start) = suffix.rfind('╮') else {
                    return line.to_owned();
                };

                let fill_count = suffix[..border_start]
                    .chars()
                    .filter(|&character| character == '─')
                    .count();
                let version_delta = version.len() as isize - "0.00.0".len() as isize;
                let adjusted_fill = (fill_count as isize - version_delta).max(0) as usize;
                let trailing = &suffix[border_start + '╮'.len_utf8()..];

                format!(
                    "{}v{} {}╮{}",
                    &line[..version_start],
                    version,
                    "─".repeat(adjusted_fill),
                    trailing
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    let golden_outputs = [
        expand_golden_fixture(include_str!("../fixtures/render_snapshot_0.txt")),
        expand_golden_fixture(include_str!("../fixtures/render_snapshot_1.txt")),
        expand_golden_fixture(include_str!("../fixtures/render_snapshot_2.txt")),
        expand_golden_fixture(include_str!("../fixtures/render_snapshot_3.txt")),
        expand_golden_fixture(include_str!("../fixtures/render_snapshot_4.txt")),
        expand_golden_fixture(include_str!("../fixtures/render_snapshot_5.txt")),
    ];

    for (index, state) in states.into_iter().enumerate() {
        let actual = render_snapshot_to_text(&state, 60, 16);
        assert_eq!(
            actual, golden_outputs[index],
            "render case {index} diverged"
        );
    }
}

#[test]
fn acceptance_empty_session_has_welcome_and_composer() {
    let mut state = RenderState::new();
    let rendered = render_state_to_text(&mut state, 100, 28);

    assert!(
        rendered.contains(">_ RustCode") && rendered.contains("model:"),
        "rendered: {rendered:?}"
    );
    assert!(
        rendered.contains("Ask RustCode to do anything"),
        "rendered: {rendered:?}"
    );
}

#[test]
fn acceptance_streaming_session_has_working_surface_and_live_text() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "hello"));
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "streamed output");

    let rendered = render_state_to_text(&mut state, 100, 20);

    assert!(!rendered.contains("Working"), "rendered: {rendered:?}");
    assert!(
        rendered.contains("streamed output"),
        "rendered: {rendered:?}"
    );
}

#[test]
fn acceptance_tool_confirmation_replaces_composer_with_actions() {
    use rustcode::controller::ToolConfirmation;

    let mut state = RenderState::new();
    state.status = AppStatus::AwaitingToolConfirmation;
    state.pending_tool_confirmation = Some(vec![ToolConfirmation {
        request_id: None,
        tool_name: "run_command".to_owned(),
        path: "cargo test".to_owned(),
        content_preview: String::new(),
        content_bytes: 0,
        rememberable_prefix: Some("cargo test".to_owned()),
        forbidden_prefix: None,
    }]);

    let rendered = render_state_to_text(&mut state, 100, 14);

    assert!(
        rendered.contains("Would you like to run the following command?"),
        "rendered: {rendered:?}"
    );
    assert!(rendered.contains("$ cargo test"), "rendered: {rendered:?}");
    assert!(
        rendered.contains("Press enter to confirm"),
        "rendered: {rendered:?}"
    );
}

#[test]
fn acceptance_narrow_terminal_keeps_the_composer_visible() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "hello"));
    let rendered = render_state_to_text(&mut state, 48, 8);

    assert!(rendered.contains("Ask RustCode"), "rendered: {rendered:?}");
}

#[test]
fn desired_height_keeps_the_composer_at_the_terminal_bottom() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "hello"));
    let mut transcript = TranscriptState::default();

    assert_eq!(
        crate::ui::desired_height(&state, &mut transcript, 100, 40),
        40
    );
}

#[test]
fn short_live_reply_follows_the_welcome_cell() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "short reply");
    let rendered = render_state_to_text(&mut state, 80, 24);
    let lines = rendered.lines().collect::<Vec<_>>();
    let reply_row = lines
        .iter()
        .position(|line| line.contains("short reply"))
        .unwrap();
    let composer_row = lines
        .iter()
        .position(|line| line.contains("Ask RustCode to do anything"))
        .unwrap();
    let welcome_bottom = lines
        .iter()
        .position(|line| line.contains('╰'))
        .expect("welcome cell bottom border");
    assert!(reply_row > welcome_bottom, "rendered: {rendered:?}");
    assert!(composer_row > 18, "rendered: {rendered:?}");
}

#[test]
fn streaming_reply_keeps_earlier_lines_visible_in_the_full_viewport() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "First answer line\nSecond answer line");

    let rendered = render_state_to_text(&mut state, 80, 24);
    assert!(
        rendered.contains("First answer line"),
        "rendered: {rendered:?}"
    );
    assert!(
        rendered.contains("Second answer line"),
        "rendered: {rendered:?}"
    );
}

#[test]
fn static_slash_output_stays_visible_after_a_picker_closes() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("system", "RustCode build information"));
    state.show_model_picker = true;
    let picker = render_state_to_text(&mut state, 80, 24);
    assert!(picker.contains("Select model"));
    state.show_model_picker = false;
    let chat = render_state_to_text(&mut state, 80, 24);
    assert!(
        chat.contains("RustCode build information"),
        "rendered: {chat:?}"
    );
}

#[test]
fn transient_notice_appears_below_input_without_entering_chat_history() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.transient_notice = Some("YOLO mode enabled".to_owned());
    let rendered = render_state_to_text(&mut state, 80, 24);
    assert!(rendered.contains("YOLO mode enabled"));
    assert!(state.history.is_empty());
}

#[test]
fn desired_height_grows_with_streaming_text_and_clamps_to_terminal() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "hello"));
    state.status = AppStatus::Streaming;
    set_current_response(
        &mut state,
        (0..50)
            .map(|line| format!("streamed line {line}"))
            .collect::<Vec<_>>()
            .join("\n"),
    );
    let mut transcript = TranscriptState::default();

    let height = crate::ui::desired_height(&state, &mut transcript, 40, 18);
    assert!(height > 6);
    assert_eq!(height, 18);
}

#[test]
fn welcome_banner_renders_without_a_conversation() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    let mut terminal = Terminal::new(TestBackend::new(100, 28)).unwrap();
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

    assert!(
        rendered.contains("model:")
            && rendered.contains("effort:")
            && rendered.contains("context:")
            && rendered.contains("OS sandbox:")
            && rendered.contains("directory:"),
        "the empty chat must display its welcome banner: {rendered:?}"
    );
    assert!(
        rendered.contains(">_ RustCode"),
        "the welcome banner header must include '>_ RustCode': {rendered:?}"
    );
    assert!(
        rendered.contains("thread:") && rendered.contains(&state.active_session_id),
        "the welcome banner must include the active session ID: {rendered:?}"
    );
    assert!(
        rendered.contains("branch:")
            && rendered.contains("/model")
            && rendered.contains("/effort")
            && rendered.contains("/context")
            && rendered.contains("help:")
            && rendered.contains("/help"),
        "the welcome banner must include branch and help rows: {rendered:?}"
    );
}

/// The effective mode must be readable from the banner and the status line
/// without opening anything, otherwise the unrestricted mode exists but cannot
/// be noticed (#1540).
#[test]
fn welcome_banner_names_the_effective_sandbox_mode() {
    for (mode, expected) in [
        (
            rustcode::controller::SandboxMode::WorkspaceWrite,
            "workspace/session writes; no network",
        ),
        (
            rustcode::controller::SandboxMode::Trusted,
            "trusted process permissions; no OS sandbox",
        ),
    ] {
        let mut state = RenderState::new();
        state.config.sandbox_mode = mode;

        let rendered = crate::ui::build_claude_startup_banner(&state, 100, 28)
            .iter()
            .map(|line| line.to_string())
            .collect::<Vec<_>>()
            .join("\n");

        assert!(
            rendered.contains("OS sandbox:"),
            "the banner must always show the mode: {rendered:?}"
        );
        assert!(
            rendered.contains(expected),
            "{mode} must render as {expected:?}: {rendered:?}"
        );
    }
}

#[test]
fn welcome_banner_shows_yolo_effective_permissions_instead_of_saved_restrictions() {
    let mut state = RenderState::new();
    state.config.sandbox_mode = rustcode::controller::SandboxMode::ReadOnly;
    state.auto_confirm = true;
    let rendered = crate::ui::build_claude_startup_banner(&state, 100, 28)
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        rendered.contains("trusted process permissions; no OS sandbox"),
        "{rendered}"
    );
    assert!(
        !rendered.contains("read-only host; no network"),
        "{rendered}"
    );
}

#[test]
fn welcome_banner_shows_active_model_effort_and_context_window() {
    let mut state = RenderState::new();
    state.api_base_url = "http://localhost/test".to_string();
    state.model_name = "test-model".to_string();
    // The engine resolves the active profile and window from `config.models`
    // into the view (`controller::render_state`); seed both here.
    state.config.models = vec![rustcode::controller::ModelProfile {
        name: "test-profile".to_string(),
        url: state.api_base_url.clone(),
        model: state.model_name.clone(),
        context_window: Some(128_000),
        reasoning_effort: Some("high".to_string()),
        ..Default::default()
    }];
    state.active_model_profile = Some(state.config.models[0].clone());
    state.active_context_window = 128_000;

    let lines = crate::ui::build_claude_startup_banner(&state, 100, 28);
    let rendered = lines
        .iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>()
        .join("\n");

    // The banner labels the effort as the pickers do: `High`, not the raw
    // `high` wire value (#2414).
    assert!(
        rendered.contains("effort:      High"),
        "rendered: {rendered:?}"
    );
    assert!(
        rendered.contains("context:     128k tokens"),
        "rendered: {rendered:?}"
    );
    assert!(rendered.contains("/context to change"));
}

#[test]
fn welcome_banner_pads_above_session_and_groups_session_with_model() {
    let state = RenderState::new();
    let lines = crate::ui::build_claude_startup_banner(&state, 100, 28);
    let rendered: Vec<String> = lines.iter().map(|line| line.to_string()).collect();
    let session = rendered
        .iter()
        .position(|line| line.contains("thread:"))
        .expect("banner has a session row");
    let model = rendered
        .iter()
        .position(|line| line.contains("model:"))
        .expect("banner has a model row");
    // Blank padding between the top border and session.
    assert!(
        session >= 2 && rendered[session - 1].trim_matches(['│', ' ']).is_empty(),
        "expected blank padding above session: {rendered:?}"
    );
    // No gap between session and model.
    assert_eq!(
        model,
        session + 1,
        "session and model must be adjacent: {rendered:?}"
    );
}

#[test]
fn welcome_banner_has_no_wordmark_and_no_gap_in_its_place() {
    // #1772: the block-letter wordmark only repeated the titled border and
    // pushed the useful rows down. Its rows and its separator are both gone.
    let state = RenderState::new();
    let rendered = crate::ui::build_claude_startup_banner(&state, 100, 28)
        .into_iter()
        .map(|line| line.to_string())
        .collect::<Vec<_>>();
    assert!(
        !rendered.iter().any(|line| line.contains(['█', '▀', '▄'])),
        "{rendered:?}"
    );
    assert!(rendered[0].contains(">_ RustCode v"), "{rendered:?}");
    assert!(
        rendered[1].trim_matches(['│', ' ']).is_empty(),
        "one blank row pads the top: {rendered:?}"
    );
    assert!(rendered[2].contains("thread:"), "{rendered:?}");
}

#[test]
fn welcome_banner_places_hints_beside_values_and_help_on_its_own_row() {
    let state = RenderState::new();
    let lines = crate::ui::build_claude_startup_banner(&state, 100, 28);
    let rendered: Vec<String> = lines.iter().map(|line| line.to_string()).collect();
    for (value, command) in [
        ("model:", "/model to change"),
        ("effort:", "/effort to change"),
        ("context:", "/context to change"),
    ] {
        let row = rendered
            .iter()
            .find(|line| line.contains(value))
            .expect("banner value row");
        assert!(row.contains(command), "{command} missing: {rendered:?}");
    }
    let help_row = rendered
        .iter()
        .find(|line| line.contains("help:"))
        .expect("banner help row");
    assert!(help_row.contains("run this command to get help: /help"));

    let hint_positions = ["/model", "/effort", "/context"]
        .into_iter()
        .map(|command| {
            rendered
                .iter()
                .find_map(|line| line.find(command))
                .unwrap_or_else(|| panic!("{command} missing: {rendered:?}"))
        })
        .collect::<Vec<_>>();
    assert!(
        hint_positions
            .iter()
            .all(|position| *position == hint_positions[0]),
        "slash-command hints must share a second column: {rendered:?}"
    );

    let session_row = rendered
        .iter()
        .find(|line| line.contains("thread:"))
        .expect("banner session row");
    assert_eq!(
        session_row.chars().position(|character| character == 't'),
        Some(5),
        "welcome content should have comfortable left padding: {rendered:?}"
    );
}

#[test]
fn welcome_banner_includes_padding_below() {
    let state = RenderState::new();
    let lines = crate::ui::render_live_tail(&state, 100, 28);
    assert!(!lines.is_empty());
    // The last line should be empty padding below the banner box
    let last = &lines[lines.len() - 1];
    assert!(
        last.spans.is_empty() || last.spans.iter().all(|s| s.content.trim().is_empty()),
        "welcome banner must end with a blank padding line"
    );
}

#[test]
fn welcome_banner_includes_padding_before_bottom_border() {
    let state = RenderState::new();
    let lines = crate::ui::render_live_tail(&state, 100, 28);
    let bottom_border = lines
        .iter()
        .position(|line| line.to_string().contains('╰'))
        .expect("welcome banner must include a bottom border");
    assert!(bottom_border > 0);
    assert!(
        lines[bottom_border - 1]
            .to_string()
            .trim_matches('│')
            .trim()
            .is_empty(),
        "welcome banner must have a blank line before its bottom border"
    );
}

#[test]
fn welcome_banner_adapts_to_small_viewports_without_truncating_box() {
    let state = RenderState::new();
    // Test with small height = 6
    let lines = crate::ui::render_live_tail(&state, 100, 6);
    let text = lines
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect::<String>();

    assert!(text.contains("model:"));
    assert!(
        text.contains("╰"),
        "banner must end cleanly with a bottom border"
    );
}

#[test]
fn welcome_banner_stays_inside_narrow_terminal_width() {
    let state = RenderState::new();
    for width in [8, 16, 32] {
        let lines = crate::ui::build_claude_startup_banner(&state, width, 28);

        assert!(!lines.is_empty());
        assert!(
            lines.iter().all(|line| line.width() <= width),
            "welcome banner must not overflow a narrow terminal: {lines:?}"
        );
    }
}

#[test]
fn welcome_banner_omits_hints_that_do_not_fit() {
    let state = RenderState::new();
    let lines = crate::ui::build_claude_startup_banner(&state, 32, 28);
    let rendered: Vec<String> = lines.iter().map(|line| line.to_string()).collect();

    assert!(lines.iter().all(|line| line.width() <= 32));
    assert!(rendered.iter().all(|line| !line.contains("to change")));
    let help_row = rendered
        .iter()
        .find(|line| line.contains("help:"))
        .expect("narrow banner keeps a help row");
    assert!(help_row.contains("/help"));
}

#[test]
fn first_message_keeps_the_welcome_cell_in_the_transcript() {
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "hello from the first turn"));

    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    let mut transcript = TranscriptState::default();
    let lines =
        crate::ui::render_visible_conversation_with_transcript(&snapshot, 100, 28, &mut transcript);
    assert!(
        lines
            .iter()
            .any(|line| line.to_string().contains("directory:")),
        "the welcome banner should remain above the first message"
    );
    assert!(
        lines
            .iter()
            .any(|line| line.to_string().contains("hello from the first turn"))
    );

    assert_eq!(
        crate::ui::desired_height(&state, &mut transcript, 100, 40),
        40
    );
}

#[test]
fn welcome_cell_remains_reachable_after_many_messages() {
    let mut state = RenderState::new();
    for index in 0..40 {
        state
            .history
            .push(ChatMessage::new("user", format!("message {index}")));
    }
    let snapshot = crate::ui::render_snapshot::render_snapshot(&state);
    let mut transcript = TranscriptState::default();
    transcript.scroll_up(10_000);
    let lines =
        crate::ui::render_visible_conversation_with_transcript(&snapshot, 80, 20, &mut transcript);
    assert!(
        lines
            .iter()
            .any(|line| line.to_string().contains("directory:")),
        "scrolling to the top should reach the welcome cell"
    );
}

// Regression: a short transcript used to receive the entire remaining frame,
// pinning the input box to the bottom and leaving a large empty gap.
#[test]
fn conversation_area_height_fits_short_transcripts_and_caps_long_ones() {
    assert_eq!(conversation_area_height(8, 36), 8);
    assert_eq!(conversation_area_height(64, 36), 36);
    assert_eq!(conversation_area_height(0, 36), 0);
}

#[test]
fn model_picker_open_then_close_leaves_no_duplicate_composer_or_stale_rows() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "test prompt"));
    state.config.models = vec![
        rustcode::controller::ModelProfile {
            name: "model-a".to_string(),
            url: "http://localhost/a".to_string(),
            model: "model-a".to_string(),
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
        },
        rustcode::controller::ModelProfile {
            name: "model-b".to_string(),
            url: "http://localhost/b".to_string(),
            model: "model-b".to_string(),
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
        },
    ];

    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();

    // Step 1: Open /model picker
    state.show_model_picker = true;
    let h1 = desired_height(&state, &mut transcript, 80, 24);
    assert!(
        h1 >= 14,
        "modal open should request at least 14 rows, got {h1}"
    );
    terminal
        .draw_height(h1, |f| {
            render_with_transcript(f, &mut state, &mut transcript);
        })
        .unwrap();

    // Step 2: Select model and close picker
    state.show_model_picker = false;
    let h2 = desired_height(&state, &mut transcript, 80, 24);
    assert!(
        h2 == h1,
        "viewport should stay anchored on modal close, h1={h1}, h2={h2}"
    );
    terminal
        .draw_height(h2, |f| {
            render_with_transcript(f, &mut state, &mut transcript);
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    let rendered = (0..24)
        .map(|r| (0..80).map(|c| buffer[(c, r)].symbol()).collect::<String>())
        .collect::<Vec<_>>()
        .join("\n");

    let prompt_count = rendered
        .lines()
        .filter(|line| line.contains("Ask RustCode to do anything"))
        .count();
    assert_eq!(
        prompt_count, 1,
        "must have exactly 1 composer prompt, got {prompt_count}:\n{rendered}"
    );
    assert!(
        !rendered.contains("Select model"),
        "picker header must not remain after close"
    );
}

#[test]
fn viewport_expansion_followed_by_shrink_clears_stale_rows() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(60, 20)).unwrap();

    // Draw tall viewport with some state
    terminal
        .draw_height(16, |f| {
            render_with_transcript(f, &mut state, &mut transcript);
        })
        .unwrap();

    // Draw smaller viewport
    terminal
        .draw_height(6, |f| {
            render_with_transcript(f, &mut state, &mut transcript);
        })
        .unwrap();

    assert_eq!(terminal.area().height, 6);
    let buffer = terminal.backend().buffer();
    // Verify rows below the 6th row are empty
    for row in 6..20 {
        let line: String = (0..60).map(|col| buffer[(col, row)].symbol()).collect();
        assert!(
            line.trim().is_empty(),
            "row {row} below active viewport must be cleared, found: {line:?}"
        );
    }
}
