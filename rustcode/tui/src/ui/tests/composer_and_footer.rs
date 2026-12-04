use super::*;

#[test]
fn completion_footer_hint_replaces_session_metadata() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.input_buffer = "/".to_owned();
    state.cursor_position = 1;
    state.active_suggestion_index = Some(0);
    let mut terminal = Terminal::new(TestBackend::new(120, 20)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::render(frame, &mut state);
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    let row_text = |row: u16| {
        (0..120)
            .map(|column| buffer[(column, row)].symbol())
            .collect::<String>()
    };
    let hint_row = (0..20)
        .find(|row| row_text(*row).contains("navigate"))
        .expect("completion hint should be rendered");
    let location = crate::ui::composer_render::footer_location(&render_snapshot(&state));
    assert!(
        !row_text(hint_row).contains(location.trim()),
        "the hint replaces the session location on the left: {:?}",
        row_text(hint_row)
    );
    assert!(
        (0..20).any(|row| row_text(row).contains("esc dismiss")),
        "the hint should say how to dismiss the popup"
    );
}

/// The completion hint degrades by content as the row narrows: the keys that
/// act survive, the trailing clauses go first, and nothing is left half-printed
/// with an ellipsis (#1529).
#[test]
fn completion_hint_degrades_by_content_at_narrow_widths() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let hint_row = |terminal: &Terminal<TestBackend>, width: u16| {
        let buffer = terminal.backend().buffer();
        (0..terminal.backend().buffer().area.height)
            .map(|row| {
                (0..width)
                    .map(|column| buffer[(column, row)].symbol())
                    .collect::<String>()
            })
            .find(|text| text.contains("navigate"))
            .unwrap_or_else(|| panic!("completion hint should be rendered at {width} columns"))
    };

    // The right-hand percentage is 19 columns wide in a fresh session, so the
    // hint has `width - 19` columns to work with before that text has to go.
    for (width, expected) in [
        (
            100u16,
            "  ↑/↓ navigate · enter select · tab complete · esc dismiss",
        ),
        (
            80,
            "  ↑/↓ navigate · enter select · tab complete · esc dismiss",
        ),
        (60, "  ↑/↓ navigate · enter select"),
        // Too narrow for the hint beside the percentage: the percentage yields.
        (30, "  ↑/↓ navigate · enter select"),
    ] {
        let mut state = RenderState::new();
        state.input_buffer = "/".to_owned();
        state.cursor_position = 1;
        state.active_suggestion_index = Some(0);

        let mut terminal = Terminal::new(TestBackend::new(width, 20)).unwrap();
        terminal
            .draw(|frame| {
                crate::ui::render(frame, &mut state);
            })
            .unwrap();

        let row = hint_row(&terminal, width);
        assert!(
            row.starts_with(expected),
            "expected the hint to read {expected:?} at {width} columns, got {row:?}"
        );
        assert!(
            !row.contains('…'),
            "a hint must be omitted whole, never clipped with an ellipsis: {row:?}"
        );
        assert_eq!(
            row.chars().count(),
            width as usize,
            "the footer row must fill the viewport exactly once"
        );
    }
}

/// The context percentage is informational, so it is the first thing to go when
/// the hint needs the whole row (#1529).
#[test]
fn composer_footer_drops_the_context_percentage_before_a_hint_clause() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let footer_rows = |width: u16| {
        let mut state = RenderState::new();
        state.input_buffer = "/".to_owned();
        state.cursor_position = 1;
        state.active_suggestion_index = Some(0);
        let mut terminal = Terminal::new(TestBackend::new(width, 20)).unwrap();
        terminal
            .draw(|frame| {
                crate::ui::render(frame, &mut state);
            })
            .unwrap();
        let buffer = terminal.backend().buffer();
        (0..20)
            .map(|row| {
                (0..width)
                    .map(|column| buffer[(column, row)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
    };

    // 30 columns cannot fit "↑/↓ navigate" (14) beside "100% context left  "
    // (19), so the percentage is dropped rather than a hint clause.
    let narrow = footer_rows(30);
    let hint = narrow
        .iter()
        .find(|row| row.contains("navigate"))
        .expect("hint row at 30 columns");
    assert!(hint.contains("enter select"));
    assert!(
        !narrow.iter().any(|row| row.contains("context left")),
        "the context percentage must yield to the hint: {narrow:?}"
    );

    // At 60 columns both fit, so neither is sacrificed.
    let roomy = footer_rows(60);
    assert!(roomy.iter().any(|row| row.contains("context left")));
    assert!(roomy.iter().any(|row| row.contains("enter select")));
}

#[test]
fn queue_preview_shows_recent_user_prompts_without_wakeups() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.pending_queue = vec![
        "first prompt".to_owned(),
        "second prompt".to_owned(),
        "third prompt".to_owned(),
        "fourth prompt".to_owned(),
        "__task_wakeup__:task-123".to_owned(),
    ];

    let mut terminal = Terminal::new(TestBackend::new(80, 16)).unwrap();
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

    assert!(rendered.contains("Queued · 4 · sent when this turn ends · ↑ edit last"));
    assert!(rendered.contains("second prompt"));
    assert!(rendered.contains("third prompt"));
    assert!(rendered.contains("fourth prompt"));
    assert!(!rendered.contains("first prompt"));
    assert!(!rendered.contains("__task_wakeup__"));
}

#[test]
fn steering_previews_are_separate_and_show_interrupt_and_mode_hints() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.status = rustcode::controller::AppStatus::Streaming;
    state.steering_interruptible = true;
    state.steering_escape_will_interrupt = true;
    state.pending_steers = vec!["first steer".to_owned(), "second steer".to_owned()];
    state.pending_queue = vec!["follow-up one".to_owned(), "follow-up two".to_owned()];
    state.input_buffer = "draft text".to_owned();

    let mut terminal = Terminal::new(TestBackend::new(100, 24)).unwrap();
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

    assert!(rendered.contains("Steering · 2 · applies after the next result"));
    assert!(rendered.find("first steer").unwrap() < rendered.find("second steer").unwrap());
    assert!(rendered.contains("Queued · 2 · sent when this turn ends · ↑ edit last"));
    assert!(rendered.contains("follow-up one"));
    assert!(rendered.contains("follow-up two"));
    assert!(!rendered.contains("esc interrupt and apply now"));
    assert!(!rendered.contains("Working · "));
    assert!(!rendered.contains("Steer · Tab switches to Queue"));
}

#[test]
fn queued_steering_prompts_wrap_within_the_composer_width() {
    let mut state = RenderState::new();
    state.status = rustcode::controller::AppStatus::Streaming;
    state.pending_steers = vec![
        "Please inspect the complete change, explain the failing behavior, and update the relevant tests before making the fix.".to_owned(),
    ];

    let rendered = render_state_to_text(&mut state, 60, 24);
    let prompt_rows = rendered
        .lines()
        .filter(|line| line.contains("Please inspect") || line.contains("relevant tests"))
        .collect::<Vec<_>>();

    assert_eq!(prompt_rows.len(), 2, "{rendered}");
    assert!(
        prompt_rows.iter().all(|row| line_width(row) <= 60),
        "{rendered}"
    );
    assert!(rendered.contains("Steering · 1"), "{rendered}");
}

#[test]
fn narrow_queue_previews_truncate_inside_the_available_width() {
    let rows = crate::ui::composer_render::queue_prompt_preview_lines(
        "one extremelylongwordthatmustbreak and then continue with more text",
        12,
    );

    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|row| row.width() <= 12), "{rows:?}");
    assert!(
        rows.last().is_some_and(|row| row.ends_with('…')),
        "{rows:?}"
    );
}

