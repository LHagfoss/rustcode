use super::*;
use crate::ui::render_snapshot::set_current_response;

#[test]
fn working_indicator_lives_in_the_chat_not_below_the_composer() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    // Prior turns keep the welcome banner out of the projection, so the chat
    // has a genuinely spare trailing row for the indicator.
    state.history.push(ChatMessage::new("user", "hello"));
    state
        .history
        .push(ChatMessage::new("assistant", "earlier answer"));
    set_current_response(&mut state, "streamed output");
    let mut transcript = TranscriptState::default();
    let (rendered, input_area) =
        render_state_to_text_with_transcript_and_composer_area(&mut state, &mut transcript, 60, 30);
    let rows = rendered.lines().collect::<Vec<_>>();

    // No status row below the composer any more.
    let below_composer = input_area.bottom() as usize;
    assert!(
        !rows[below_composer]
            .chars()
            .any(|c| "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏".contains(c)),
        "spinner must not render below the composer: {rendered:?}"
    );
    assert_eq!(rendered.matches("Working").count(), 0);

    // The chat carries the running indicator instead.
    let chat_rows = &rows[..input_area.y as usize];
    assert!(
        chat_rows.iter().any(|row| row.contains(&state.model_name)),
        "the chat must carry the running indicator: {rendered:?}"
    );
}

#[test]
fn a_full_chat_keeps_the_running_indicator() {
    // Reserve activity rows even when streaming text fills the viewport.
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.history.push(ChatMessage::new("user", "hello"));
    set_current_response(
        &mut state,
        (1..=20)
            .map(|index| format!("response line {index}"))
            .collect::<Vec<_>>()
            .join("\n"),
    );
    let mut transcript = TranscriptState::default();
    let (rendered, input_area) =
        render_state_to_text_with_transcript_and_composer_area(&mut state, &mut transcript, 50, 12);
    let chat_rows = rendered
        .lines()
        .take(input_area.y as usize)
        .collect::<Vec<_>>();
    assert!(
        chat_rows.iter().any(|row| row.contains(&state.model_name)),
        "a full chat must keep its running indicator: {rendered:?}"
    );
}

#[test]
fn activity_status_labels_idle_and_working_states() {
    let state = RenderState::new();
    assert_eq!(activity_status_label(&render_snapshot(&state)), "Idle");

    let mut streaming_state = RenderState::new();
    streaming_state.status = AppStatus::Streaming;
    assert_eq!(
        activity_status_label(&render_snapshot(&streaming_state)),
        "Generating"
    );

    streaming_state.current_thought_started_at = Some(std::time::Instant::now());
    assert_eq!(
        activity_status_label(&render_snapshot(&streaming_state)),
        "Thinking"
    );
}

#[test]
fn status_row_names_the_state_of_the_turn_and_never_a_tool() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    assert_eq!(
        crate::ui::activity_status_label(&render_snapshot(&state)),
        "Generating"
    );

    // A call the model is still writing has not started.
    let mut call =
        rustcode::controller::LiveToolCall::new("local:1", None, "run_command", "Bash", "ls");
    call.execution_started = false;
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(call);
    assert_eq!(
        crate::ui::activity_status_label(&render_snapshot(&state)),
        "Generating"
    );

    std::sync::Arc::make_mut(&mut state.live_tool_calls)[0].execution_started = true;
    let snapshot = render_snapshot(&state);
    assert_eq!(crate::ui::activity_status_label(&snapshot), "Working");
    let row = crate::ui::composer_render::active_work_indicator(&snapshot, 80, None)
        .expect("a running turn has a status row")
        .to_string();
    assert!(!row.contains("Bash") && !row.contains("ls"), "{row}");
}

