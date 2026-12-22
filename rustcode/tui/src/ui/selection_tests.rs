use super::*;
use crate::ui::WHEEL_SCROLL_LINES;
use crossterm::event::KeyModifiers;
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use terminal_agent::controller::{ChatMessage, RenderState};

struct CountingAllocator;

static ALLOCATIONS: AtomicUsize = AtomicUsize::new(0);
static ALLOCATED_BYTES: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static TEST_ALLOCATOR: CountingAllocator = CountingAllocator;

// SAFETY: every allocation is delegated unchanged to the system allocator.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        ALLOCATED_BYTES.fetch_add(layout.size(), Ordering::Relaxed);
        // SAFETY: the system allocator accepts the caller's layout.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: this pointer and layout came from the delegated system allocator.
        unsafe { System.dealloc(ptr, layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        ALLOCATIONS.fetch_add(1, Ordering::Relaxed);
        ALLOCATED_BYTES.fetch_add(new_size, Ordering::Relaxed);
        // SAFETY: this pointer and layout came from the delegated system allocator.
        unsafe { System.realloc(ptr, layout, new_size) }
    }
}

fn rendered_transcript(
    state: &RenderState,
    transcript: &mut super::super::history_cell::TranscriptState,
) -> Buffer {
    rendered_transcript_size(state, transcript, 32, 14)
}

fn rendered_transcript_size(
    state: &RenderState,
    transcript: &mut super::super::history_cell::TranscriptState,
    width: u16,
    height: u16,
) -> Buffer {
    use crate::inline_terminal::InlineTerminal;
    use ratatui::backend::TestBackend;

    let snapshot = super::super::render_snapshot::render_snapshot(state);
    let mut terminal = InlineTerminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            super::super::render_with_transcript_snapshot(frame, &snapshot, transcript);
        })
        .unwrap();
    terminal.backend().buffer().clone()
}

fn long_conversation() -> RenderState {
    let mut state = RenderState::new();
    let text = (0..40)
        .map(|row| format!("history row {row:02}"))
        .collect::<Vec<_>>()
        .join("\n\n");
    state.history.push(ChatMessage::new("assistant", text));
    state
}

#[test]
fn selected_history_projection_slices_rows_in_chronological_order() {
    let mut projection = SelectedHistoryProjection::new(4, 0, 42, 18);
    projection.append(
        Arc::new(vec![Line::from("newer row"), Line::from("newest row")]),
        2,
    );
    projection.append(
        Arc::new(vec![Line::from("oldest row"), Line::from("older row")]),
        0,
    );

    let text = |rows: Vec<Line<'static>>| rows.iter().map(ToString::to_string).collect::<Vec<_>>();
    assert_eq!(
        text(projection.rows_from_tail_range(0, 4)),
        ["oldest row", "older row", "newer row", "newest row"]
    );
    assert_eq!(text(projection.rows_from_tail_range(0, 1)), ["newest row"]);
    assert_eq!(
        text(projection.rows_from_tail_range(1, 3)),
        ["older row", "newer row"]
    );
    assert_eq!(projection.rows_from_tail_range(4, 8).len(), 0);
}

#[test]
fn selected_projection_matches_unselected_view_with_tool_groups_and_welcome() {
    let _theme_guard = crate::ui::tests::THEME_TEST_LOCK
        .lock()
        .expect("theme test lock");
    let mut state = RenderState::new();
    for index in 0..24 {
        state.history.push(ChatMessage::new(
            if index % 2 == 0 { "user" } else { "assistant" },
            format!("history entry {index:02}"),
        ));
        if index == 11 {
            state
                .history
                .push(ChatMessage::new("tool", "first grouped tool result"));
            state
                .history
                .push(ChatMessage::new("tool", "second grouped tool result"));
        }
    }

    let symbols = |buffer: &Buffer, width: u16, height: u16| {
        (0..height)
            .map(|y| {
                (0..width)
                    .map(|x| buffer[(x, y)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
    };
    for requested_scroll in [0, 8, 24, 10_000] {
        let mut unselected = super::super::history_cell::TranscriptState::default();
        unselected.scroll_up(requested_scroll);
        let expected = rendered_transcript_size(&state, &mut unselected, 42, 18);
        let scroll = unselected.scroll_rows();

        let mut selected = super::super::history_cell::TranscriptState::default();
        selected.scroll_up(requested_scroll);
        let _ = rendered_transcript_size(&state, &mut selected, 42, 18);
        let area = selected.selection.area;
        selected.selection.begin_with_snapshot(
            mouse(
                MouseEventKind::Down(MouseButton::Left),
                area.x + 2,
                area.y + 2,
            ),
            super::super::render_snapshot::render_snapshot(&state),
            selected.scroll_rows(),
        );
        let actual = rendered_transcript_size(&state, &mut selected, 42, 18);
        assert_eq!(
            symbols(&actual, 42, 18),
            symbols(&expected, 42, 18),
            "selection changed visible rows at scroll offset {scroll}"
        );
    }
}

fn mouse(kind: MouseEventKind, column: u16, row: u16) -> MouseEvent {
    MouseEvent {
        kind,
        column,
        row,
        modifiers: KeyModifiers::NONE,
    }
}

#[test]
fn refresh_view_without_selection_reuses_unchanged_frame() {
    let area = Rect::new(0, 0, 32, 10);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello world", Style::default());
    let mut selection = TranscriptSelection::default();
    let soft_wrap_before = vec![false; 10];
    selection.refresh_view(area, &buffer, &soft_wrap_before, 0);
    assert!(!selection.rows.is_empty());
    assert!(selection.rows_scanned);
    assert!(!selection.has_selection());
    let rows_len = selection.rows.len();
    selection.refresh_view(area, &buffer, &soft_wrap_before, 0);
    assert_eq!(selection.rows.len(), rows_len);
    assert!(selection.rows_scanned);
    buffer.set_string(0, 1, "second row", Style::default());
    selection.refresh_view(area, &buffer, &soft_wrap_before, 0);
    assert_eq!(selection.rows.len(), rows_len);
    assert!(selection.rows_scanned);
}

#[test]
fn double_click_selects_unicode_word_and_single_grapheme() {
    let area = Rect::new(0, 0, 24, 1);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "café 🙂 next", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false]);
    for _ in 0..2 {
        selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 2, 0));
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 2, 0));
    }
    assert_eq!(selection.selected_text().as_deref(), Some("café"));
    for _ in 0..2 {
        selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 5, 0));
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 5, 0));
    }
    assert_eq!(selection.selected_text().as_deref(), Some("🙂"));
}