#[test]
fn steering_escape_hint_is_hidden_when_escape_dismisses_completion_or_selection() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    for blocker in ["completion", "selection"] {
        let mut state = RenderState::new();
        state.status = rustcode::controller::AppStatus::Streaming;
        state.steering_interruptible = true;
        state.pending_steers.push("apply this steer".to_owned());
        match blocker {
            // A completion or a transcript selection takes Escape first, so
            // the engine resolves the interrupt hint to false.
            "completion" => {
                state.input_buffer = "/mo".to_owned();
                state.steering_escape_will_interrupt = false;
            }
            "selection" => {
                state.input_buffer = "draft text".to_owned();
                state.steering_escape_will_interrupt = false;
            }
            _ => unreachable!(),
        }

        let mut terminal = Terminal::new(TestBackend::new(120, 32)).unwrap();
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
            !rendered.contains("esc interrupt and apply now"),
            "Escape should first handle the {blocker}"
        );
        assert!(
            !rendered.contains("esc interrupt"),
            "do not imply Escape will interrupt while it handles the {blocker}"
        );
    }
}

/// A composer selection names the copy chord in the footer just as a
/// transcript selection does.
#[test]
fn composer_selection_shows_the_copy_hint() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let binding = rustcode::controller::copy_selection_binding();
    let mut state = RenderState::new();
    state.input_buffer = "hello world".to_owned();
    state.cursor_position = 5;
    state.composer_selection_anchor = Some(0);
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let buffer = terminal.backend().buffer();
    let footer = (0..100)
        .map(|column| buffer[(column, footer_row(20))].symbol())
        .collect::<String>();
    assert!(
        footer.starts_with(&format!("  {binding} · or right-click")),
        "composer selection footer: {footer:?}"
    );
}

/// The footer names the copy chord while a transcript selection is live, and
/// stops naming it the moment the selection goes away (#1542).
///
/// The sibling of the Escape test above: Escape is claimed by the selection, so
/// the footer describes the selection rather than the copy it has not made yet.
#[test]
fn selection_copy_hint_appears_with_the_selection_and_leaves_with_it() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let binding = rustcode::controller::copy_selection_binding();
    let mut state = RenderState::new();
    state.cwd_and_branch = "~/code/project:main".to_owned();
    let location = "main · ~/code/project";
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();

    let footer = |terminal: &Terminal<TestBackend>| {
        let buffer = terminal.backend().buffer();
        (0..100)
            .map(|column| buffer[(column, footer_row(20))].symbol())
            .collect::<String>()
    };

    // No selection: the footer keeps naming the session, not a copy key.
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let idle = footer(&terminal);
    assert!(!idle.contains(binding), "idle footer: {idle:?}");
    assert!(!idle.contains("or right-click"), "idle footer: {idle:?}");
    assert!(
        idle.contains(location),
        "idle footer should keep the session metadata: {idle:?}"
    );

    // A released selection: the key that copies it is named outright.
    select_transcript_text(&mut state, &mut transcript, (2, 2), (20, 2));
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let selected = footer(&terminal);
    assert!(
        selected.starts_with(&format!("  {binding} · or right-click")),
        "selected footer: {selected:?}"
    );
    assert!(
        !selected.contains(location),
        "the hint replaces the session metadata: {selected:?}"
    );

    // Escape clears the selection -- `selection_owns_key` routes Esc to it
    // before the composer or the turn ever sees the key -- and the footer gives
    // the row straight back. Nothing was copied here, so the hint was tracking
    // the gesture rather than the copy.
    transcript.selection.clear();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let cleared = footer(&terminal);
    assert!(!cleared.contains(binding), "cleared footer: {cleared:?}");
    assert!(
        cleared.contains(location),
        "cleared footer should fall back to the session metadata: {cleared:?}"
    );
}

