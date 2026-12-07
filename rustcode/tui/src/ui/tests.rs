use super::*;
use crate::ui::render_snapshot::render_snapshot;

mod composer_and_footer;
mod context_modal;
mod layout_and_snapshots;
mod panels_and_pickers;
mod running_indicator;
mod subagents;
mod thinking_and_messages;
mod tool_batches;
mod tool_diffs;
mod tool_expand;
mod tool_live_and_tasks;
mod transcript_scroll_and_cursor;

/// Resets the thread-local active theme on entry and drop so each test starts
/// and leaves its worker thread on the default palette without serialising
/// tests across threads.
pub(crate) struct ThemeTestGuard;

impl Drop for ThemeTestGuard {
    fn drop(&mut self) {
        crate::ui::theme::clear_active_theme_for_test();
    }
}

/// Isolate the current thread's active theme for the duration of a test.
pub(crate) fn lock_theme_test() -> ThemeTestGuard {
    crate::ui::theme::clear_active_theme_for_test();
    ThemeTestGuard
}

fn render_state_to_text(state: &mut RenderState, width: u16, height: u16) -> String {
    let (text, _) = render_state_to_text_with_composer_area(state, width, height);
    text
}

/// Render one frame and report where the composer landed.
///
/// The view carries no engine-side layout metrics, so tests that assert the
/// composer's screen position read the rect the renderer returned.
fn render_state_to_text_with_composer_area(
    state: &mut RenderState,
    width: u16,
    height: u16,
) -> (String, ratatui::layout::Rect) {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    let mut input_area = ratatui::layout::Rect::default();
    terminal
        .draw(|frame| input_area = render(frame, state).1)
        .unwrap();

    let text = (0..height)
        .map(|row| {
            (0..width)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n");
    (text, input_area)
}

fn render_state_to_text_with_transcript(
    state: &mut RenderState,
    transcript: &mut TranscriptState,
    width: u16,
    height: u16,
) -> String {
    let (text, _) =
        render_state_to_text_with_transcript_and_composer_area(state, transcript, width, height);
    text
}

fn render_state_to_text_with_transcript_and_composer_area(
    state: &mut RenderState,
    transcript: &mut TranscriptState,
    width: u16,
    height: u16,
) -> (String, ratatui::layout::Rect) {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    let mut input_area = ratatui::layout::Rect::default();
    terminal
        .draw(|frame| input_area = render_with_transcript(frame, state, transcript).1)
        .unwrap();
    let text = (0..height)
        .map(|row| {
            (0..width)
                .map(|column| terminal.backend().buffer()[(column, row)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n");
    (text, input_area)
}

/// Row the composer footer is laid out on: the final terminal row.
fn footer_row(height: u16) -> u16 {
    height - 1
}

/// Drag a transcript selection the way the runtime does on a mouse gesture:
/// Down pins the painted viewport, Drag and Up leave a released selection
/// behind for the explicit copy chord to read (#1492).
fn select_transcript_text(
    state: &mut RenderState,
    transcript: &mut TranscriptState,
    from: (u16, u16),
    to: (u16, u16),
) {
    use crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};

    let mouse = |kind: MouseEventKind, (column, row): (u16, u16)| MouseEvent {
        kind,
        column,
        row,
        modifiers: KeyModifiers::NONE,
    };
    transcript.selection.begin_with_snapshot(
        mouse(MouseEventKind::Down(MouseButton::Left), from),
        render_snapshot(state),
        transcript.scroll_rows(),
    );
    transcript
        .selection
        .mouse(mouse(MouseEventKind::Drag(MouseButton::Left), to));
    transcript
        .selection
        .mouse(mouse(MouseEventKind::Up(MouseButton::Left), to));
}

/// The footer row of a frame drawn with a live transcript selection.
///
/// The first frame paints the rows the selection pins, so the gesture has to
/// happen between two draws, exactly as it does between two events.
fn footer_row_with_transcript_selection(
    state: &mut RenderState,
    width: u16,
    height: u16,
) -> String {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::backend::TestBackend;

    let mut transcript = TranscriptState::default();
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            render_with_transcript(frame, state, &mut transcript);
        })
        .unwrap();
    select_transcript_text(state, &mut transcript, (2, 2), (20, 2));
    assert!(
        transcript.selection.has_selection(),
        "the drag must leave a non-empty selection"
    );
    terminal
        .draw(|frame| {
            render_with_transcript(frame, state, &mut transcript);
        })
        .unwrap();
    let buffer = terminal.backend().buffer();
    (0..width)
        .map(|column| buffer[(column, footer_row(height))].symbol())
        .collect()
}

/// A long assistant transcript plus one collapsed generic tool entry, which is
/// the shape every scroll/expand test below needs: enough committed rows to
/// scroll into, and one body long enough to need a cap.
fn state_with_a_scrollable_transcript() -> RenderState {
    use rustcode::controller::{ToolCallRef, ToolResultRecord};
    let mut state = RenderState::new();
    for index in 0..24 {
        state
            .history
            .push(ChatMessage::new("user", format!("reading item {index:02}")));
    }
    state.history.push(
        ChatMessage::new("assistant", "").with_tool_calls(vec![ToolCallRef {
            id: "call-1".to_owned(),
            name: "get_time".to_owned(),
            arguments: "{}".to_owned(),
        }]),
    );
    state.history.push(
        ChatMessage::new(
            "tool",
            format!(
                "get_time: {}",
                (0..400)
                    .map(|index| format!("row {index:03}"))
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        )
        .answering(Some("call-1".to_owned()))
        .with_tool_result(ToolResultRecord {
            workspace_generation: None,
            workspace_epoch: None,
            evidence_hash: None,
            tool_name: "get_time".to_owned(),
            success: true,
            ..Default::default()
        }),
    );
    state
}