#[test]
fn double_click_word_crosses_soft_wrap() {
    let area = Rect::new(0, 0, 6, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "caféin", Style::default());
    buffer.set_string(0, 1, "side", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, true]);
    for _ in 0..2 {
        selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 1, 1));
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 1, 1));
    }
    assert_eq!(selection.selected_text().as_deref(), Some("caféinside"));
}

#[test]
fn triple_click_selects_logical_line_across_soft_wrap() {
    let area = Rect::new(0, 0, 6, 3);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello ", Style::default());
    buffer.set_string(0, 1, "world", Style::default());
    buffer.set_string(0, 2, "other", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, true, false]);
    for _ in 0..3 {
        selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 1, 1));
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 1, 1));
    }
    assert_eq!(selection.selected_text().as_deref(), Some("hello world"));
}

#[test]
fn shift_click_extends_word_selection_in_reverse() {
    let area = Rect::new(0, 0, 20, 1);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "one two three", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false]);
    for _ in 0..2 {
        selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 5, 0));
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 5, 0));
    }
    let mut shifted = mouse(MouseEventKind::Down(MouseButton::Left), 1, 0);
    shifted.modifiers = KeyModifiers::SHIFT;
    selection.mouse(shifted);
    shifted.kind = MouseEventKind::Up(MouseButton::Left);
    selection.mouse(shifted);
    assert_eq!(selection.selected_text().as_deref(), Some("one two"));
}

#[test]
fn keyboard_range_selects_one_grapheme_and_reverses() {
    let area = Rect::new(0, 0, 8, 1);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "🙂ab", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false]);
    selection.begin_keyboard_with_snapshot(
        super::super::render_snapshot::render_snapshot(&RenderState::new()),
        0,
    );
    selection.keyboard_anchor = Some(CellPosition { row: 0, column: 0 });
    selection.keyboard_focus = selection.keyboard_anchor;
    selection.move_keyboard(KeyCode::Right);
    assert_eq!(selection.selected_text().as_deref(), Some("🙂"));
    selection.move_keyboard(KeyCode::Right);
    assert_eq!(selection.selected_text().as_deref(), Some("🙂a"));
    selection.move_keyboard(KeyCode::Left);
    assert_eq!(selection.selected_text().as_deref(), Some("🙂"));
    selection.move_keyboard(KeyCode::Left);
    assert!(!selection.has_selection());
}

#[test]
fn keyboard_mode_starts_at_top_left_of_visible_transcript() {
    let area = Rect::new(3, 2, 8, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(3, 2, "first", Style::default());
    buffer.set_string(3, 3, "last", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, false]);
    selection.begin_keyboard_with_snapshot(
        super::super::render_snapshot::render_snapshot(&RenderState::new()),
        0,
    );
    assert_eq!(
        selection.keyboard_anchor,
        Some(CellPosition { row: 0, column: 0 })
    );
    selection.move_keyboard(KeyCode::Right);
    assert_eq!(selection.selected_text().as_deref(), Some("f"));
}

#[test]
fn keyboard_range_copies_hard_newline_when_crossing_row_boundary() {
    let area = Rect::new(0, 0, 4, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "abc", Style::default());
    buffer.set_string(0, 1, "def", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, false]);
    selection.begin_keyboard_with_snapshot(
        super::super::render_snapshot::render_snapshot(&RenderState::new()),
        0,
    );
    selection.keyboard_anchor = Some(CellPosition { row: 0, column: 3 });
    selection.keyboard_focus = selection.keyboard_anchor;
    selection.move_keyboard(KeyCode::Right);
    assert_eq!(selection.selected_text().as_deref(), Some("\n"));
    selection.move_keyboard(KeyCode::Right);
    assert_eq!(selection.selected_text().as_deref(), Some("\nd"));
}

#[test]
fn keyboard_range_scrolls_and_captures_offscreen_row() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_keyboard_with_snapshot(
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.keyboard_anchor = Some(CellPosition { row: 0, column: 0 });
    transcript.selection.keyboard_focus = transcript.selection.keyboard_anchor;
    transcript.selection.move_keyboard(KeyCode::Up);
    assert!(transcript.step_selection_scroll());
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(transcript.selection.keyboard_focus.unwrap().row, -1);
    assert!(transcript.selection.selected_text().is_some());
    assert!(transcript.selection.captured.contains_key(&-1));
    assert!(area.height > 0);
}

#[test]
fn rapid_keyboard_moves_capture_each_offscreen_row() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    transcript.selection.begin_keyboard_with_snapshot(
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.keyboard_anchor = Some(CellPosition { row: 0, column: 0 });
    transcript.selection.keyboard_focus = transcript.selection.keyboard_anchor;
    transcript.selection.move_keyboard(KeyCode::Up);
    transcript.selection.move_keyboard(KeyCode::Up);
    assert!(transcript.step_selection_scroll());
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(transcript.selection.keyboard_focus.unwrap().row, -1);
    assert!(transcript.step_selection_scroll());
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(transcript.selection.keyboard_focus.unwrap().row, -2);
    assert!(transcript.selection.captured.contains_key(&-2));
}

#[test]
fn pinned_shift_click_drag_keeps_original_word_as_anchor() {
    let area = Rect::new(0, 0, 24, 1);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "one two three four", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false]);
    for _ in 0..2 {
        selection.begin_with_snapshot(
            mouse(MouseEventKind::Down(MouseButton::Left), 5, 0),
            super::super::render_snapshot::render_snapshot(&RenderState::new()),
            0,
        );
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 5, 0));
    }
    assert_eq!(selection.selected_text().as_deref(), Some("two"));
    let mut shifted = mouse(MouseEventKind::Down(MouseButton::Left), 1, 0);
    shifted.modifiers = KeyModifiers::SHIFT;
    selection.mouse(shifted);
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 9, 0));
    selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 9, 0));
    assert_eq!(selection.selected_text().as_deref(), Some("two three"));
}