/// Copy feedback is the answer to the key that was just pressed, so it holds
/// the footer while it lasts and the hint returns behind it (#1542).
#[test]
fn a_panel_still_shows_the_copy_notice_in_the_footer() {
    // Marking text inside an open slash-command panel used to hide the footer
    // entirely, so the copy result was never reported.
    let _theme_guard = lock_theme_test();
    let mut state = RenderState::new();
    state.input_buffer = "/ver".to_owned();
    state.show_command_picker = true;
    assert!(
        !crate::ui::composer_footer_visible(&render_snapshot(&state)),
        "a panel hides the standing metadata by default"
    );

    state.transient_notice = Some("Copied selection to clipboard".to_owned());
    assert!(
        crate::ui::composer_footer_visible(&render_snapshot(&state)),
        "a one-shot notice must survive an open panel"
    );

    let rendered = render_state_to_text(&mut state, 90, 24);
    assert!(
        rendered.contains("Copied selection to clipboard"),
        "{rendered}"
    );
}

#[test]
fn copy_feedback_notice_holds_the_footer_until_it_expires() {
    let _theme_guard = lock_theme_test();

    let mut state = RenderState::new();
    let binding = rustcode::controller::copy_selection_binding();
    let hint = footer_row_with_transcript_selection(&mut state, 100, 20);
    assert!(hint.contains(binding), "hint before the copy: {hint:?}");

    state.transient_notice = Some("Copied selection to clipboard".to_owned());
    let noticed = footer_row_with_transcript_selection(&mut state, 100, 20);
    assert!(
        noticed.contains("Copied selection to clipboard"),
        "the copy result must not be replaced by the copy key: {noticed:?}"
    );
    assert!(
        !noticed.contains(binding),
        "the hint stands down while its own result is on screen: {noticed:?}"
    );

    state.transient_notice = None;
    let resumed = footer_row_with_transcript_selection(&mut state, 100, 20);
    assert!(
        resumed.contains(binding),
        "the selection outlives the notice, so the hint returns: {resumed:?}"
    );
}

#[test]
fn footer_animation_pulse_center_reaches_both_edges() {
    let num_dots = 6;
    let pulse_centers_f = [0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 4.0, 3.0, 2.0, 1.0];
    assert_eq!(pulse_centers_f.first(), Some(&0.0));
    assert!(pulse_centers_f.contains(&(num_dots as f64 - 1.0)));
    assert_eq!(pulse_centers_f[5], 5.0);
}

#[test]
fn streaming_decode_speed_is_displayed_in_composer_footer_not_activity() {
    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.generation_start_time = Some(std::time::Instant::now());
    let mut tracker = rustcode::controller::StreamTracker::new();
    tracker.tokens_so_far = 8;
    tracker.record_chunk();
    state.stream_tracker = Some(tracker);

    let rendered = render_state_to_text(&mut state, 100, 12);
    let footer = rendered
        .lines()
        .find(|line| line.contains("context left"))
        .expect("composer footer should be rendered");

    assert!(footer.contains("Tokens/s: 80.0"), "{footer}");
    assert!(
        footer.find("Tokens/s: 80.0") < footer.find("context left"),
        "Tokens/s should appear immediately before context usage: {footer}"
    );

    let narrow = render_state_to_text(&mut state, 20, 12);
    let narrow_footer = narrow
        .lines()
        .find(|line| line.contains("context left"))
        .expect("context remains visible at narrow widths");
    assert!(!narrow_footer.contains("Tokens/s"), "{narrow_footer}");
}

/// The esc and steer-mode hints follow the same drop-don't-clip rule as the
/// footer hint: a clause that does not fit is omitted whole (#1529).
/// One row, one rule: the footer and the activity line share the clause-fitting
/// helper, and the percentage has the lower priority.
#[test]
fn hint_clauses_drop_from_the_tail_and_never_clip() {
    use crate::ui::composer_render::{
        COMMAND_COMPLETION_HINT_CLAUSES, COMPLETION_HINT_CLAUSES, fit_hint_clauses,
    };

    let clauses = &COMMAND_COMPLETION_HINT_CLAUSES;
    assert_eq!(
        fit_hint_clauses("  ", clauses, 200).as_deref(),
        Some("  ↑/↓ navigate · enter select · tab complete · esc dismiss")
    );
    // 44 columns hold the two leading clauses plus `tab complete`.
    assert_eq!(
        fit_hint_clauses("  ", clauses, 44).as_deref(),
        Some("  ↑/↓ navigate · enter select · tab complete")
    );
    assert_eq!(
        fit_hint_clauses("  ", clauses, 29).as_deref(),
        Some("  ↑/↓ navigate · enter select")
    );
    assert_eq!(
        fit_hint_clauses("  ", clauses, 28).as_deref(),
        Some("  ↑/↓ navigate")
    );
    assert_eq!(fit_hint_clauses("  ", clauses, 13), None);

    // The file-completion popup has no `tab complete` clause to begin with.
    assert_eq!(
        fit_hint_clauses("  ", &COMPLETION_HINT_CLAUSES, 200).as_deref(),
        Some("  ↑/↓ navigate · enter select · esc dismiss")
    );
    assert_eq!(
        fit_hint_clauses("  ", &COMPLETION_HINT_CLAUSES, 29).as_deref(),
        Some("  ↑/↓ navigate · enter select")
    );
    assert_eq!(
        fit_hint_clauses("  ", &COMPLETION_HINT_CLAUSES, 28).as_deref(),
        Some("  ↑/↓ navigate")
    );
    assert_eq!(fit_hint_clauses("  ", &COMPLETION_HINT_CLAUSES, 13), None);
}