#[test]
fn action_required_status_wins_over_a_live_question_tool() {
    let mut state = RenderState::new();
    state.status = AppStatus::AwaitingQuestion;
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(
        rustcode::controller::LiveToolCall::new(
            "question",
            None,
            "ask_question",
            "AskQuestion",
            "continue?",
        ),
    );

    assert_eq!(
        crate::ui::activity_status_label(&render_snapshot(&state)),
        "Awaiting input"
    );
}

#[test]
fn live_tail_uses_formatted_working_status() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;

    let text = crate::ui::render_live_tail(&state, 80, 24)
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect::<String>();

    assert!(!text.contains("• Working"));
    assert!(!text.contains("esc interrupt"));
    assert!(!text.contains("Working..."));
}

#[test]
fn live_tail_shows_only_the_running_indicator_when_nothing_has_been_produced() {
    // A running turn with no text, no tools and no history must still show
    // that work is happening instead of an empty chat (#1626 feedback).
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;

    let mut transcript = TranscriptState::default();
    let mut terminal =
        crate::inline_terminal::InlineTerminal::new(ratatui::backend::TestBackend::new(80, 12))
            .unwrap();
    terminal
        .draw(|frame| {
            let snapshot = render_snapshot(&state);
            let _ = render_with_transcript_snapshot(frame, &snapshot, &mut transcript);
        })
        .unwrap();

    let rows = (0..12)
        .map(|y| {
            (0..80)
                .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();
    let indicator = rows
        .iter()
        .find(|row| row.contains(&state.model_name))
        .unwrap_or_else(|| panic!("a running turn must show its model: {rows:?}"));
    assert!(
        indicator.trim_start().starts_with('•'),
        "indicator must lead with the spinner: {indicator:?}"
    );
}

#[test]
fn visible_streaming_text_keeps_working_status_until_completion() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    set_current_response(
        &mut state,
        (1..=10)
            .map(|line| format!("streamed line {line}"))
            .collect::<Vec<_>>()
            .join("\n"),
    );

    let lines = crate::ui::render_live_tail(&state, 30, 24);
    let rendered = lines.iter().map(Line::to_string).collect::<Vec<_>>();
    let text = rendered.join(" ");

    assert!(
        text.contains("streamed line 1"),
        "streaming lines: {rendered:?}"
    );
    assert!(text.contains("line 10"), "streaming lines: {rendered:?}");
    assert!(rendered.len() > 5, "streaming lines: {rendered:?}");
    assert!(!rendered.iter().any(|line| line.contains("Working")));
    assert!(lines.last().is_some_and(|line| !line.spans.is_empty()));
}

#[test]
fn active_turn_uses_only_the_history_separator_above_working() {
    let mut state = RenderState::new();
    assert_eq!(
        crate::ui::live_surface_padding(&render_snapshot(&state)),
        (1, 1)
    );

    state.status = AppStatus::Streaming;
    assert_eq!(
        crate::ui::live_surface_padding(&render_snapshot(&state)),
        (0, 1)
    );
}

#[test]
fn activity_spacing_adds_gaps_only_when_active_and_tall_enough() {
    // Idle never gains a gap.
    assert_eq!(crate::ui::activity_spacing(false, 24, 10, 3), (0, 0));
    // Active with ample height gets one row above and below.
    assert_eq!(crate::ui::activity_spacing(true, 24, 10, 3), (1, 1));
    // Short terminals drop the optional gaps first.
    assert_eq!(crate::ui::activity_spacing(true, 10, 9, 3), (0, 0));
    assert_eq!(crate::ui::activity_spacing(true, 12, 10, 3), (0, 0));
}

#[test]
fn streaming_layout_keeps_composer_and_footer_visible_with_gaps() {
    let mut idle = RenderState::new();
    let idle_text = render_state_to_text(&mut idle, 80, 20);
    assert!(idle_text.contains("context left"));

    let mut streaming = RenderState::new();
    streaming.status = AppStatus::Streaming;
    let streaming_text = render_state_to_text(&mut streaming, 80, 20);
    assert!(!streaming_text.contains("Working · "));
    assert!(!streaming_text.contains("esc interrupt"));
    assert!(streaming_text.contains("context left"));

    // Constrained height must not clip composer/footer for spacing.
    let mut short = RenderState::new();
    short.status = AppStatus::Streaming;
    let short_text = render_state_to_text(&mut short, 80, 8);
    assert!(short_text.contains("context left"));
}

#[test]
fn running_turn_shows_a_plain_spinner_and_model_at_the_bottom_of_the_chat() {
    let _theme_guard = lock_theme_test();
    for status in [AppStatus::Streaming, AppStatus::Queued] {
        let mut state = RenderState::new();
        state.status = status.clone();
        state.config.reduced_motion = true;
        state.history.push(ChatMessage::new("user", "hello"));
        let snapshot = render_snapshot(&state);
        let model = snapshot.model_name().to_string();
        let mut transcript = TranscriptState::default();
        let mut terminal =
            crate::inline_terminal::InlineTerminal::new(ratatui::backend::TestBackend::new(80, 12))
                .unwrap();
        terminal
            .draw(|frame| {
                let snapshot = render_snapshot(&state);
                let _ = render_with_transcript_snapshot(frame, &snapshot, &mut transcript);
            })
            .unwrap();
        let rows = (0..12)
            .map(|y| {
                (0..80)
                    .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>();
        let indicator = rows
            .iter()
            .find(|row| row.contains(&model))
            .unwrap_or_else(|| panic!("{status:?} must show the model in the chat: {rows:?}"));
        assert!(
            indicator.trim_start().starts_with('•'),
            "{status:?} indicator must lead with the spinner: {indicator:?}"
        );
        if matches!(status, AppStatus::Queued) {
            // A turn waiting to start reads as working: it is in flight
            // like any other, and `Queued` is not a state worth a word.
            assert!(
                indicator.contains("Working") && !indicator.contains("Queued"),
                "{status:?} indicator must read as working: {indicator:?}"
            );
        } else {
            // Deliberately plain: no status words or elapsed clocks.
            for unwanted in ["Working", "Queued", "Waiting", "Tokens/s"] {
                assert!(
                    !indicator.contains(unwanted),
                    "{status:?} indicator leaked {unwanted}: {indicator:?}"
                );
            }
        }
    }
}

#[test]
fn the_running_indicator_is_pinned_above_the_composer() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    // One short message in a tall viewport: plenty of blank rows below it.
    state.history.push(ChatMessage::new("user", "hello"));
    let snapshot = render_snapshot(&state);
    let model = snapshot.model_name().to_string();

    let height = 24u16;
    let mut transcript = TranscriptState::default();
    let mut terminal =
        crate::inline_terminal::InlineTerminal::new(ratatui::backend::TestBackend::new(80, height))
            .unwrap();
    let mut input_area = ratatui::layout::Rect::default();
    terminal
        .draw(|frame| {
            let snapshot = render_snapshot(&state);
            input_area = render_with_transcript_snapshot(frame, &snapshot, &mut transcript).1;
        })
        .unwrap();

    let rows = (0..height)
        .map(|y| {
            (0..80)
                .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();

    let prompt = rows
        .iter()
        .position(|row| row.contains("hello"))
        .expect("the user message is on screen");
    // The indicator is the row that leads with the spinner and names the model.
    // The welcome panel and the composer footer also name the model, so anchor
    // on the glyph.
    let indicator = rows
        .iter()
        .position(|row| row.trim_start().starts_with('•') && row.contains(&model))
        .unwrap_or_else(|| panic!("the indicator must be on screen: {rows:?}"));

    // The chat has spare room under the prompt, and the indicator still sits
    // on the last chat row instead of following the transcript (#1849).
    assert!(
        indicator > prompt + 3,
        "the indicator must not follow the transcript: {rows:?}"
    );
    // Only the composer's own control row may sit between them.
    assert!(
        input_area.y as usize - indicator <= 2,
        "the indicator must sit directly above the composer: {rows:?}"
    );
}

#[test]
fn idle_chat_shows_no_running_indicator() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.config.reduced_motion = true;
    state.history.push(ChatMessage::new("user", "hello"));
    state
        .history
        .push(ChatMessage::new("assistant", "done already"));
    let snapshot = render_snapshot(&state);
    let model = snapshot.model_name().to_string();
    let mut transcript = TranscriptState::default();
    let mut terminal =
        crate::inline_terminal::InlineTerminal::new(ratatui::backend::TestBackend::new(80, 12))
            .unwrap();
    terminal
        .draw(|frame| {
            let snapshot = render_snapshot(&state);
            let _ = render_with_transcript_snapshot(frame, &snapshot, &mut transcript);
        })
        .unwrap();
    let chat_rows = (0..9)
        .map(|y| {
            (0..80)
                .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();
    assert!(
        !chat_rows.iter().any(|row| row.contains(&model)),
        "idle chat must not show a running indicator: {chat_rows:?}"
    );
}

#[test]
fn reduced_motion_chat_indicator_is_static_and_live_tools_are_shown() {
    let mut state = RenderState::new();
    state.verbosity = rustcode::controller::Verbosity::Low;
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.history.push(ChatMessage::new("user", "hello"));
    set_current_response(&mut state, "visible assistant text");
    let mut call = rustcode::controller::LiveToolCall::new(
        "call-1",
        None,
        "run_command",
        "Bash",
        "secret command",
    );
    call.execution_started = true;
    std::sync::Arc::make_mut(&mut state.live_tool_calls).push(call);
    let text = render_state_to_text(&mut state, 100, 20);
    assert!(text.contains("visible assistant text"));
    // The row under the chat names the state of the turn, never the tool.
    assert!(text.contains("• Working"), "{text}");
    // Reduced motion still freezes animation, but live tools stay visible.
    assert!(text.contains("secret command"), "{text}");
    assert!(text.contains("• Ran"), "{text}");
    assert!(text.contains("esc interrupt"), "{text}");
    assert!(
        !text.contains("⠋"),
        "reduced motion must not animate: {text}"
    );
}

#[test]
fn reduced_motion_renders_the_chat_indicator_as_a_static_bullet() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.token_usage_in_flight = true;
    let snapshot = render_snapshot(&state);
    let indicator =
        crate::ui::live_running_indicator(&snapshot, 80).expect("a running turn has an indicator");
    let text = indicator
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert_eq!(
        text,
        format!("• Generating · {} · ↓ ~0 tokens", snapshot.model_name()),
        "{text}"
    );
    assert!(
        !text.contains('⠋'),
        "reduced motion must not animate: {text}"
    );
}

#[test]
fn running_indicator_adds_live_output_to_turn_total_and_marks_it_provisional() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.current_turn_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 500,
        completion_tokens: 300,
        total_tokens: 800,
        ..Default::default()
    });
    state.current_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 200,
        completion_tokens: 250,
        total_tokens: 450,
        ..Default::default()
    });
    state.token_usage_in_flight = true;
    state.provider_request_in_flight = true;
    state.stream_tracker = Some(rustcode::controller::StreamTracker::new());
    state.stream_tracker.as_mut().unwrap().tokens_so_far = 450;

    let snapshot = render_snapshot(&state);
    let text = crate::ui::live_running_indicator(&snapshot, 80)
        .expect("a running turn has an indicator")
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert!(text.contains("· ↓ ~550 tokens"), "{text}");
}