#[test]
fn drag_selects_painted_unicode_and_keeps_highlight() {
    let area = Rect::new(2, 3, 8, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(2, 3, "é🙂 hi", Style::default());
    buffer.set_string(2, 4, "next", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, false]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 2, 3));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 4, 3));
    assert_eq!(
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 4, 3)),
        None
    );
    selection.highlight(&mut buffer);
    assert!(
        buffer
            .cell((2, 3))
            .unwrap()
            .modifier
            .contains(Modifier::REVERSED)
    );
    assert_eq!(selection.selected_text().as_deref(), Some("é🙂"));
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 2, 3));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 7, 3));
    assert_eq!(selection.selected_text().as_deref(), Some("é🙂 hi"));
}

#[test]
fn selection_survives_same_frame_and_clears_on_content_change() {
    let area = Rect::new(0, 0, 8, 1);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 3, 0));
    selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 3, 0));
    selection.refresh(area, &buffer, &[false]);
    assert_eq!(selection.selected_text().as_deref(), Some("hell"));
    buffer.set_string(0, 0, "other", Style::default());
    selection.refresh(area, &buffer, &[false]);
    assert!(!selection.has_selection());
}

#[test]
fn copy_joins_soft_wrapped_rows_but_keeps_hard_newlines() {
    let area = Rect::new(0, 0, 5, 3);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello", Style::default());
    buffer.set_string(0, 1, "world", Style::default());
    buffer.set_string(0, 2, "again", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, true, false]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 4, 2));
    assert_eq!(
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 4, 2)),
        None
    );
    assert_eq!(
        selection.selected_text().as_deref(),
        Some("helloworld\nagain")
    );
}

#[test]
fn copy_keeps_the_space_that_joins_a_soft_wrapped_line() {
    let area = Rect::new(0, 0, 6, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello ", Style::default());
    buffer.set_string(0, 1, "world", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, true]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 5, 1));
    selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 5, 1));
    assert_eq!(selection.selected_text().as_deref(), Some("hello world"));
}

#[test]
fn keyboard_copy_keeps_the_space_that_joins_a_soft_wrapped_line() {
    let area = Rect::new(0, 0, 6, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello ", Style::default());
    buffer.set_string(0, 1, "world", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, true]);
    selection.begin_keyboard_with_snapshot(
        super::super::render_snapshot::render_snapshot(&RenderState::new()),
        0,
    );
    for _ in 0..11 {
        selection.move_keyboard(KeyCode::Right);
    }
    assert_eq!(
        selection.keyboard_focus,
        Some(CellPosition { row: 1, column: 5 })
    );
    assert_eq!(selection.selected_text().as_deref(), Some("hello world"));
}

#[test]
fn copy_drops_terminal_padding_but_keeps_leading_indentation() {
    let area = Rect::new(0, 0, 10, 3);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "  indented", Style::default());
    buffer.set_string(0, 1, "tail", Style::default());
    buffer.set_string(0, 2, "", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, false, false]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 9, 2));
    selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 9, 2));
    assert_eq!(
        selection.selected_text().as_deref(),
        Some("  indented\ntail")
    );
}

#[test]
fn copy_round_trips_a_code_block_and_an_ascii_table() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
            "assistant",
            "Prose line that wraps past the edge of the narrow viewport.\n\n\
             ```\nfn main() {\n    let x = 1;\n}\n```\n\n\
             ```\n+------+------+\n| name | value |\n+------+------+\n| a    | 1    |\n+------+------+\n```",
        ));
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript_size(&state, &mut transcript, 40, 20);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x, area.y + 1),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 20,
        area.bottom() - 1,
    ));
    let copied = transcript.selection.selected_text().unwrap();
    assert_eq!(
        copied,
        "• Prose line that wraps past the edge\n  \
             of the narrow viewport.\n\n  \
             fn main() {\n      let x = 1;\n  }\n\n  \
             +------+------+\n  | name | value |\n  +------+------+\n  \
             | a    | 1    |\n  +------+------+"
    );
    for line in copied.lines() {
        assert_eq!(line, line.trim_end(), "trailing padding in {line:?}");
    }
}

#[test]
fn highlight_stops_where_the_copy_stops() {
    let area = Rect::new(0, 0, 8, 3);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello", Style::default());
    buffer.set_string(0, 1, "world", Style::default());
    buffer.set_string(0, 2, "again", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, false, false]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 2, 2));
    selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 2, 2));
    assert_eq!(
        selection.selected_text().as_deref(),
        Some("hello\nworld\naga")
    );
    selection.highlight(&mut buffer);
    let highlighted = |y: u16| {
        (0..8u16)
            .filter(|x| {
                buffer
                    .cell((*x, y))
                    .is_some_and(|cell| cell.modifier.contains(Modifier::REVERSED))
            })
            .count()
    };
    assert_eq!((highlighted(0), highlighted(1), highlighted(2)), (5, 5, 3));
}

#[test]
fn highlight_keeps_covering_a_soft_wrapped_row() {
    let area = Rect::new(0, 0, 6, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello ", Style::default());
    buffer.set_string(0, 1, "world", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false, true]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 4, 1));
    selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 4, 1));
    assert_eq!(selection.selected_text().as_deref(), Some("hello world"));
    selection.highlight(&mut buffer);
    assert!((0..6u16).all(|x| {
        buffer
            .cell((x, 0))
            .is_some_and(|cell| cell.modifier.contains(Modifier::REVERSED))
    }));
}

#[test]
fn left_release_does_not_copy_while_right_click_does() {
    let area = Rect::new(0, 0, 8, 1);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "hello", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false]);
    selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    selection.mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 3, 0));
    assert_eq!(
        selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 3, 0)),
        None
    );
    assert_eq!(selection.selected_text().as_deref(), Some("hell"));
    assert_eq!(
        selection.mouse(mouse(MouseEventKind::Down(MouseButton::Right), 1, 0)),
        Some("hell".to_owned())
    );
    assert_eq!(selection.selected_text().as_deref(), Some("hell"));
}

#[test]
fn double_click_release_keeps_word_without_copying() {
    let area = Rect::new(0, 0, 20, 1);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "one two three", Style::default());
    let mut selection = TranscriptSelection::default();
    selection.refresh(area, &buffer, &[false]);
    for _ in 0..2 {
        selection.mouse(mouse(MouseEventKind::Down(MouseButton::Left), 5, 0));
        assert_eq!(
            selection.mouse(mouse(MouseEventKind::Up(MouseButton::Left), 5, 0)),
            None
        );
    }
    assert_eq!(selection.selected_text().as_deref(), Some("two"));
}