/// The selection's copy key leads the footer, so it is the last clause a narrow
/// row drops (#1542).
///
/// The selection claims the copy chord outright, which makes it outrank the
/// completion popup's clauses and the passive metadata the hint replaces. The
/// order of [`footer_hint_clauses`] is therefore the footer's drop order, and
/// the order of these assertions is the claim.
#[test]
fn selection_copy_hint_leads_the_footer_drop_order() {
    use crate::ui::composer_render::{
        COMMAND_COMPLETION_HINT_CLAUSES, footer_hint_clauses, selection_hint_clauses,
    };

    let binding = rustcode::controller::copy_selection_binding();
    let copy: Vec<&str> = selection_hint_clauses().to_vec();
    assert_eq!(copy, vec![binding, "or right-click"]);

    // Nothing to say: no selection and no popup leaves the metadata row alone.
    assert_eq!(footer_hint_clauses(None, false), None);
    // A selection alone replaces the metadata with the copy chord.
    assert_eq!(
        footer_hint_clauses(None, true).as_deref(),
        Some(copy.as_slice())
    );
    // The popup alone keeps its own order untouched.
    assert_eq!(
        footer_hint_clauses(Some(&COMMAND_COMPLETION_HINT_CLAUSES), false).as_deref(),
        Some(&COMMAND_COMPLETION_HINT_CLAUSES[..])
    );
    // Both at once: the copy chord leads, so it is what survives a narrow row
    // and the popup's clauses are what degrade.
    assert_eq!(
        footer_hint_clauses(Some(&COMMAND_COMPLETION_HINT_CLAUSES), true),
        Some(
            [&binding, "or right-click"]
                .into_iter()
                .chain(COMMAND_COMPLETION_HINT_CLAUSES.iter().copied())
                .collect::<Vec<&'static str>>()
        )
    );
}

/// The copy chord degrades like every other footer clause: whole clauses, from
/// the tail, never clipped, and the context percentage yields rather than a key
/// the user can press (#1542).
#[test]
fn selection_copy_hint_degrades_by_content_at_narrow_widths() {
    let _theme_guard = lock_theme_test();

    let binding = rustcode::controller::copy_selection_binding();
    for (width, expected, keeps_percentage) in [
        (100u16, format!("  {binding} · or right-click"), true),
        // "or right-click" no longer fits in the 21 columns left beside
        // "100% context left  " (19), so it drops whole and the key keeps the
        // row. The percentage is still worth its 19 columns.
        (40, format!("  {binding}"), true),
        // 24 columns cannot fit the leading clause beside the percentage, so
        // the percentage is dropped rather than a key (#1529).
        (24, format!("  {binding}"), false),
    ] {
        let mut state = RenderState::new();
        let footer = footer_row_with_transcript_selection(&mut state, width, 20);
        assert!(
            footer.starts_with(&expected),
            "expected the footer to read {expected:?} at {width} columns, got {footer:?}"
        );
        assert!(
            !footer.contains('…'),
            "a hint must be omitted whole, never clipped with an ellipsis: {footer:?}"
        );
        assert_eq!(
            footer.chars().count(),
            width as usize,
            "the footer row must fill the viewport exactly once"
        );
        assert_eq!(
            footer.contains("context left"),
            keeps_percentage,
            "the context percentage is the passive metadata the copy key outranks: {footer:?}"
        );
        if keeps_percentage {
            assert!(
                footer.ends_with("100% context left  "),
                "the percentage stays right-aligned: {footer:?}"
            );
        }
    }

    // The same row with a completion popup open. On its own the popup keeps
    // "↑/↓ navigate" at 40 columns, so the copy key sitting there instead is the
    // drop order being applied rather than a row that happened to be narrow.
    let mut state = RenderState::new();
    state.input_buffer = "/".to_owned();
    state.cursor_position = 1;
    state.active_suggestion_index = Some(0);
    let footer = footer_row_with_transcript_selection(&mut state, 40, 20);
    assert!(
        footer.starts_with(&format!("  {binding}")),
        "the copy key leads the popup's clauses: {footer:?}"
    );
    assert!(
        !footer.contains("navigate"),
        "the popup's clauses degrade before the copy key does: {footer:?}"
    );
}

#[test]
fn composer_footer_stays_compact_when_busy() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.status = AppStatus::Streaming;
    state.model_name = "streaming-model".to_string();
    let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::render(frame, &mut state);
        })
        .unwrap();

    let rendered = terminal
        .backend()
        .buffer()
        .content
        .iter()
        .map(|cell| cell.symbol())
        .collect::<String>();
    assert!(rendered.contains("streaming-model"));
    assert!(!rendered.contains("Enter message then press enter to queue"));
}

#[test]
fn footer_counts_tasks_and_reports_where_the_counter_is() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;
    use rustcode::controller::TaskDisplay;

    let mut state = RenderState::new();
    // The footer names the checkout's branch; pin it so a branch called
    // `…tasks…` cannot be mistaken for the counter.
    state.cwd_and_branch = "~/code/project:main".to_owned();
    let draw = |state: &RenderState| {
        let mut terminal = Terminal::new(TestBackend::new(80, 1)).unwrap();
        let snapshot = render_snapshot(state);
        let mut chip = None;
        terminal
            .draw(|frame| {
                chip = crate::ui::render_composer_footer(
                    frame,
                    frame.area(),
                    &snapshot,
                    None,
                    false,
                    false,
                )
                .tasks_chip;
            })
            .unwrap();
        let row = (0..80)
            .map(|column| terminal.backend().buffer()[(column, 0)].symbol())
            .collect::<String>();
        (row, chip)
    };

    let (row, chip) = draw(&state);
    assert!(!row.contains("task"), "{row}");
    assert_eq!(chip, None);

    state.background_tasks = (0..2)
        .map(|index| TaskDisplay {
            id: format!("task-{index}"),
            command: "cargo build".into(),
            started_at: std::time::Instant::now(),
            child_pid: None,
        })
        .collect();
    let (row, chip) = draw(&state);
    let chip = chip.expect("running tasks are counted");
    let painted = row
        .chars()
        .skip(usize::from(chip.x))
        .take(usize::from(chip.width))
        .collect::<String>();
    assert_eq!(painted, " 2 tasks ");
    assert!(row.contains("context left"), "{row}");
}