#[test]
fn running_indicator_keeps_cumulative_usage_while_waiting_for_tools() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.running_tools.push("run_command".to_owned());
    state.config.reduced_motion = true;
    state.current_turn_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 500,
        completion_tokens: 300,
        total_tokens: 800,
        ..Default::default()
    });
    // The completed response remains in current_token_usage while tools run;
    // it must not be counted again after the request leaves flight.
    state.current_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 200,
        completion_tokens: 250,
        total_tokens: 450,
        ..Default::default()
    });

    let snapshot = render_snapshot(&state);
    let text = crate::ui::live_running_indicator(&snapshot, 80)
        .expect("tool work has an indicator")
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert!(text.contains("· ↓ 300 tokens"), "{text}");
    assert!(
        !text.contains('~'),
        "completed usage is not provisional: {text}"
    );
}

#[test]
fn running_indicator_shows_elapsed_time_and_tokens_for_the_whole_turn() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.running_tools.push("run_command".to_owned());
    state.config.reduced_motion = true;
    state.model_name = "test-model".to_owned();
    // The turn is two minutes in; the request and the tool call are recent.
    state.current_turn_started_at =
        Some(std::time::Instant::now() - std::time::Duration::from_secs(125));
    state.generation_start_time = Some(std::time::Instant::now());
    state.current_turn_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 9_000,
        completion_tokens: 1_200,
        total_tokens: 10_200,
        ..Default::default()
    });

    let row = |state: &RenderState, width| {
        crate::ui::live_running_indicator(&render_snapshot(state), width)
            .expect("tool work has an indicator")
            .to_string()
    };
    assert_eq!(
        row(&state, 80),
        "• Working · test-model · esc interrupt · 2m 05s · ↓ 1.2K tokens"
    );
    // The totals are the last thing a narrow row gives up.
    assert_eq!(row(&state, 34), "• Working · 2m 05s · ↓ 1.2K tokens");

    // Before the first usage report there is still a clock.
    state.current_turn_token_usage = None;
    assert_eq!(
        row(&state, 80),
        "• Working · test-model · esc interrupt · 2m 05s"
    );
}

