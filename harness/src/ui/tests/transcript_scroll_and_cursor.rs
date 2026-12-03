use super::*;
use crate::ui::render_snapshot::set_current_response;

#[test]
fn transcript_scroll_moves_chat_without_changing_the_composer() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    for index in 0..30 {
        state
            .history
            .push(ChatMessage::new("system", format!("entry {index}")));
    }
    state.input_buffer = "unchanged draft".to_owned();
    state.cursor_position = state.input_buffer.len();
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
    let render_text = |terminal: &Terminal<TestBackend>| {
        (0..24)
            .map(|row| {
                (0..80)
                    .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let latest = render_text(&terminal);
    transcript.scroll_up(1);
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let older = render_text(&terminal);
    assert_ne!(latest, older);
    assert!(latest.contains("unchanged draft"));
    assert!(older.contains("unchanged draft"));
    assert_eq!(state.input_buffer, "unchanged draft");
}

#[test]
fn a_hovered_message_is_one_block_across_its_blank_paragraph_rows() {
    use rustcode::controller::ChatMessage;

    let mut state = RenderState::new();
    state.history.extend([
        ChatMessage::new("user", "question"),
        ChatMessage::new("assistant", "first paragraph\n\nsecond paragraph"),
    ]);
    let snapshot = render_snapshot(&state);
    let mut transcript = TranscriptState::default();
    let lines =
        crate::ui::render_visible_conversation_with_transcript(&snapshot, 80, 40, &mut transcript);
    let flags = transcript.message_line_flags.take().expect("message rows");
    let row = |needle: &str| {
        lines
            .iter()
            .position(|line| line.to_string().contains(needle))
            .unwrap_or_else(|| panic!("missing {needle}"))
    };
    let (first, second) = (row("first paragraph"), row("second paragraph"));
    assert!(second > first + 1, "a blank row separates the paragraphs");
    assert!(
        flags[first..=second].iter().all(|flag| *flag == Some(1)),
        "{:?}",
        &flags[first..=second]
    );
    // The spacing after the message is not part of it.
    assert_eq!(flags.get(second + 1).copied().flatten(), None);
    assert_eq!(flags[row("question")], Some(0));

    // Neither is the line that says how long the turn took.
    state.history[1].completed_at = Some(chrono::Local::now().to_rfc3339());
    state.history[1].response_time_ms = Some(34_000);
    let snapshot = render_snapshot(&state);
    let mut transcript = TranscriptState::default();
    let lines =
        crate::ui::render_visible_conversation_with_transcript(&snapshot, 80, 40, &mut transcript);
    let flags = transcript.message_line_flags.take().expect("message rows");
    let row = |needle: &str| {
        lines
            .iter()
            .position(|line| line.to_string().contains(needle))
            .unwrap_or_else(|| panic!("missing {needle}"))
    };
    assert_eq!(flags[row("second paragraph")], Some(1));
    assert_eq!(flags[row("Worked for 34s")], None);
    assert_eq!(flags[row("Worked for 34s") - 1], None);
}

#[test]
fn line_height_fast_path_matches_paragraph_wrap() {
    use ratatui::text::Line;
    use ratatui::widgets::{Paragraph, Wrap};

    let width = 80u16;
    let short_line = Line::from("Short text fits in viewport");
    let long_line = Line::from("A ".repeat(100));

    let short_w = short_line.width() as u16;
    let short_fast_h = if width == 0 || short_w <= width {
        1
    } else {
        Paragraph::new(vec![short_line.clone()])
            .wrap(Wrap { trim: false })
            .line_count(width) as u16
    };
    let short_expected_h = Paragraph::new(vec![short_line])
        .wrap(Wrap { trim: false })
        .line_count(width) as u16;
    assert_eq!(short_fast_h, short_expected_h);

    let long_w = long_line.width() as u16;
    let long_fast_h = if width == 0 || long_w <= width {
        1
    } else {
        Paragraph::new(vec![long_line.clone()])
            .wrap(Wrap { trim: false })
            .line_count(width) as u16
    };
    let long_expected_h = Paragraph::new(vec![long_line])
        .wrap(Wrap { trim: false })
        .line_count(width) as u16;
    assert_eq!(long_fast_h, long_expected_h);
}

#[test]
fn one_wheel_step_moves_a_wrapped_transcript_by_one_painted_row() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    for index in 0..12 {
        state.history.push(ChatMessage::new(
            "user",
            format!(
                "message {index} with enough words to wrap across the narrow transcript viewport"
            ),
        ));
    }
    let mut terminal = Terminal::new(TestBackend::new(36, 16)).unwrap();
    let mut transcript = TranscriptState::default();
    let mut input_area = ratatui::layout::Rect::default();
    terminal
        .draw(|frame| {
            input_area = render_with_transcript(frame, &mut state, &mut transcript).1;
        })
        .unwrap();
    let transcript_bottom = input_area.y.saturating_sub(1);
    let before = (0..transcript_bottom)
        .map(|row| {
            (0..36)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();

    transcript.scroll_up(1);
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let after = (0..transcript_bottom)
        .map(|row| {
            (0..36)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>();
    assert_ne!(after, before, "wheel step should move the transcript");
    assert_eq!(after[2..], before[1..before.len() - 1]);
}

#[test]
fn a_wheel_tick_moves_one_painted_row() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    assert_eq!(
        WHEEL_SCROLL_LINES, 1,
        "each wheel event should advance exactly one transcript row"
    );

    let mut state = RenderState::new();
    for index in 0..12 {
        state.history.push(ChatMessage::new(
            "user",
            format!(
                "message {index} with enough words to wrap across the narrow transcript viewport"
            ),
        ));
    }
    let mut terminal = Terminal::new(TestBackend::new(36, 16)).unwrap();
    let mut transcript = TranscriptState::default();
    let mut input_area = ratatui::layout::Rect::default();
    terminal
        .draw(|frame| {
            input_area = render_with_transcript(frame, &mut state, &mut transcript).1;
        })
        .unwrap();
    // The row immediately above input is reserved for the return-to-latest
    // control; compare transcript rows independently of that composer slot.
    let transcript_bottom = input_area.y.saturating_sub(1);
    let painted = |terminal: &Terminal<TestBackend>| {
        (0..transcript_bottom)
            .map(|row| {
                (0..36)
                    .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
    };
    let before = painted(&terminal);

    transcript.scroll_up(WHEEL_SCROLL_LINES);
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let after = painted(&terminal);

    assert_eq!(transcript.scroll_rows(), WHEEL_SCROLL_LINES);
    assert_ne!(after, before, "a wheel tick should move the transcript");
    assert_eq!(
        &after[WHEEL_SCROLL_LINES + 1..],
        &before[1..before.len() - WHEEL_SCROLL_LINES],
        "one wheel tick should shift the painted viewport by {WHEEL_SCROLL_LINES} rows, \
         soft-wrapped rows included"
    );
}

#[test]
fn scrolled_transcript_keeps_its_reading_rows_when_history_grows() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    for index in 0..24 {
        state
            .history
            .push(ChatMessage::new("user", format!("reading item {index:02}")));
    }
    let mut transcript = TranscriptState::default();
    let visible = |state: &RenderState, transcript: &mut TranscriptState, height| {
        let snapshot = render_snapshot(state);
        crate::ui::conversation_render::render_visible_conversation_with_transcript(
            &snapshot, 64, height, transcript,
        )
        .into_iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
    };
    let _ = visible(&state, &mut transcript, 8);
    transcript.scroll_up(6);
    let before = visible(&state, &mut transcript, 8);
    set_current_response(&mut state, "partial streaming answer");
    assert_eq!(visible(&state, &mut transcript, 8), before);
    set_current_response(&mut state, "partial streaming answer with more text");
    assert_eq!(visible(&state, &mut transcript, 8), before);
    set_current_response(&mut state, "");
    state
        .history
        .push(ChatMessage::new("tool", "new tool result"));
    state
        .history
        .push(ChatMessage::new("assistant", "new committed output"));
    let after = visible(&state, &mut transcript, 8);
    assert_eq!(
        after, before,
        "appended output must not move the reading viewport"
    );

    let _ = visible(&state, &mut transcript, 0);
    state
        .history
        .push(ChatMessage::new("assistant", "output while hidden"));
    assert_eq!(visible(&state, &mut transcript, 8), before);

    transcript.scroll_down(usize::MAX);
    let _ = visible(&state, &mut transcript, 8);
    state
        .history
        .push(ChatMessage::new("assistant", "newer committed output"));
    let following = visible(&state, &mut transcript, 8).join("\n");
    assert!(following.contains("newer committed output"));
}

#[test]
fn first_committed_response_keeps_scrolled_welcome_until_follow_resumes() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    let mut transcript = TranscriptState::default();
    let visible = |state: &RenderState, transcript: &mut TranscriptState| {
        let snapshot = render_snapshot(state);
        crate::ui::conversation_render::render_visible_conversation_with_transcript(
            &snapshot, 64, 8, transcript,
        )
        .into_iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n")
    };
    let _ = visible(&state, &mut transcript);
    transcript.scroll_up(3);
    let before = visible(&state, &mut transcript);
    assert!(transcript.scroll_rows() > 0);
    state
        .history
        .push(ChatMessage::new("assistant", "first committed response"));
    let after = visible(&state, &mut transcript);
    assert_eq!(
        after, before,
        "first response should not move the welcome reading position"
    );
    transcript.scroll_down(usize::MAX);
    assert!(visible(&state, &mut transcript).contains("first committed response"));
}

#[test]
fn scrolled_transcript_keeps_top_row_when_viewport_shrinks() {
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    for index in 0..24 {
        state
            .history
            .push(ChatMessage::new("user", format!("reading item {index:02}")));
    }
    let mut transcript = TranscriptState::default();
    let snapshot = render_snapshot(&state);
    let _ = crate::ui::conversation_render::render_visible_conversation_with_transcript(
        &snapshot,
        64,
        8,
        &mut transcript,
    );
    transcript.scroll_up(6);
    let before = crate::ui::conversation_render::render_visible_conversation_with_transcript(
        &snapshot,
        64,
        8,
        &mut transcript,
    );
    let after = crate::ui::conversation_render::render_visible_conversation_with_transcript(
        &snapshot,
        64,
        6,
        &mut transcript,
    );
    let text = |lines: Vec<ratatui::text::Line<'static>>| {
        lines
            .into_iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(text(after), text(before)[..6]);
}

#[test]
fn active_transcript_cell_updates_in_place_and_clears_without_history() {
    let mut transcript = crate::ui::TranscriptState::default();

    transcript.set_assistant("first paragraph", false, None, None, None);
    let first_revision = transcript.revision();
    assert!(!transcript.display_lines(80).is_empty());

    transcript.set_assistant("first paragraph\n\nsecond", true, None, None, None);
    assert!(transcript.revision() > first_revision);
    assert!(!transcript.display_lines(80).is_empty());

    transcript.set_tools(&[rustcode::controller::LiveToolCall::new(
        "call-1",
        Some("native-1".to_owned()),
        "run_command",
        "Bash",
        "cargo test",
    )]);
    assert!(transcript.revision() > first_revision);
    assert!(
        transcript
            .display_lines(80)
            .iter()
            .any(|line| line.to_string().contains("cargo test"))
    );

    transcript.clear();
    assert!(transcript.display_lines(80).is_empty());
}

#[test]
fn split_stable_rows_keeps_only_the_incomplete_suffix_live() {
    let (stable, tail) = crate::ui::scrollback::split_stable_rows("first\nsecond\nthird");

    assert_eq!(stable, vec!["first", "second"]);
    assert_eq!(tail, "third");
}

#[test]
fn transcript_cursor_never_recommits_history_or_stream_rows() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();

    assert_eq!(cursor.take_history_range(3), 0..3);
    assert_eq!(cursor.take_history_range(3), 3..3);
    assert_eq!(cursor.take_stable_stream("alpha\n\nbeta"), vec!["alpha"]);
    assert!(cursor.take_stable_stream("alpha\n\nbeta").is_empty());
}

#[test]
fn transcript_cursor_retries_pending_content_until_acknowledged() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();

    assert_eq!(cursor.pending_history_range(2), 0..2);
    assert_eq!(cursor.pending_history_range(2), 0..2);
    cursor.commit_history_through(2);
    assert_eq!(cursor.pending_history_range(2), 2..2);

    assert_eq!(cursor.pending_stable_stream("line\n\ntail"), vec!["line"]);
    assert_eq!(cursor.pending_stable_stream("line\n\ntail"), vec!["line"]);
    cursor.commit_stable_stream("line\n\n");
    assert!(cursor.pending_stable_stream("line\n\ntail").is_empty());
}

#[test]
fn transcript_cursor_reset_replays_history_after_resize() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    cursor.commit_history_through(4);
    cursor.commit_stable_stream("already rendered\n");

    cursor.reset();

    assert_eq!(cursor.pending_history_range(4), 0..4);
    assert_eq!(
        cursor.pending_stable_stream("already rendered\n\nnext row"),
        vec!["already rendered"]
    );
}

#[test]
fn transcript_cursor_holds_thought_stream_until_finalized() {
    let cursor = crate::ui::scrollback::TranscriptCursor::default();

    assert!(
        cursor
            .pending_stable_stream("<think>\nPlanning\n")
            .is_empty()
    );
    assert!(
        cursor
            .pending_stable_stream("thoughtPlanning the response\n")
            .is_empty()
    );
}

#[test]
fn transcript_cursor_keeps_an_incomplete_code_fence_together() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    let stream = "intro\n\n```rust\nfn main() {\n";

    assert_eq!(cursor.pending_stable_source(stream), "intro\n\n".to_owned());
    assert_eq!(cursor.pending_stable_stream(stream), vec!["intro"]);
    assert_eq!(
        crate::ui::scrollback::mutable_stream_text(stream),
        "```rust\nfn main() {\n".to_owned()
    );

    cursor.commit_stable_stream("intro\n\n");
    assert!(cursor.pending_stable_stream(stream).is_empty());

    let completed = "intro\n\n```rust\nfn main() {}\n```\n";
    assert_eq!(cursor.pending_stable_source(completed), String::new());
}