#[test]
fn scrolling_preserves_selected_text() {
    let area = Rect::new(0, 0, 8, 2);
    let mut buffer = Buffer::empty(area);
    buffer.set_string(0, 0, "first", Style::default());
    buffer.set_string(0, 1, "second", Style::default());
    let mut transcript = super::super::history_cell::TranscriptState::default();
    transcript.selection.refresh(area, &buffer, &[false, false]);
    transcript
        .selection
        .mouse(mouse(MouseEventKind::Down(MouseButton::Left), 0, 0));
    transcript
        .selection
        .mouse(mouse(MouseEventKind::Drag(MouseButton::Left), 2, 1));
    transcript
        .selection
        .mouse(mouse(MouseEventKind::Up(MouseButton::Left), 2, 1));
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some("first\nsec")
    );

    transcript.scroll_up(1);
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some("first\nsec")
    );
    transcript.scroll_down(1);
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some("first\nsec")
    );
}

#[test]
fn edge_drag_selects_offscreen_rows_and_wheel_pauses_auto_scroll() {
    let mut state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    assert!(area.height >= 3);
    let down = mouse(
        MouseEventKind::Down(MouseButton::Left),
        area.x + 2,
        area.bottom() - 1,
    );
    transcript.selection.begin_with_snapshot(
        down,
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    assert!(transcript.selection.captured.len() <= area.height as usize);
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let before = transcript.selection.selected_text().unwrap();
    assert_eq!(transcript.selection.edge_scroll_direction(0), Some(-1));

    transcript.selection.mark_edge_attempt(-1, 0);
    transcript.scroll_up(1);
    let _ = rendered_transcript(&state, &mut transcript);
    let after = transcript.selection.selected_text().unwrap();
    assert!(
        after.len() > before.len(),
        "before={before:?}, after={after:?}"
    );
    assert!(transcript.selection.captured.len() > area.height as usize);
    assert_eq!(transcript.selection.edge_scroll_direction(1), Some(-1));

    transcript.selection.pause_edge_scroll();
    transcript.scroll_up(1);
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some(after.as_str())
    );
    assert_eq!(transcript.selection.edge_scroll_direction(2), None);

    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    assert!(transcript.selection.selected_text().unwrap().len() > after.len());
    assert_eq!(
        transcript.selection.mouse(mouse(
            MouseEventKind::Up(MouseButton::Left),
            area.x + 2,
            area.y,
        )),
        None
    );
    let kept = transcript.selection.selected_text();

    state
        .history
        .push(ChatMessage::new("assistant", "new streamed response"));
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(kept, transcript.selection.selected_text());
}

#[test]
fn downward_edge_drag_extends_selection_after_scrolling() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    transcript.scroll_up(4);
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 2, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.bottom() - 1,
    ));
    let before = transcript.selection.selected_text().unwrap();
    assert_eq!(transcript.selection.edge_scroll_direction(4), Some(1));
    transcript.scroll_down(1);
    let _ = rendered_transcript(&state, &mut transcript);
    let after = transcript.selection.selected_text().unwrap();
    assert!(
        after.len() > before.len(),
        "before={before:?}, after={after:?}"
    );
}

#[test]
fn scrolled_live_selection_keeps_unicode_copy_through_growth_and_completion() {
    let _guard = super::super::tests::THEME_TEST_LOCK.lock().unwrap();
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "older request"));
    let text = (0..40)
        .map(|row| format!("live row {row:02} 界 é"))
        .collect::<Vec<_>>()
        .join("\n\n");
    super::super::render_snapshot::set_current_response(&mut state, &text);
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    transcript.scroll_up(10);
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.right() - 1,
        area.bottom() - 1,
    ));
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.right() - 1,
        area.bottom() - 1,
    ));
    let selected = transcript.selection.selected_text().unwrap();
    assert!(selected.contains("live row"), "{selected}");
    assert!(selected.contains("界 é"), "{selected}");
    super::super::render_snapshot::set_current_response(
        &mut state,
        &format!("{text}\n\nnew live row"),
    );
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some(selected.as_str())
    );
    state.history.push(ChatMessage::new("assistant", text));
    super::super::render_snapshot::set_current_response(&mut state, "");
    let _ = rendered_transcript_size(&state, &mut transcript, 20, 12);
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some(selected.as_str())
    );
    assert!(!transcript.is_following());
}

#[test]
fn resize_clips_pinned_layout_without_changing_selected_copy() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 2,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 5,
        area.y,
    ));
    let selected = transcript.selection.selected_text().unwrap();
    let before = transcript.selection.anchor.unwrap();

    let narrower = rendered_transcript_size(&state, &mut transcript, 20, 14);

    assert_eq!(transcript.selection.pinned_width(), Some(32));
    assert_eq!(transcript.selection.anchor, Some(before));
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some(selected.as_str())
    );
    assert!(narrower.area.width == 20);
}

#[test]
fn large_history_mouse_down_only_captures_visible_rows() {
    let mut state = RenderState::new();
    let text = (0..12_000)
        .map(|row| format!("history row {row:05}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(ChatMessage::new("assistant", text));
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;

    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 2, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );

    assert!(transcript.selection.captured.len() <= area.height as usize);
    assert_eq!(transcript.selection.anchor, transcript.selection.focus);
}

#[test]
fn scrolling_away_from_a_released_selection_keeps_the_capture_bounded() {
    let mut state = RenderState::new();
    let text = (0..2_000)
        .map(|row| format!("history row {row:04}"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(ChatMessage::new("assistant", text));
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));
    let selected = transcript.selection.selected_text().unwrap();
    let selected_rows = transcript.selection.last_row() - transcript.selection.first_row() + 1;
    assert_eq!(transcript.selection.captured.len() as i64, selected_rows);

    for _ in 0..200 {
        transcript.scroll_up(1);
        let _ = rendered_transcript(&state, &mut transcript);
    }
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some(selected.as_str())
    );
    assert!(
        transcript.selection.captured.len() <= area.height as usize + 3,
        "captured {}",
        transcript.selection.captured.len()
    );
}