#[test]
fn running_indicator_updates_provisional_stream_estimates_across_continuations() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.current_turn_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 40,
        completion_tokens: 10,
        total_tokens: 50,
        ..Default::default()
    });
    state.token_usage_in_flight = true;
    state.provider_request_in_flight = true;
    state.stream_tracker = Some(rustcode::controller::StreamTracker::new());

    let indicator_text = |state: &RenderState| {
        let snapshot = render_snapshot(state);
        crate::ui::live_running_indicator(&snapshot, 80)
            .expect("a running turn has an indicator")
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect::<String>()
    };

    state.stream_tracker.as_mut().unwrap().tokens_so_far = 5;
    assert!(indicator_text(&state).contains("· ↓ ~15 tokens"));
    state.stream_tracker.as_mut().unwrap().tokens_so_far = 12;
    assert!(indicator_text(&state).contains("· ↓ ~22 tokens"));

    // The first continuation finished without a usage footer. Its final
    // stream estimate remains in the round total while the next stream starts
    // with a fresh tracker and a cleared request-local usage field.
    state.current_round_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 10,
        completion_tokens: 3,
        total_tokens: 13,
        ..Default::default()
    });
    state.current_round_estimated_input_tokens = 7;
    state.current_round_estimated_output_tokens = 12;
    state.current_turn_token_usage_is_estimated = true;
    state.current_token_usage = None;
    state.stream_tracker = Some(rustcode::controller::StreamTracker::new());
    assert!(indicator_text(&state).contains("· ↓ ~25 tokens"));
    state.current_provider_request_prompt_estimate = 9;
    state.stream_tracker.as_mut().unwrap().tokens_so_far = 8;
    assert!(indicator_text(&state).contains("· ↓ ~33 tokens"));
}