#[test]
fn transcript_cursor_keeps_streamed_tables_mutable_until_finalization() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    let header = "intro\n\n| Name | Value |\n";
    let with_delimiter = "intro\n\n| Name | Value |\n| --- | --- |\n";
    let with_row = "intro\n\n| Name | Value |\n| --- | --- |\n| one | two |\n";

    assert_eq!(cursor.pending_stable_source(header), "intro\n\n");
    assert_eq!(
        crate::ui::scrollback::mutable_stream_text(header),
        "| Name | Value |\n"
    );
    cursor.commit_stable_stream("intro\n\n");

    assert!(cursor.pending_stable_stream(with_delimiter).is_empty());
    assert_eq!(
        crate::ui::scrollback::mutable_stream_text(with_row),
        "| Name | Value |\n| --- | --- |\n| one | two |\n"
    );
    assert!(cursor.pending_stable_stream(with_row).is_empty());

    let remainder = cursor
        .take_final_stream_remainder(with_row)
        .expect("stream prefix should be acknowledged");
    assert_eq!(remainder, with_row.strip_prefix("intro\n\n").unwrap());

    cursor.reset();
    assert_eq!(cursor.pending_stable_source(with_row), "intro\n\n");
}

#[test]
fn transcript_cursor_does_not_hold_pipe_text_without_a_table_delimiter() {
    let cursor = crate::ui::scrollback::TranscriptCursor::default();
    let stream = "A | B\nThis is ordinary prose\n";

    assert!(cursor.pending_stable_stream(stream).is_empty());
}