#[test]
fn shift_click_extends_released_selection_after_distant_scroll() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));
    let original = transcript.selection.selected_text().unwrap();

    for _ in 0..30 {
        transcript.scroll_up(1);
        let _ = rendered_transcript(&state, &mut transcript);
    }
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some(original.as_str())
    );
    assert!(
        transcript.selection.captured.len() <= area.height as usize + 3,
        "captured {}",
        transcript.selection.captured.len()
    );

    let mut shifted = mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y);
    shifted.modifiers = KeyModifiers::SHIFT;
    transcript.selection.mouse(shifted);
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 1,
        area.y,
    ));
    let extended = transcript
        .selection
        .selected_text()
        .expect("shift-click over pruned rows must stay copyable");
    assert!(
        extended.len() > original.len(),
        "original={original:?}, extended={extended:?}"
    );
    assert!(
        extended.contains("history row"),
        "extended copy lost the transcript text: {extended:?}"
    );
    assert!(
        extended.contains(original.trim()),
        "extended copy lost the original selection {original:?}: {extended:?}"
    );
}

#[test]
fn shift_click_extends_in_the_opposite_direction_after_distant_scroll() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    for _ in 0..30 {
        transcript.scroll_up(1);
    }
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 4,
        area.y,
    ));
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 4,
        area.y,
    ));
    let original = transcript.selection.selected_text().unwrap();

    for _ in 0..30 {
        transcript.scroll_down(1);
        let _ = rendered_transcript(&state, &mut transcript);
    }
    assert_eq!(
        transcript.selection.selected_text().as_deref(),
        Some(original.as_str())
    );

    let mut shifted = mouse(
        MouseEventKind::Down(MouseButton::Left),
        area.x + 1,
        area.bottom() - 1,
    );
    shifted.modifiers = KeyModifiers::SHIFT;
    transcript.selection.mouse(shifted);
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 1,
        area.bottom() - 1,
    ));
    let extended = transcript
        .selection
        .selected_text()
        .expect("forward shift-click over pruned rows must stay copyable");
    assert!(
        extended.len() > original.len(),
        "original={original:?}, extended={extended:?}"
    );
    assert!(extended.contains("history row"));
    assert!(extended.contains(original.trim()));
}

#[test]
fn shift_click_after_scroll_preserves_soft_wrap_and_wide_graphemes() {
    let mut state = RenderState::new();
    let text = (0..40)
        .map(|row| format!("row {row:02} café 🙂 hello world {row:02} abcdefghijklmnopqrstuvwxyz"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(ChatMessage::new("assistant", text));
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));
    assert!(transcript.selection.selected_text().is_some());

    for _ in 0..30 {
        transcript.scroll_up(1);
        let _ = rendered_transcript(&state, &mut transcript);
    }

    let mut shifted = mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y);
    shifted.modifiers = KeyModifiers::SHIFT;
    transcript.selection.mouse(shifted);
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 1,
        area.y,
    ));
    let extended = transcript
        .selection
        .selected_text()
        .expect("extended copy with wraps and wide chars must exist");
    assert!(
        extended.contains("café"),
        "wide/unicode text lost: {extended:?}"
    );
    assert!(extended.contains("🙂"), "emoji lost: {extended:?}");
    assert!(
        extended.contains("hello world"),
        "soft-wrapped phrase split: {extended:?}"
    );
    for line in extended.lines() {
        assert_eq!(line, line.trim_end(), "trailing padding in {line:?}");
    }
}

#[test]
fn shift_click_extension_after_scroll_uses_the_pinned_snapshot() {
    let mut state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 4,
        area.y + 2,
    ));

    state
        .history
        .push(ChatMessage::new("assistant", "new streamed response"));
    for _ in 0..30 {
        transcript.scroll_up(1);
        let _ = rendered_transcript(&state, &mut transcript);
    }

    let mut shifted = mouse(MouseEventKind::Down(MouseButton::Left), area.x + 1, area.y);
    shifted.modifiers = KeyModifiers::SHIFT;
    transcript.selection.mouse(shifted);
    transcript.selection.mouse(mouse(
        MouseEventKind::Up(MouseButton::Left),
        area.x + 1,
        area.y,
    ));
    let extended = transcript
        .selection
        .selected_text()
        .expect("pinned extension must stay copyable");
    assert!(extended.contains("history row"));
    assert!(
        !extended.contains("new streamed response"),
        "pinned copy leaked live history: {extended:?}"
    );
}

#[test]
fn wrapped_rows_keep_visual_anchors_across_reverse_scroll() {
    let mut state = RenderState::new();
    let text = (0..40)
        .map(|row| format!("row {row:02}: abcdefghijklmnopqrstuvwxyz 123456789"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(ChatMessage::new("assistant", text));
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let before = transcript.selection.selected_text().unwrap();
    let old_top = transcript.selection.viewport_top_key;

    transcript.scroll_up(1);
    let _ = rendered_transcript(&state, &mut transcript);

    assert_eq!(transcript.selection.viewport_top_key, old_top - 1);
    let after = transcript.selection.selected_text().unwrap();
    assert!(after.len() > before.len());
    transcript.selection.pause_edge_scroll();
    transcript.scroll_down(1);
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(transcript.selection.viewport_top_key, old_top);
    assert_eq!(transcript.selection.selected_text().unwrap(), after);
}

#[test]
fn repeated_identical_rows_still_advance_anchor_when_scrolled() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "assistant",
        std::iter::repeat_n("repeat", 40)
            .collect::<Vec<_>>()
            .join("\n"),
    ));
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 1,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    let old_top = transcript.selection.viewport_top_key;

    transcript.scroll_up(1);
    let _ = rendered_transcript(&state, &mut transcript);

    assert_eq!(transcript.selection.viewport_top_key, old_top - 1);
}

#[test]
fn coalesced_wheel_steps_capture_each_row_before_later_drag() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.queue_scroll(-1, 3);
    assert!(transcript.step_selection_scroll());
    let _ = rendered_transcript(&state, &mut transcript);
    assert_eq!(transcript.scroll_rows(), 3);
    assert!(!transcript.step_selection_scroll());
    assert!(transcript.selection.captured.len() >= area.height as usize + 3);

    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let selected = transcript.selection.selected_text().unwrap();
    assert!(selected.contains("history row"));
    assert_eq!(transcript.selection.viewport_top_key, -3);
}