#[test]
fn running_indicator_keeps_estimated_marker_while_waiting_for_tools() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.current_turn_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 600,
        completion_tokens: 120,
        total_tokens: 720,
        ..Default::default()
    });
    state.current_turn_token_usage_is_estimated = true;

    let snapshot = render_snapshot(&state);
    let text = crate::ui::live_running_indicator(&snapshot, 80)
        .expect("tool work has an indicator")
        .spans
        .iter()
        .map(|span| span.content.as_ref())
        .collect::<String>();
    assert!(text.contains("· ↓ ~120 tokens"), "{text}");
}

#[test]
fn streaming_timer_only_tick_keeps_frame_stable() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new("user", "hello"));
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "streamed output");
    // Reuse one TranscriptState across ticks so committed caches stay warm,
    // exactly as the runtime does between 16ms frames.
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    terminal
        .draw(|frame| {
            let snapshot = render_snapshot(&state);
            let _ = render_with_transcript_snapshot(frame, &snapshot, &mut transcript);
        })
        .unwrap();
    let before = terminal.backend().buffer().clone();
    let scroll_before = transcript.scroll_rows();
    // Identical content on the next tick (only wall-clock advanced in prod;
    // shimmer/spinner are frozen under cfg(test)) must repaint identically
    // with no scroll jitter.
    terminal
        .draw(|frame| {
            let snapshot = render_snapshot(&state);
            let _ = render_with_transcript_snapshot(frame, &snapshot, &mut transcript);
        })
        .unwrap();
    assert_eq!(before, *terminal.backend().buffer());
    assert_eq!(scroll_before, transcript.scroll_rows());
}