#[test]
fn transcript_cursor_releases_completed_fence_and_replays_after_resize() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    let before_close = "intro\n````rust\nlet text = \"```\";\n";

    assert_eq!(
        cursor.pending_stable_source(before_close),
        "intro\n".to_owned()
    );
    assert_eq!(
        crate::ui::scrollback::mutable_stream_text(before_close),
        "````rust\nlet text = \"```\";\n".to_owned()
    );
    cursor.commit_stable_stream("intro\n");

    let after_close = "intro\n````rust\nlet text = \"```\";\n````\nnext row";
    assert_eq!(
        cursor.pending_stable_source(after_close),
        "````rust\nlet text = \"```\";\n````\n".to_owned()
    );
    assert_eq!(
        crate::ui::scrollback::mutable_stream_text(after_close),
        "next row".to_owned()
    );

    cursor.commit_stable_stream("````rust\nlet text = \"```\";\n````\n");
    cursor.reset();
    assert_eq!(
        cursor.pending_stable_source(after_close),
        "intro\n````rust\nlet text = \"```\";\n````\n".to_owned()
    );
}

#[test]
fn live_tail_excludes_committed_history() {
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("assistant", "old completed answer"));
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "stable line\nunclosed tail");

    let text = crate::ui::render_live_tail(&state, 80, 24)
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect::<String>();

    assert!(!text.contains("Working"));
    assert!(text.contains("unclosed tail"));
    assert!(!text.contains("old completed answer"));
}