#[test]
fn a_wheel_flick_coalesces_into_one_drained_run() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let _ = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    transcript.scroll_up(6);
    let _ = rendered_transcript(&state, &mut transcript);
    let start = transcript.scroll_rows();
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));

    for _ in 0..8 {
        transcript.selection.queue_scroll(-1, WHEEL_SCROLL_LINES);
    }
    assert_eq!(
        transcript.selection.pending_scroll,
        -8 * isize::try_from(WHEEL_SCROLL_LINES).unwrap(),
        "ticks that land before the next frame coalesce instead of being dropped"
    );

    let mut frames = 0;
    while transcript.step_selection_scroll() {
        let _ = rendered_transcript(&state, &mut transcript);
        frames += 1;
        assert!(frames <= 8 * WHEEL_SCROLL_LINES, "the queue must drain");
    }
    assert_eq!(
        frames, 1,
        "a coalesced wheel flick moves its entire delta in the next frame"
    );
    assert_eq!(transcript.scroll_rows(), start + 8 * WHEEL_SCROLL_LINES);

    for _ in 0..4 {
        transcript.selection.queue_scroll(-1, WHEEL_SCROLL_LINES);
    }
    for _ in 0..6 {
        transcript.selection.queue_scroll(1, WHEEL_SCROLL_LINES);
    }
    assert_eq!(transcript.selection.pending_scroll, 2);
    let mut frames = 0;
    while transcript.step_selection_scroll() {
        let _ = rendered_transcript(&state, &mut transcript);
        frames += 1;
    }
    assert_eq!(frames, 1);
    assert_eq!(
        transcript.scroll_rows(),
        start + 8 * WHEEL_SCROLL_LINES - 2,
        "the reversed run should scroll back 2 rows, not run away"
    );
}

#[test]
fn selected_and_plain_wheel_movement_match_at_each_frame() {
    let state = long_conversation();
    for released in [false, true] {
        let mut selected = super::super::history_cell::TranscriptState::default();
        let mut plain = super::super::history_cell::TranscriptState::default();
        selected.scroll_up(60);
        plain.scroll_up(60);
        let _ = rendered_transcript(&state, &mut selected);
        let area = selected.selection.area;
        selected.selection.begin_with_snapshot(
            mouse(
                MouseEventKind::Down(MouseButton::Left),
                area.x + 2,
                area.y + 2,
            ),
            super::super::render_snapshot::render_snapshot(&state),
            selected.scroll_rows(),
        );
        selected.selection.mouse(mouse(
            MouseEventKind::Drag(MouseButton::Left),
            area.x + 2,
            area.y + 1,
        ));
        if released {
            selected.selection.mouse(mouse(
                MouseEventKind::Up(MouseButton::Left),
                area.x + 2,
                area.y + 1,
            ));
        }
        for directions in [&[-1][..], &[-1, -1, -1, -1], &[1], &[1, 1, -1]] {
            for &direction in directions {
                selected
                    .selection
                    .queue_scroll(direction, WHEEL_SCROLL_LINES);
                if direction < 0 {
                    plain.scroll_up(WHEEL_SCROLL_LINES);
                } else {
                    plain.scroll_down(WHEEL_SCROLL_LINES);
                }
            }
            assert!(selected.step_selection_scroll());
            assert_eq!(selected.scroll_rows(), plain.scroll_rows());
            let _ = rendered_transcript(&state, &mut selected);
            assert!(!selected.step_selection_scroll(), "no slow frame backlog");
        }
    }
}

#[test]
fn a_wheel_flick_captures_the_rows_it_crosses() {
    let state = long_conversation();
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let painted = rendered_transcript(&state, &mut transcript);
    let area = transcript.selection.area;
    let before = (0..area.height)
        .map(|row| {
            (0..area.width)
                .map(|column| painted[(area.x + column, area.y + row)].symbol())
                .collect::<String>()
        })
        .filter(|row| !row.trim().is_empty())
        .map(|row| row.trim_end().to_owned())
        .collect::<Vec<_>>();
    assert!(!before.is_empty(), "the viewport should show text");

    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    let ticks = (4 * usize::from(area.height)).div_ceil(WHEEL_SCROLL_LINES);
    for _ in 0..ticks {
        transcript.selection.queue_scroll(-1, WHEEL_SCROLL_LINES);
    }
    let mut frames = 0;
    while transcript.step_selection_scroll() {
        let _ = rendered_transcript(&state, &mut transcript);
        frames += 1;
    }
    assert_eq!(frames, 1);
    assert!(
        transcript.scroll_rows() > 3 * usize::from(area.height),
        "the flick should carry the viewport well past where it started"
    );

    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let selected = transcript.selection.selected_text().unwrap();
    assert!(
        selected.contains("history row 30"),
        "the skipped interior row must be recovered: {selected:?}"
    );
    for row in &before {
        assert!(
            selected.contains(row.as_str()),
            "the flick scrolled {row:?} off screen but the copy lost it: {selected:?}"
        );
    }
}

#[test]
#[ignore = "manual transcript scroll benchmark"]
fn bench_long_selection_scroll() {
    let mut state = RenderState::new();
    let text = (0..50_000)
        .map(|row| format!("history row {row:05} with a few words"))
        .collect::<Vec<_>>()
        .join("\n");
    state.history.push(ChatMessage::new("assistant", text));
    let mut transcript = super::super::history_cell::TranscriptState::default();
    let start = std::time::Instant::now();
    let painted = rendered_transcript_size(&state, &mut transcript, 100, 40);
    eprintln!("first paint: {:?}", start.elapsed());

    transcript.scroll_up(10);
    let start = std::time::Instant::now();
    for _ in 0..10 {
        transcript.scroll_down(1);
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 unselected wheel frames: {:?}", start.elapsed());
    transcript.scroll_up(10);
    let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);

    let area = transcript.selection.area;
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let start = std::time::Instant::now();
    for _ in 0..10 {
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 edge frames: {:?}", start.elapsed());
    transcript.selection.queue_scroll(1, 10);
    let start = std::time::Instant::now();
    for _ in 0..10 {
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 wheel frames: {:?}", start.elapsed());

    transcript.selection.clear();
    transcript.scroll_up(10);
    let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), area.x + 2, area.y),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.bottom() - 1,
    ));
    let start = std::time::Instant::now();
    for _ in 0..10 {
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 100, 40);
    }
    eprintln!("10 downward edge frames: {:?}", start.elapsed());

    bench_selection_frame_cost(painted, area);
    bench_wheel_step_cost(&state);
}