#[test]
fn live_running_indicator_never_exceeds_width() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.config.reduced_motion = true;
    state.current_turn_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 500,
        completion_tokens: 300,
        total_tokens: 800,
        ..Default::default()
    });
    for width in [18u16, 24, 40, 80] {
        let snapshot = render_snapshot(&state);
        let indicator = crate::ui::live_running_indicator(&snapshot, width).expect("indicator");
        assert!(
            indicator.width() <= usize::from(width),
            "width {width}: {indicator:?}"
        );
        assert!(
            indicator.to_string().contains("tokens"),
            "token accounting survives truncation: {indicator:?}"
        );
    }
}

#[test]
fn bottom_indicator_stays_a_single_state_when_a_queued_cell_is_visible() {
    use rustcode::controller::{LiveToolCall, RenderState, TaskDisplay};
    // #1728: the reserved row repeated `Queued` and the model while the
    // transcript cell already named the state.
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    let mut call = LiveToolCall::new("c1", None, "write_to_file", "Write", "src/db.ts");
    call.execution_started = false;
    state.live_tool_calls = std::sync::Arc::new(vec![call]);
    let snapshot = render_snapshot(&state);
    let text = crate::ui::composer_render::active_work_indicator(&snapshot, 80, None)
        .expect("queued work keeps an indicator")
        .to_string();
    // #1773: never a bare spinner; the state word differs from the cell's.
    assert_eq!(
        text,
        format!("⠋ Generating · {}", snapshot.model_name()),
        "{text:?}"
    );
    let row = crate::ui::live_running_indicator(&snapshot, 80)
        .expect("queued work keeps the reserved row")
        .to_string();
    assert_eq!(row.matches("Queued").count(), 0, "{row:?}");

    let mut state = RenderState::new();
    state.background_tasks = vec![TaskDisplay {
        id: "build".into(),
        command: "cargo build".into(),
        started_at: std::time::Instant::now(),
        child_pid: None,
    }];
    state.pending_background_results = vec![rustcode::controller::BackgroundResultDisplay {
        id: "build".into(),
        command: "cargo build".into(),
        success: true,
        cancelled: false,
        unread: true,
        ended_at: std::time::Instant::now(),
    }];
    let snapshot = render_snapshot(&state);
    // Background tasks are not a state of the turn: the footer counts them.
    assert!(crate::ui::composer_render::active_work_indicator(&snapshot, 80, None).is_none());
    assert_eq!(
        crate::ui::composer_render::tasks_chip_label(&snapshot).as_deref(),
        Some("1 task · 1 done")
    );
}