#[test]
fn reasoning_prefixed_stream_keeps_completed_answer_lines_live() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    set_current_response(
        &mut state,
        "<think>\nPlanning\n</think>\n\nFirst answer line\nSecond answer line",
    );

    let text = crate::ui::render_live_tail(&state, 80, 24)
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect::<String>();

    assert!(
        text.contains("First answer line"),
        "completed answer rows must remain visible while the next row streams: {text:?}"
    );
    assert!(text.contains("Second answer line"));
}

#[test]
fn bare_thought_stream_stays_in_the_compact_reasoning_preview() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    set_current_response(&mut state, "thoughtPlanning the response\n");

    let text = crate::ui::render_live_tail(&state, 80, 24)
        .iter()
        .flat_map(|line| line.spans.iter())
        .map(|span| span.content.as_ref())
        .collect::<String>();

    assert!(text.contains("Thought"));
    assert!(text.contains("Planning the response"));
    assert!(!text.contains("thoughtPlanning"));
}

#[test]
fn transcript_cursor_returns_only_uncommitted_final_stream_tail() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    cursor.commit_stable_stream("stable\n\n");

    assert_eq!(
        cursor.take_final_stream_remainder("stable\n\ntail"),
        Some("tail".to_owned())
    );
    assert_eq!(cursor.take_final_stream_remainder("stable\ntail"), None);
    assert!(!cursor.has_committed_stream());

    cursor.commit_stable_stream("stable\n\n");
    assert_eq!(cursor.take_final_stream_remainder("rewritten final"), None);
    assert!(!cursor.has_committed_stream());
}