#[test]
#[ignore = "manual persistent-terminal selection frame benchmark"]
fn bench_selection_frame_matrix() {
    selection_frame_matrix(true);
}

#[test]
#[ignore = "manual legacy unpaired-tool selection frame benchmark"]
fn bench_selection_frame_matrix_legacy() {
    selection_frame_matrix(false);
}

fn selection_frame_matrix(paired: bool) {
    use crate::inline_terminal::InlineTerminal;
    use ratatui::backend::TestBackend;

    let _theme_guard = crate::ui::tests::THEME_TEST_LOCK.lock().unwrap();
    for entries in [5_000, 50_000] {
        for width in [132, 240] {
            let mut state = RenderState::new();
            state.verbosity = terminal_agent::controller::Verbosity::High;
            for index in 0..entries {
                let message = if index % 20 == 19 {
                    ChatMessage::new(
                        "tool",
                        format!(
                            "run_command: exit code: 0\nfixture output {index}\n日本語 👩‍💻 e\u{301}"
                        ),
                    )
                    .answering(paired.then(|| format!("fixture-{}", index - 1)))
                    .with_tool_result(
                        terminal_agent::controller::ToolResultRecord {
                            workspace_generation: None,
                            workspace_epoch: None,
                            evidence_hash: None,
                            tool_name: "run_command".into(),
                            command: Some("printf fixture".into()),
                            success: true,
                            exit_code: Some(0),
                            ..Default::default()
                        },
                    )
                } else if paired && index % 20 == 18 {
                    ChatMessage::new("assistant", "").with_tool_calls(vec![
                        terminal_agent::controller::ToolCallRef {
                            id: format!("fixture-{index}"),
                            name: "run_command".into(),
                            arguments: r#"{"command":"printf fixture"}"#.into(),
                        },
                    ])
                } else {
                    ChatMessage::new(
                        if index % 2 == 0 { "user" } else { "assistant" },
                        format!(
                            "history {index:05}: Unicode 日本語 👩‍💻 e\u{301}; **read** this line"
                        ),
                    )
                };
                state.history.push(message);
            }
            let mut transcript = super::super::history_cell::TranscriptState::default();
            let mut terminal = InlineTerminal::new(TestBackend::new(width, 48)).unwrap();
            let paint = |state: &RenderState,
                         transcript: &mut super::super::history_cell::TranscriptState,
                         terminal: &mut InlineTerminal<TestBackend>| {
                let snapshot = super::super::render_snapshot::render_snapshot(state);
                terminal
                    .draw(|frame| {
                        super::super::render_with_transcript_snapshot(frame, &snapshot, transcript);
                    })
                    .unwrap();
            };
            paint(&state, &mut transcript, &mut terminal);
            transcript.scroll_up(2_000);
            paint(&state, &mut transcript, &mut terminal);
            let area = transcript.selection.area;
            transcript.selection.begin_with_snapshot(
                mouse(
                    MouseEventKind::Down(MouseButton::Left),
                    area.x + 2,
                    area.bottom() - 1,
                ),
                super::super::render_snapshot::render_snapshot(&state),
                transcript.scroll_rows(),
            );
            let mut frames = Vec::with_capacity(201);
            let mut allocations = Vec::with_capacity(201);
            let mut bytes = Vec::with_capacity(201);
            for frame in 0..201 {
                super::super::render_snapshot::set_current_response(
                    &mut state,
                    format!("streaming revision {frame}: 日本語"),
                );
                let before = ALLOCATIONS.load(Ordering::Relaxed);
                let before_bytes = ALLOCATED_BYTES.load(Ordering::Relaxed);
                let started = Instant::now();
                transcript.selection.queue_scroll(-1, 3);
                assert!(transcript.step_selection_scroll());
                transcript.selection.mouse(mouse(
                    MouseEventKind::Drag(MouseButton::Left),
                    area.x + 2,
                    area.y,
                ));
                paint(&state, &mut transcript, &mut terminal);
                frames.push(started.elapsed());
                allocations.push(ALLOCATIONS.load(Ordering::Relaxed) - before);
                bytes.push(ALLOCATED_BYTES.load(Ordering::Relaxed) - before_bytes);
            }
            assert!(transcript.selection.selected_text().is_some());
            let cold = frames.remove(0);
            allocations.remove(0);
            bytes.remove(0);
            frames.sort_unstable();
            allocations.sort_unstable();
            bytes.sort_unstable();
            let p = |percent: usize| (frames.len() * percent).div_ceil(100) - 1;
            eprintln!(
                "persistent selection: paired={paired} entries={entries} size={width}x48 cold={cold:?} warm_frames=200 p50/p95/p99={:?}/{:?}/{:?} allocations={}/{}/{} requested_bytes={}/{}/{} budget_p95_16.7ms={}",
                frames[p(50)],
                frames[p(95)],
                frames[p(99)],
                allocations[p(50)],
                allocations[p(95)],
                allocations[p(99)],
                bytes[p(50)],
                bytes[p(95)],
                bytes[p(99)],
                frames[p(95)] <= Duration::from_micros(16_700)
            );
        }
    }
}