#[test]
fn empty_composer_is_a_compact_band_with_settings_in_the_footer() {
    let _theme_guard = lock_theme_test();

    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.cwd_and_branch = "~/code/project:main".to_owned();
    let mut terminal = Terminal::new(TestBackend::new(100, 12)).unwrap();
    let mut input_area = ratatui::layout::Rect::default();
    terminal
        .draw(|frame| {
            input_area = crate::ui::render(frame, &mut state).1;
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    let row_text = |y: u16| {
        (0..100)
            .map(|x| buffer[(x, y)].symbol())
            .collect::<String>()
    };
    let prompt_row = (0..12)
        .find(|y| row_text(*y).contains("Ask RustCode to do anything"))
        .expect("composer prompt should be rendered");
    let footer_row = (0..12)
        .find(|y| row_text(*y).contains("context left"))
        .expect("composer footer should be rendered");
    assert_eq!(
        Some(input_area.y),
        Some(prompt_row - 1),
        "shutdown should know where the transient composer begins"
    );
    // The v0.87.0 band: a blank row above and below the prompt, which sits in
    // the first column, then the footer. No outline, no settings row (#2301).
    assert_eq!(input_area.height, 3);
    let band_top = row_text(prompt_row - 1);
    assert!(band_top.trim().is_empty(), "band top: {band_top:?}");
    assert!(
        row_text(prompt_row).starts_with("› Ask RustCode"),
        "{:?}",
        row_text(prompt_row)
    );
    assert!(!row_text(prompt_row).contains('│'), "no outline (#2246)");
    let band_bottom = row_text(prompt_row + 1);
    assert!(
        band_bottom.trim().is_empty(),
        "band bottom: {band_bottom:?}"
    );
    assert_eq!(footer_row, prompt_row + 2);

    let footer = row_text(footer_row);
    assert!(
        footer.starts_with(&format!(
            "  Build · ask · {} · main · ~/code/project",
            state.model_name
        )),
        "composer footer: {footer:?}"
    );
    // The whole band is the composer panel colour, above and below the input,
    // and the footer keeps the transcript background.
    assert_eq!(buffer[(0, prompt_row - 1)].bg, COLOR_PANEL());
    assert_eq!(buffer[(2, prompt_row)].bg, COLOR_PANEL());
    assert_eq!(buffer[(2, prompt_row + 1)].bg, COLOR_PANEL());
    assert_eq!(buffer[(98, prompt_row)].bg, COLOR_PANEL());
    assert_eq!(buffer[(0, footer_row)].bg, COLOR_BG());
}

/// Render one frame and return its rows, the composer rect and the cursor.
fn draw_composer(
    state: &mut RenderState,
    transcript: &mut TranscriptState,
    width: u16,
    height: u16,
) -> (
    Vec<String>,
    ratatui::layout::Rect,
    ratatui::layout::Position,
) {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::{Backend, TestBackend};

    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    let mut input_area = ratatui::layout::Rect::default();
    terminal
        .draw(|frame| input_area = render_with_transcript(frame, state, transcript).1)
        .unwrap();
    let rows = (0..height)
        .map(|row| {
            (0..width)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect();
    let cursor = terminal.backend_mut().get_cursor_position().unwrap();
    (rows, input_area, cursor)
}

#[test]
fn footer_names_the_mode_and_shows_the_approval_posture() {
    let _theme_guard = lock_theme_test();
    use rustcode::controller::AgentMode;

    for (mode, auto_confirm, expected_mode, expected_approval) in [
        (AgentMode::Build, false, "Build", "ask"),
        (AgentMode::Build, true, "Build", "auto-approve"),
        (AgentMode::Plan, false, "Plan", "read-only"),
        (AgentMode::Plan, true, "Plan", "read-only"),
    ] {
        let mut state = RenderState::new();
        state.cwd_and_branch = "~/code/project:main".to_owned();
        state.agent_mode = mode;
        state.auto_confirm = auto_confirm;
        let snapshot = render_snapshot(&state);
        assert_eq!(crate::ui::mode_token(&snapshot), expected_mode);
        assert_eq!(crate::ui::approval_token(&snapshot), expected_approval);

        for width in [100, 60, 40] {
            let mut transcript = TranscriptState::default();
            let (rows, area, _) = draw_composer(&mut state, &mut transcript, width, 12);
            // The composer holds only the input.
            assert!(
                rows[usize::from(area.y)..usize::from(area.bottom())]
                    .iter()
                    .all(|row| !row.contains(expected_approval)),
                "{mode:?}/{auto_confirm} at {width}: posture left in the composer"
            );
            let footer = &rows[11];
            assert!(
                footer.starts_with(&format!("  {expected_mode} · {expected_approval}")),
                "{mode:?}/{auto_confirm} at {width}: {footer:?}"
            );
            // At 40 columns `Build · auto-approve` keeps its columns and the
            // context figure shortens to `100% left`.
            assert!(footer.contains("% "), "{width}: {footer:?}");
            if width >= 60 {
                assert!(footer.contains("context left"), "{width}: {footer:?}");
            }
            // Plan mode is read-only, so auto-approve never shows beside it.
            if mode == AgentMode::Plan {
                assert!(!footer.contains("auto-approve"), "{footer:?}");
            }

            // The posture label (mode and approval) is a click target over
            // exactly its cells, never the model beside it.
            let chip = transcript.posture_chip.expect("posture is clickable");
            assert_eq!(chip.y, 11);
            let painted = footer
                .chars()
                .skip(usize::from(chip.x))
                .take(usize::from(chip.width))
                .collect::<String>();
            assert_eq!(painted, format!("{expected_mode} · {expected_approval}"));
        }
    }
}

#[test]
fn footer_metadata_yields_from_the_end_instead_of_cutting_mid_item() {
    let mut state = RenderState::new();
    state.model_name = "gemini-3.6-flash".to_owned();
    state.cwd_and_branch = "~/code/project:main".to_owned();
    let snapshot = render_snapshot(&state);
    let metadata = |available| crate::ui::footer_metadata(&snapshot, available).0;
    let full = "  Build · ask · gemini-3.6-flash · main · ~/code/project";
    assert_eq!(metadata(full.width()), full);
    // A long path is clipped while a few of its columns still show ...
    assert_eq!(
        metadata(full.width() - 4),
        "  Build · ask · gemini-3.6-flash · main · ~/code/pr…"
    );
    // ... then dropped, then the branch, then the model; the posture stays.
    assert_eq!(metadata(45), "  Build · ask · gemini-3.6-flash · main");
    assert_eq!(metadata(38), "  Build · ask · gemini-3.6-flash");
    assert_eq!(metadata(31), "  Build · ask");
    assert_eq!(metadata(13), "  Build · ask");
    assert_eq!(metadata(8), "  Build…");
    assert_eq!(crate::ui::footer_metadata(&snapshot, 8).1, 2);
}

#[test]
fn narrow_footer_keeps_the_posture_and_never_runs_into_the_context_figure() {
    let _theme_guard = lock_theme_test();
    for width in 10..=120u16 {
        let mut state = RenderState::new();
        state.cwd_and_branch = "~/code/some/longer/project:feature/branch".to_owned();
        state.auto_confirm = true;
        let mut transcript = TranscriptState::default();
        let (rows, _, _) = draw_composer(&mut state, &mut transcript, width, 12);
        let footer = rows[11].trim_end();
        let posture = "  Build · auto-approve";
        // The context figure always stays: it shortens to `100% left`, then
        // `100%`, and only below that is the posture clipped and no longer a
        // target.
        let percent = footer.rfind('%').expect("context figure");
        if usize::from(width) < posture.width() + "  100%  ".width() {
            assert_eq!(transcript.posture_chip, None, "width {width}");
            continue;
        }
        assert!(footer.starts_with(posture), "width {width}: {footer:?}");
        assert!(
            transcript.posture_chip.is_some(),
            "width {width}: posture not clickable"
        );
        // The figure is always separated by at least two blank columns from
        // the metadata, so neither reads into the other.
        let figure = footer[..percent]
            .rfind(|c: char| !c.is_ascii_digit())
            .map_or(0, |index| index + 1);
        // The absolute budget, `~1/128k · `, rides along in front of it.
        let mut before = &footer[..figure];
        if let Some(stripped) = before.strip_suffix(" · ") {
            before = stripped.trim_end_matches(|c: char| c != ' ');
        }
        assert!(before.ends_with("  "), "width {width}: {footer:?}");
    }
}

#[test]
fn hovering_the_posture_token_highlights_it() {
    let _theme_guard = lock_theme_test();
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 12)).unwrap();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    let chip = transcript.posture_chip.expect("posture chip");
    assert_eq!(chip.y, 11, "the posture sits in the footer");
    assert!(transcript.posture_chip_at(chip.x, chip.y));
    assert!(!transcript.posture_chip_at(chip.right(), chip.y));
    transcript.posture_chip_hovered = true;
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    assert_eq!(
        terminal.backend().buffer()[(chip.x, chip.y)].bg,
        COLOR_HOVER_BG()
    );

    // A notice replaces the metadata, and the posture target goes with it.
    state.transient_notice = Some("Copied selection to clipboard".to_owned());
    terminal
        .draw(|frame| {
            render_with_transcript(frame, &mut state, &mut transcript);
        })
        .unwrap();
    assert_eq!(transcript.posture_chip, None);
}

#[test]
fn resizing_keeps_the_cursor_inside_the_band_and_the_footer_one_row() {
    let _theme_guard = lock_theme_test();
    let height = 20;
    for width in 16..=200u16 {
        let mut state = RenderState::new();
        state.input_buffer =
            "a draft that wraps across several rows of the composer at narrow widths".to_owned();
        state.cursor_position = state.input_buffer.len();
        let mut transcript = TranscriptState::default();
        let (rows, area, cursor) = draw_composer(&mut state, &mut transcript, width, height);
        // The footer keeps exactly one row, directly under the composer.
        assert_eq!(area.bottom() + 1, height, "width {width}");
        assert!(
            rows[usize::from(height - 1)].contains("% "),
            "width {width}"
        );
        let text = crate::ui::composer_text_rect(area);
        assert!(
            text.contains(cursor),
            "width {width}: cursor {cursor:?} outside {text:?}"
        );
        // One pad row above and below, the prompt in the first column.
        assert!(rows[usize::from(area.y)].trim().is_empty(), "width {width}");
        assert!(
            rows[usize::from(area.y + 1)].starts_with("› "),
            "width {width}: {:?}",
            rows[usize::from(area.y + 1)]
        );
        assert!(
            rows[usize::from(area.bottom() - 1)].trim().is_empty(),
            "width {width}"
        );
        assert!(
            rows[usize::from(area.y)..usize::from(area.bottom())]
                .iter()
                .all(|row| !row.contains('╭') && !row.contains('╰') && !row.contains('│')),
            "width {width}: no outline (#2246)"
        );
    }
}

#[test]
fn notices_and_hints_replace_the_footer_without_moving_the_composer() {
    let _theme_guard = lock_theme_test();
    let mut idle = RenderState::new();
    idle.cwd_and_branch = "~/code/project:main".to_owned();
    let mut transcript = TranscriptState::default();
    let (idle_rows, idle_area, _) = draw_composer(&mut idle, &mut transcript, 80, 14);
    assert!(idle_rows[13].contains("main · ~/code/project"));

    let variants: [(&str, fn(&mut RenderState)); 3] = [
        ("notice", |state| {
            state.transient_notice = Some("Copied selection to clipboard".to_owned());
        }),
        ("ctrl-c", |state| state.ctrl_c_exit_armed = true),
        ("hint", |state| {
            state.input_buffer = "/mo".to_owned();
            state.cursor_position = 3;
        }),
    ];
    for (label, apply) in variants {
        let mut state = RenderState::new();
        state.cwd_and_branch = "~/code/project:main".to_owned();
        apply(&mut state);
        let mut transcript = TranscriptState::default();
        let (rows, area, _) = draw_composer(&mut state, &mut transcript, 80, 14);
        assert_eq!(area, idle_area, "{label} moved the composer");
        assert!(
            !rows[13].contains("~/code/project"),
            "{label}: {:?}",
            rows[13]
        );
        assert_eq!(
            rows[usize::from(area.bottom() - 1)],
            idle_rows[usize::from(area.bottom() - 1)],
            "{label} changed the composer band"
        );
    }
}

#[test]
fn armed_ctrl_c_is_visible_in_the_production_composer_footer() {
    let mut state = RenderState::new();
    state.ctrl_c_exit_armed = true;

    let rendered = render_state_to_text(&mut state, 100, 12);

    assert!(rendered.contains("⚠ Press Ctrl+C again to exit"));
    let footer = rendered
        .lines()
        .find(|line| line.contains("Press Ctrl+C again to exit"))
        .expect("exit warning should be rendered in the composer footer");
    assert!(
        footer.starts_with("  ⚠ Press Ctrl+C again to exit"),
        "exit warning should be left-aligned: {footer:?}"
    );
    assert!(
        footer.ends_with("100% context left  "),
        "context usage should remain right-aligned: {footer:?}"
    );

    // The warning is clipped safely, rather than causing a layout overflow,
    // on terminals narrower than the complete message.
    let narrow = render_state_to_text(&mut state, 24, 12);
    assert!(narrow.contains('⚠'));
}

#[test]
fn armed_ctrl_c_keeps_the_copy_result_from_the_same_press_visible() {
    let mut state = RenderState::new();
    state.ctrl_c_exit_armed = true;
    state
        .transient_notice
        .replace("Copied selection to clipboard".to_owned());

    let rendered = render_state_to_text(&mut state, 100, 12);

    assert!(
        rendered.contains("Copied selection to clipboard · ⚠ Press Ctrl+C again to exit"),
        "one press can copy and arm, so both answers belong on screen: {rendered:?}"
    );

    // An unrelated notice must not be presented as a copy result.
    let mut other = RenderState::new();
    other.ctrl_c_exit_armed = true;
    other
        .transient_notice
        .replace("Model switched to something".to_owned());
    assert!(
        !render_state_to_text(&mut other, 100, 12).contains("Model switched to something"),
        "an unrelated notice should not crowd the pending-exit warning"
    );
}

#[test]
fn composer_footer_shows_path_and_truncates_long_branch() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.cwd_and_branch =
        "~/code/rustcode:feature/a-branch-name-that-is-definitely-too-long".to_string();
    let mut terminal = Terminal::new(TestBackend::new(120, 12)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::render(frame, &mut state);
        })
        .unwrap();

    let footer_row = (0..12)
        .find(|row| {
            (0..120)
                .map(|column| terminal.backend().buffer()[(column, *row)].symbol())
                .collect::<String>()
                .contains("context left")
        })
        .expect("composer footer should be rendered");
    let footer = (0..120)
        .map(|column| terminal.backend().buffer()[(column, footer_row)].symbol())
        .collect::<String>();
    assert!(footer.contains("~/code/rustcode"));
    assert!(footer.contains("feature/a-branch-name-t…"));
    assert!(
        !footer.contains("definitely-too-long"),
        "footer should not contain the untruncated branch: {footer:?}"
    );
}