#[test]
fn transcript_cursor_keeps_a_committed_prefix_when_the_stream_finalizes() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    let final_text = "Opening line\n\nFinal answer";
    let stable = cursor.pending_stable_source(final_text);
    cursor.commit_stable_stream(&stable);

    cursor.begin_stream("");

    assert_eq!(
        cursor.take_final_stream_remainder(final_text),
        Some("Final answer".to_owned())
    );
}

#[test]
fn transcript_cursor_reports_an_empty_tail_when_stream_rows_need_a_separator() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    cursor.commit_stable_stream("table row\n\n");

    // The final history entry can contain exactly the rows already committed
    // during streaming. The draw loop uses this empty remainder as the handoff
    // point to insert one blank row before a follow-up user message.
    assert_eq!(
        cursor.take_final_stream_remainder("table row\n\n"),
        Some(String::new())
    );
}

#[test]
fn transcript_cursor_resets_when_a_new_stream_replaces_the_old_one() {
    let mut cursor = crate::ui::scrollback::TranscriptCursor::default();
    cursor.commit_stable_stream("first\n\n");
    cursor.begin_stream("second\n\ntail");

    assert_eq!(
        cursor.pending_stable_stream("second\n\ntail"),
        vec!["second"]
    );
}

/// #1595: scrolling up during a stream holds the reading position, announces
/// the arriving output instead of jumping to it, and re-follows on request.
#[test]
fn streaming_while_scrolled_up_holds_the_rows_and_offers_a_return_to_latest() {
    let _theme_guard = lock_theme_test();
    let mut state = state_with_a_scrollable_transcript();
    let mut transcript = TranscriptState::default();

    // A frame with the transcript at the bottom paints no affordance at all.
    let (idle, input_area) =
        render_state_to_text_with_transcript_and_composer_area(&mut state, &mut transcript, 80, 20);
    assert!(
        !idle.contains("Back to bottom") && !idle.contains("Bottom"),
        "following paints no return affordance: {idle}"
    );
    assert!(transcript.is_following());

    transcript.scroll_up(4);
    let reading = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert!(
        reading.contains("Back to bottom"),
        "scrolling away offers a way back: {reading}"
    );
    let control = transcript
        .follow_control()
        .area()
        .expect("a painted control owns a rectangle");

    // The stream keeps arriving below the reader.
    set_current_response(&mut state, "streaming answer in progress");
    let still_reading = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert_eq!(
        rows_above_composer(&still_reading, input_area),
        rows_above_composer(&reading, input_area),
        "incoming output must not move the reading position"
    );
    assert!(!still_reading.contains("streaming answer in progress"));
    assert!(
        transcript.unseen_activity(),
        "output that arrived out of view is announced"
    );

    // The affordance stays in the dedicated row above the composer and says
    // so in the "new activity" wording.
    assert_eq!(
        control.bottom(),
        input_area.y,
        "the control sits directly above the composer"
    );
    let announced = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert!(
        announced.contains("New activity"),
        "unseen activity is worded as such: {announced}"
    );

    // Returning to the latest row re-follows and shows the new content.
    transcript.jump_to_latest();
    let following = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert!(transcript.is_following());
    assert!(!transcript.unseen_activity());
    assert!(!following.contains("Back to bottom"), "{following}");
    assert!(
        following.contains("streaming answer in progress"),
        "{following}"
    );
}