#[test]
#[ignore = "manual end-to-end deep selection scroll benchmark"]
fn bench_deep_selection_scroll_many_history_entries() {
    let _theme_guard = crate::ui::tests::THEME_TEST_LOCK
        .lock()
        .expect("theme test lock");
    let mut state = RenderState::new();
    for index in 0..50_000 {
        state.history.push(ChatMessage::new(
            if index % 2 == 0 { "user" } else { "assistant" },
            format!("history entry {index:04}: read this line and keep scrolling"),
        ));
    }

    let mut transcript = super::super::history_cell::TranscriptState::default();
    let area = {
        let _ = rendered_transcript_size(&state, &mut transcript, 132, 48);
        transcript.selection.area
    };
    transcript.scroll_up(5_000);
    let _ = rendered_transcript_size(&state, &mut transcript, 132, 48);
    transcript.selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&state),
        transcript.scroll_rows(),
    );
    transcript.selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));

    let mut frames = Vec::with_capacity(101);
    let mut allocation_counts = Vec::with_capacity(101);
    let mut allocated_bytes = Vec::with_capacity(101);
    for _ in 0..101 {
        let before_allocations = ALLOCATIONS.load(Ordering::Relaxed);
        let before_bytes = ALLOCATED_BYTES.load(Ordering::Relaxed);
        let started = Instant::now();
        transcript.selection.queue_scroll(-1, 30);
        assert!(transcript.step_selection_scroll());
        let _ = rendered_transcript_size(&state, &mut transcript, 132, 48);
        transcript.selection.mouse(mouse(
            MouseEventKind::Drag(MouseButton::Left),
            area.x + 2,
            area.y,
        ));
        frames.push(started.elapsed());
        allocation_counts.push(ALLOCATIONS.load(Ordering::Relaxed) - before_allocations);
        allocated_bytes.push(ALLOCATED_BYTES.load(Ordering::Relaxed) - before_bytes);
    }

    let first_frame = frames[0];
    let mut warm_frames = frames[1..].to_vec();
    let mut warm_allocations = allocation_counts[1..].to_vec();
    let mut warm_bytes = allocated_bytes[1..].to_vec();
    warm_frames.sort_unstable();
    warm_allocations.sort_unstable();
    warm_bytes.sort_unstable();
    let percentile_index = |len: usize, p: usize| len.saturating_mul(p).div_ceil(100) - 1;
    let percentile = |sorted: &[Duration], p: usize| sorted[percentile_index(sorted.len(), p)];
    eprintln!(
        "deep many-entry selection wheel+drag frames (50,000 history entries, 5,000-row initial offset, 132x48, TestBackend + buffer clone): cold={first_frame:?}; 100 warm frames p50/p95/p99={:?}/{:?}/{:?}; warm allocations/frame p50/p95/p99={}/{}/{}, requested bytes/frame p50/p95/p99={}/{}/{}",
        percentile(&warm_frames, 50),
        percentile(&warm_frames, 95),
        percentile(&warm_frames, 99),
        warm_allocations[percentile_index(warm_allocations.len(), 50)],
        warm_allocations[percentile_index(warm_allocations.len(), 95)],
        warm_allocations[percentile_index(warm_allocations.len(), 99)],
        warm_bytes[percentile_index(warm_bytes.len(), 50)],
        warm_bytes[percentile_index(warm_bytes.len(), 95)],
        warm_bytes[percentile_index(warm_bytes.len(), 99)],
    );
}

/// Times the same number of scrolled *lines* at several wheel step sizes.
///
/// A bigger step is only cheaper per line if the frame cost is flat in the row
/// count, so this walks a fixed line budget at 1, 3 and 6 rows per tick and
/// prints the per-frame and per-line cost of each. With a selection pinned the
/// selected scrolling now applies the complete wheel delta per frame too.
fn bench_wheel_step_cost(state: &RenderState) {
    const LINES: usize = 60;
    for step in [1usize, 3, 6] {
        let ticks = LINES / step;
        let mut transcript = super::super::history_cell::TranscriptState::default();
        let _ = rendered_transcript_size(state, &mut transcript, 100, 40);
        transcript.scroll_up(LINES * 2);
        let _ = rendered_transcript_size(state, &mut transcript, 100, 40);
        let start = std::time::Instant::now();
        for _ in 0..ticks {
            transcript.scroll_down(step);
            let _ = rendered_transcript_size(state, &mut transcript, 100, 40);
        }
        let elapsed = start.elapsed();
        eprintln!(
            "{LINES} lines at {step} row(s)/tick: {elapsed:?} ({} ticks, {:?}/frame, {:?}/line)",
            ticks,
            elapsed / ticks as u32,
            elapsed / LINES as u32,
        );

        let mut pinned = super::super::history_cell::TranscriptState::default();
        let _ = rendered_transcript_size(state, &mut pinned, 100, 40);
        let area = pinned.selection.area;
        pinned.selection.begin_with_snapshot(
            mouse(
                MouseEventKind::Down(MouseButton::Left),
                area.x + 2,
                area.bottom() - 1,
            ),
            super::super::render_snapshot::render_snapshot(state),
            pinned.scroll_rows(),
        );
        pinned.selection.mouse(mouse(
            MouseEventKind::Drag(MouseButton::Left),
            area.x + 2,
            area.y,
        ));
        pinned.scroll_up(LINES);
        let _ = rendered_transcript_size(state, &mut pinned, 100, 40);
        let start = std::time::Instant::now();
        for _ in 0..ticks {
            pinned.selection.queue_scroll(1, step);
            for _ in 0..step {
                assert!(pinned.step_selection_scroll());
                let _ = rendered_transcript_size(state, &mut pinned, 100, 40);
            }
        }
        let elapsed = start.elapsed();
        eprintln!(
            "{LINES} lines at {step} row(s)/tick, selection pinned: {elapsed:?} ({} ticks, {:?}/line)",
            ticks,
            elapsed / LINES as u32,
        );
    }
}

/// Times the selection-only part of a frame: capturing the rows a scrolled
/// frame adds and painting the highlight.
fn bench_selection_frame_cost(painted: Buffer, area: Rect) {
    let mut selection = TranscriptSelection::default();
    let soft_wrap_before = vec![false; usize::from(area.height)];
    selection.refresh(area, &painted, &soft_wrap_before);
    selection.begin_with_snapshot(
        mouse(
            MouseEventKind::Down(MouseButton::Left),
            area.x + 2,
            area.bottom() - 1,
        ),
        super::super::render_snapshot::render_snapshot(&RenderState::new()),
        0,
    );
    selection.mouse(mouse(
        MouseEventKind::Drag(MouseButton::Left),
        area.x + 2,
        area.y,
    ));
    let mut highlighted = painted.clone();
    let start = std::time::Instant::now();
    for scroll in 0..200 {
        selection.refresh_view(area, &painted, &soft_wrap_before, scroll);
        selection.highlight(&mut highlighted);
    }
    eprintln!("200 pinned capture+highlight frames: {:?}", start.elapsed());

    let mut unpinned = TranscriptSelection::default();
    unpinned.refresh(area, &painted, &soft_wrap_before);
    let start = std::time::Instant::now();
    for _ in 0..200 {
        unpinned.refresh(area, &painted, &soft_wrap_before);
    }
    eprintln!("200 unpinned capture frames: {:?}", start.elapsed());
    eprintln!("captured rows: {}", selection.captured.len());
}