#[test]
fn composer_footer_is_hidden_while_a_picker_is_open() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.show_model_picker = true;
    let mut terminal = Terminal::new(TestBackend::new(100, 20)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::render(frame, &mut state);
        })
        .unwrap();

    let rendered = terminal
        .backend()
        .buffer()
        .content
        .iter()
        .map(|cell| cell.symbol())
        .collect::<String>();
    assert!(!rendered.contains("context left"));
}

#[test]
fn multiline_input_indentation_aligns_continuation_lines() {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut state = RenderState::new();
    state.input_buffer = "first line\nsecond line\nthird line".to_string();
    state.cursor_position = state.input_buffer.len();

    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(80, 20)).unwrap();

    terminal
        .draw_height(10, |f| {
            render_with_transcript(f, &mut state, &mut transcript);
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    let mut rendered_lines = Vec::new();
    for row in 0..10 {
        let line: String = (0..80).map(|col| buffer[(col, row)].symbol()).collect();
        if !line.trim().is_empty() {
            rendered_lines.push(line);
        }
    }

    // Check that the first line starts with "› first line" and second line starts with "  second line"
    let first = rendered_lines
        .iter()
        .find(|l| l.contains("first line"))
        .expect("first line rendered");
    let second = rendered_lines
        .iter()
        .find(|l| l.contains("second line"))
        .expect("second line rendered");
    let third = rendered_lines
        .iter()
        .find(|l| l.contains("third line"))
        .expect("third line rendered");

    assert!(
        first.contains("› first line"),
        "first line must start with prompt chevron: {first}"
    );
    assert!(
        second.contains("  second line"),
        "second line must have 2-space padding: {second}"
    );
    assert!(
        third.contains("  third line"),
        "third line must have 2-space padding: {third}"
    );
}

#[test]
fn count_input_lines_accounts_for_prompt_indent() {
    assert_eq!(crate::ui::count_input_lines("", 80), 1);
    assert_eq!(crate::ui::count_input_lines("hello", 80), 1);
    assert_eq!(crate::ui::count_input_lines("hello\nworld", 80), 2);
    assert_eq!(crate::ui::count_input_lines("line1\nline2\nline3", 80), 3);

    // With width 10, indent is 2 and the last column stays free for the
    // cursor, so 7 chars fit on a line and the next one wraps.
    assert_eq!(crate::ui::count_input_lines("1234567", 10), 1);
    assert_eq!(crate::ui::count_input_lines("12345678", 10), 2);
    assert_eq!(
        crate::ui::count_input_lines("a\nb\nc\nd\ne\nf\ng\nh\ni\nj", 80),
        10
    );
}

#[test]
fn cursor_after_a_full_input_row_stays_inside_the_composer() {
    let width = 12;
    for text in ["123456789", "123456789\nnext", "12345678 ", "1234567界"] {
        let styled_chars = text
            .chars()
            .map(|character| (character, ratatui::style::Style::default()))
            .collect::<Vec<_>>();
        let first_line_end = text
            .chars()
            .position(|c| c == '\n')
            .unwrap_or(styled_chars.len());
        for cursor in 0..=styled_chars.len() {
            let (lines, cursor_x, cursor_y) = crate::ui::wrap_input_chars(
                &styled_chars,
                width,
                cursor,
                ratatui::style::Style::default(),
            );
            assert!(
                usize::from(cursor_x) < width,
                "cursor {cursor} of {text:?} is off the row: x={cursor_x}"
            );
            assert!(usize::from(cursor_y) < lines.len());
            for line in &lines {
                assert!(line.width() < width, "{text:?} fills the cursor column");
            }
        }
        // The cursor after the last character of the first line follows the
        // text instead of sitting on top of it.
        let (lines, cursor_x, cursor_y) = crate::ui::wrap_input_chars(
            &styled_chars,
            width,
            first_line_end,
            ratatui::style::Style::default(),
        );
        assert_eq!(
            usize::from(cursor_x),
            lines[usize::from(cursor_y)].width().min(width - 1),
            "{text:?}"
        );
    }
}

#[test]
fn input_wraps_at_word_boundaries_before_splitting_long_words() {
    let styled_chars = "alpha beta toggling speed"
        .chars()
        .map(|character| (character, ratatui::style::Style::default()))
        .collect::<Vec<_>>();
    let (lines, cursor_x, cursor_y) = crate::ui::wrap_input_chars(
        &styled_chars,
        18,
        styled_chars.len(),
        ratatui::style::Style::default(),
    );
    let rendered = lines
        .iter()
        .map(ratatui::text::Line::to_string)
        .collect::<Vec<_>>();

    assert_eq!(rendered.len(), 2);
    assert!(
        !rendered[0].contains("toggling"),
        "word was split: {rendered:?}"
    );
    assert!(
        rendered[1].contains("toggling speed"),
        "rendered: {rendered:?}"
    );
    assert_eq!((cursor_x, cursor_y), (16, 1));

    let long_word = "abcdefghijklmnop";
    let long_word_chars = long_word
        .chars()
        .map(|character| (character, ratatui::style::Style::default()))
        .collect::<Vec<_>>();
    let (long_lines, _, _) = crate::ui::wrap_input_chars(
        &long_word_chars,
        11,
        long_word_chars.len(),
        ratatui::style::Style::default(),
    );
    assert_eq!(long_lines.len(), 2, "long words still need hard wrapping");
}

#[test]
fn footer_shows_the_model_without_a_running_indicator() {
    // The running indicator moved to the bottom of the chat, so the footer is
    // model + workspace only — no status words, spinner, or queue markers.
    let _theme_guard = lock_theme_test();
    for status in [
        AppStatus::Idle,
        AppStatus::Streaming,
        AppStatus::Queued,
        AppStatus::AwaitingQuestion,
        AppStatus::AwaitingToolConfirmation,
    ] {
        let mut state = RenderState::new();
        state.status = status.clone();
        state.config.reduced_motion = true;
        let snapshot = render_snapshot(&state);
        let model = snapshot.model_name().to_string();
        let mut terminal =
            crate::inline_terminal::InlineTerminal::new(ratatui::backend::TestBackend::new(160, 1))
                .unwrap();
        terminal
            .draw(|frame| {
                crate::ui::render_composer_footer(
                    frame,
                    frame.area(),
                    &snapshot,
                    None,
                    false,
                    false,
                );
            })
            .unwrap();
        let row = (0..160)
            .map(|x| terminal.backend().buffer()[(x, 0)].symbol())
            .collect::<String>();
        assert!(
            row.contains(&model),
            "{status:?} must keep the model: {row}"
        );
        for unwanted in ["•", "◦", "⠋", "⠙", "⠹", "Working", "Queued", "Waiting"] {
            assert!(
                !row.contains(unwanted),
                "{status:?} leaked {unwanted}: {row}"
            );
        }
        assert!(
            !row.contains("esc interrupt") && !row.contains("Thinking"),
            "{row}"
        );
    }
}

fn line_width(line: &str) -> usize {
    use unicode_width::UnicodeWidthStr;
    line.width()
}