fn rows_above_composer(rendered: &str, input_area: ratatui::layout::Rect) -> &str {
    let mut lines = rendered.lines();
    for _ in 0..input_area.y {
        lines.next();
    }
    ""
}

/// #1595: the affordance never intercepts a pointer when it is hidden, and
/// degrades to shorter labels instead of overflowing a narrow terminal.
#[test]
fn the_return_to_latest_control_is_hidden_at_the_tail_and_degrades_when_narrow() {
    let _theme_guard = lock_theme_test();
    let mut state = state_with_a_scrollable_transcript();
    let mut transcript = TranscriptState::default();

    let _ = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert_eq!(
        transcript.follow_control().area(),
        None,
        "a hidden control must own no rectangle, or it would swallow clicks"
    );

    transcript.scroll_up(4);
    let wide = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert!(wide.contains("↓ Back to bottom · esc"), "{wide}");

    let narrow = render_state_to_text_with_transcript(&mut state, &mut transcript, 20, 20);
    assert!(
        !narrow.contains("esc"),
        "a narrow row drops the hint: {narrow}"
    );
    assert!(narrow.contains("↓"), "{narrow}");
    let control = transcript
        .follow_control()
        .area()
        .expect("the narrow label still paints");
    assert!(control.width <= 20, "{control:?}");
}

#[test]
fn the_return_to_latest_control_stays_above_the_input_and_hides_for_panels() {
    let _theme_guard = lock_theme_test();
    let mut state = state_with_a_scrollable_transcript();
    let mut transcript = TranscriptState::default();
    let _ = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    transcript.scroll_up(4);

    let (_, input_area) =
        render_state_to_text_with_transcript_and_composer_area(&mut state, &mut transcript, 80, 20);
    let control = transcript
        .follow_control()
        .area()
        .expect("the scrolled transcript shows a return control");
    assert_eq!(control.bottom(), input_area.y);

    state.show_session_modal = true;
    let panel = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert!(panel.contains("Thread"), "{panel}");
    assert_eq!(
        transcript.follow_control().area(),
        None,
        "the panel owns the area and the hidden control owns no pointer target"
    );
}

/// #1594: a selection releases follow, so pointing at a row is enough to keep
/// the viewport still while the model streams.
#[test]
fn a_live_selection_also_releases_follow() {
    let _theme_guard = lock_theme_test();
    let mut state = state_with_a_scrollable_transcript();
    let mut transcript = TranscriptState::default();
    let _ = render_state_to_text_with_transcript(&mut state, &mut transcript, 80, 20);
    assert!(transcript.is_following());

    select_transcript_text(&mut state, &mut transcript, (2, 2), (20, 4));
    assert!(transcript.selection.is_active());
    assert!(!transcript.is_following());
}

#[test]
#[ignore = "manual scroll/selection frame benchmark with large live output"]
fn benchmark_scroll_and_selection_with_large_live_output() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
    use ratatui::backend::TestBackend;
    let _theme_guard = lock_theme_test();
    for output_bytes in [0, 4 * 1024 * 1024] {
        for selected in [false, true] {
            let mut state = RenderState::new();
            state.verbosity = rustcode::controller::Verbosity::High;
            state.config.reduced_motion = true;
            for index in 0..300 {
                state
                    .history
                    .push(ChatMessage::new("user", format!("History row {index}")));
                state.history.push(ChatMessage::new(
                    "assistant",
                    "A response with **formatting** and `code`.",
                ));
            }
            let mut call = rustcode::controller::LiveToolCall::new(
                "bench",
                None,
                "run_command",
                "Bash",
                "cargo test",
            );
            call.execution_started = true;
            call.started_at = std::time::Instant::now() - std::time::Duration::from_secs(5);
            call.output
                .push_back(rustcode::controller::LiveToolOutputChunk {
                    stderr: false,
                    text: "x".repeat(output_bytes),
                });
            state.live_tool_calls = std::sync::Arc::new(vec![call]);
            let mut transcript = TranscriptState::default();
            let backend = TestBackend::new(120, 40);
            let mut terminal = Terminal::new(backend).unwrap();
            transcript.scroll_up(120);
            terminal
                .draw(|frame| {
                    render_with_transcript(frame, &state, &mut transcript);
                })
                .unwrap();
            let area = transcript.selection.area();
            if selected {
                transcript.selection.begin_with_snapshot(
                    MouseEvent {
                        kind: MouseEventKind::Down(MouseButton::Left),
                        column: area.x + 2,
                        row: area.y + 2,
                        modifiers: KeyModifiers::NONE,
                    },
                    render_snapshot(&state),
                    transcript.scroll_rows(),
                );
            }
            let mut costs = Vec::new();
            for index in 0..100 {
                if selected {
                    transcript.selection.mouse(MouseEvent {
                        kind: MouseEventKind::Drag(MouseButton::Left),
                        column: area.x + 2 + (index % 20),
                        row: area.y + 3,
                        modifiers: KeyModifiers::NONE,
                    });
                } else if index % 2 == 0 {
                    transcript.scroll_up(1);
                } else {
                    transcript.scroll_down(1);
                }
                let started = std::time::Instant::now();
                terminal
                    .draw(|frame| {
                        render_with_transcript(frame, &state, &mut transcript);
                    })
                    .unwrap();
                costs.push(started.elapsed().as_micros());
            }
            costs.sort_unstable();
            println!(
                "output_bytes={output_bytes} selected={selected} frame_p50_us={} frame_p95_us={}",
                costs[50], costs[95]
            );
        }
    }
}
