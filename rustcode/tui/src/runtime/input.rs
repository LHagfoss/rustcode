use super::*;
use crate::ui::keymap::{KeyAction, KeyMap};
use crossterm::event::KeyEvent;

pub(super) enum InputFlow {
    ContinueIteration,
    ContinueLoop,
    Exit { update: bool },
}

pub(super) struct InputContext<'a> {
    pub(super) terminal_runtime: &'a mut TerminalRuntime,
    pub(super) app_state: &'a Arc<Mutex<AppState>>,
    pub(super) client: &'a reqwest::Client,
    pub(super) current_cancel_token: &'a mut CancellationToken,
    pub(super) needs_redraw: &'a mut bool,
    pub(super) frame_requester: &'a FrameRequester,
    pub(super) terminal_focused: &'a mut bool,
    pub(super) transcript_state: &'a mut TranscriptState,
    pub(super) app_event_sender: &'a AppEventSender,
    pub(super) agent_ui_event_sender: &'a AgentUiEventSender,
    pub(super) composer: &'a ui::Composer,
    pub(super) demo_state: &'a mut Option<ui::DemoState>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PickerSearchTarget {
    Model,
    Command,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QuestionEditAction {
    Handled,
    Submit,
    Paste,
}

fn insert_question_answer_text(
    question: &mut terminal_agent::controller::PendingQuestion,
    text: &str,
) {
    question.insert_str(text);
}

fn move_question_cursor_vertical(
    question: &mut terminal_agent::controller::PendingQuestion,
    down: bool,
) {
    let Some(text) = question.custom_input.as_ref() else {
        return;
    };
    let cursor = question.custom_cursor.min(text.len());
    if !text.is_char_boundary(cursor) {
        return;
    }
    let before = &text[..cursor];
    let current_line_start = before.rfind('\n').map_or(0, |index| index + 1);
    let column = before[current_line_start..].chars().count();
    if down {
        let Some(next_line_start_rel) = text[cursor..].find('\n') else {
            question.custom_cursor = text.len();
            return;
        };
        let next_line_start = cursor + next_line_start_rel + 1;
        let next_line_end = text[next_line_start..]
            .find('\n')
            .map_or(text.len(), |index| next_line_start + index);
        let target_column = column.min(text[next_line_start..next_line_end].chars().count());
        question.custom_cursor = next_line_start
            + text[next_line_start..next_line_end]
                .chars()
                .take(target_column)
                .map(char::len_utf8)
                .sum::<usize>();
    } else if current_line_start > 0 {
        let previous_line_end = current_line_start - 1;
        let previous_line_start = text[..previous_line_end]
            .rfind('\n')
            .map_or(0, |index| index + 1);
        let previous_line = &text[previous_line_start..previous_line_end];
        let target_column = column.min(previous_line.chars().count());
        question.custom_cursor = previous_line_start
            + previous_line
                .chars()
                .take(target_column)
                .map(char::len_utf8)
                .sum::<usize>();
    } else {
        question.custom_cursor = 0;
    }
}

fn delete_question_word_forward(question: &mut terminal_agent::controller::PendingQuestion) {
    let start = question.custom_cursor;
    question.move_cursor_word_right();
    let end = question.custom_cursor;
    question.custom_cursor = start;
    if start < end
        && let Some(text) = question.custom_input.as_mut()
    {
        text.replace_range(start..end, "");
    }
}

fn kill_question_line_to_start(question: &mut terminal_agent::controller::PendingQuestion) {
    let end = question.custom_cursor;
    let Some(text) = question.custom_input.as_mut() else {
        return;
    };
    let start = text[..end].rfind('\n').map_or(0, |index| index + 1);
    if start < end {
        text.replace_range(start..end, "");
        question.custom_cursor = start;
    }
}

fn handle_question_custom_key(
    question: &mut terminal_agent::controller::PendingQuestion,
    key: KeyEvent,
) -> QuestionEditAction {
    use QuestionEditAction::{Handled, Paste, Submit};

    match KeyMap::from_environment().resolve(key) {
        KeyAction::Insert(character) => question.insert_char(character),
        KeyAction::InsertNewline => question.insert_char('\n'),
        KeyAction::Submit => return Submit,
        KeyAction::Paste => return Paste,
        KeyAction::MoveLeft => question.move_cursor_left(),
        KeyAction::MoveRight => question.move_cursor_right(),
        KeyAction::MoveWordLeft => question.move_cursor_word_left(),
        KeyAction::MoveWordRight => question.move_cursor_word_right(),
        KeyAction::MoveStart => question.move_cursor_home(),
        KeyAction::MoveEnd => question.move_cursor_end(),
        KeyAction::DeleteBackward => question.delete_char_before(),
        KeyAction::DeleteForward => question.delete_char_after(),
        KeyAction::DeleteWordBackward => question.delete_word_before(),
        KeyAction::DeleteWordForward => delete_question_word_forward(question),
        KeyAction::KillLineStart => kill_question_line_to_start(question),
        KeyAction::HistoryPrevious => move_question_cursor_vertical(question, false),
        KeyAction::HistoryNext => move_question_cursor_vertical(question, true),
        _ => {}
    }
    Handled
}

/// Bound list movement at the visible endpoints so repeated arrow presses can
/// reach every row without unexpectedly jumping back to the top.
fn move_picker_selection(selected: usize, len: usize, next: bool) -> usize {
    if len == 0 {
        0
    } else if next {
        selected.min(len - 1).saturating_add(1).min(len - 1)
    } else {
        selected.min(len - 1).saturating_sub(1)
    }
}

fn picker_selection_for_key(selected: usize, len: usize, key: KeyCode) -> Option<usize> {
    match key {
        KeyCode::Up => Some(move_picker_selection(selected, len, false)),
        KeyCode::Down => Some(move_picker_selection(selected, len, true)),
        _ => None,
    }
}

/// Keys the tasks panel owns while it is open. Everything else is swallowed
/// so typing cannot leak into the composer behind it.
fn tasks_panel_input_for_key(key: KeyCode) -> Option<terminal_agent::controller::TasksPanelInput> {
    use terminal_agent::controller::TasksPanelInput;
    match key {
        KeyCode::Up | KeyCode::Char('k') => Some(TasksPanelInput::Up),
        KeyCode::Down | KeyCode::Char('j') => Some(TasksPanelInput::Down),
        KeyCode::Enter | KeyCode::Right => Some(TasksPanelInput::Open),
        KeyCode::Esc | KeyCode::Left => Some(TasksPanelInput::Back),
        KeyCode::Char('x') | KeyCode::Char('X') => Some(TasksPanelInput::Stop),
        KeyCode::Char('q') | KeyCode::Char('Q') => Some(TasksPanelInput::Close),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SubagentPickerAction {
    Close,
    MoveUp,
    MoveDown,
    Select,
}

fn subagent_picker_action(key: KeyCode) -> Option<SubagentPickerAction> {
    match key {
        KeyCode::Esc | KeyCode::Right => Some(SubagentPickerAction::Close),
        KeyCode::Up => Some(SubagentPickerAction::MoveUp),
        KeyCode::Down => Some(SubagentPickerAction::MoveDown),
        KeyCode::Enter | KeyCode::Left => Some(SubagentPickerAction::Select),
        _ => None,
    }
}

fn agent_context_return_target(state: &AppState, key: KeyCode) -> Option<u32> {
    if key != KeyCode::Right || !state.input_buffer.is_empty() {
        return None;
    }
    state.selected_subagent_id.and_then(|selected_id| {
        state
            .subagents
            .iter()
            .find(|agent| agent.id == selected_id)
            .map(|agent| agent.parent_id.unwrap_or(0))
    })
}

fn filtered_command_picker_items(search: &str) -> Vec<&'static crate::ui::PaletteItem> {
    let search = search.to_lowercase();
    crate::ui::PALETTE_ITEMS
        .iter()
        .filter(|item| {
            terminal_agent::controller::fuzzy_matches(&item.name, &search)
                || terminal_agent::controller::fuzzy_matches(&item.group, &search)
                || terminal_agent::controller::fuzzy_matches(&item.shortcut, &search)
        })
        .collect()
}

/// Route a key from a picker search field through the same editing actions as
/// the chat composer. Cursor positions are byte offsets and stay on UTF-8
/// boundaries, while Up/Down remain reserved for list navigation.
fn handle_picker_search_key(
    state: &mut AppState,
    target: PickerSearchTarget,
    key: crossterm::event::KeyEvent,
) -> bool {
    let (query, cursor, selected) = match target {
        PickerSearchTarget::Model => (
            &mut state.model_picker_search,
            &mut state.model_picker_search_cursor,
            &mut state.model_picker_index,
        ),
        PickerSearchTarget::Command => (
            &mut state.command_picker_search,
            &mut state.command_picker_search_cursor,
            &mut state.command_picker_index,
        ),
    };
    let before = query.clone();
    let handled = edit_picker_search(query, cursor, key);
    if *query != before {
        *selected = 0;
    }
    handled
}

fn edit_picker_search(
    query: &mut String,
    cursor: &mut usize,
    key: crossterm::event::KeyEvent,
) -> bool {
    use crate::ui::keymap::KeyAction;

    *cursor = picker_cursor_boundary(query, *cursor);
    let action = crate::ui::keymap::KeyMap::from_environment().resolve(key);
    match action {
        KeyAction::Insert(character) => {
            query.insert(*cursor, character);
            *cursor += character.len_utf8();
        }
        KeyAction::MoveLeft => *cursor = previous_char_boundary(query, *cursor),
        KeyAction::MoveRight => *cursor = next_char_boundary(query, *cursor),
        KeyAction::MoveWordLeft => *cursor = picker_word_left(query, *cursor),
        KeyAction::MoveWordRight => *cursor = picker_word_right(query, *cursor),
        KeyAction::MoveStart => *cursor = query[..*cursor].rfind('\n').map_or(0, |i| i + 1),
        KeyAction::MoveEnd => {
            *cursor = query[*cursor..]
                .find('\n')
                .map_or(query.len(), |i| *cursor + i)
        }
        KeyAction::DeleteBackward => {
            let start = previous_char_boundary(query, *cursor);
            query.replace_range(start..*cursor, "");
            *cursor = start;
        }
        KeyAction::DeleteForward => {
            let end = next_char_boundary(query, *cursor);
            query.replace_range(*cursor..end, "");
        }
        KeyAction::DeleteWordBackward => {
            let start = picker_word_left(query, *cursor);
            query.replace_range(start..*cursor, "");
            *cursor = start;
        }
        KeyAction::DeleteWordForward => {
            let end = picker_word_right(query, *cursor);
            query.replace_range(*cursor..end, "");
        }
        KeyAction::KillLineStart => {
            let end = *cursor;
            let start = query[..end].rfind('\n').map_or(0, |i| i + 1);
            query.replace_range(start..end, "");
            *cursor = start;
        }
        _ => return false,
    }
    true
}

fn insert_picker_search_text(state: &mut AppState, target: PickerSearchTarget, text: &str) {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    match target {
        PickerSearchTarget::Model => {
            let cursor = picker_cursor_boundary(
                &state.model_picker_search,
                state.model_picker_search_cursor,
            );
            state.model_picker_search.insert_str(cursor, &normalized);
            state.model_picker_search_cursor = cursor + normalized.len();
            state.model_picker_index = 0;
        }
        PickerSearchTarget::Command => {
            let cursor = picker_cursor_boundary(
                &state.command_picker_search,
                state.command_picker_search_cursor,
            );
            state.command_picker_search.insert_str(cursor, &normalized);
            state.command_picker_search_cursor = cursor + normalized.len();
            state.command_picker_index = 0;
        }
    }
}

fn insert_mcp_edit_paste(edit_state: &mut terminal_agent::app::McpEditState, text: &str) {
    let (buffer, cursor) = edit_state.active_buf_and_pos_mut();
    *cursor = picker_cursor_boundary(buffer, *cursor);
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    for character in normalized.chars().filter(|character| *character != '\n') {
        buffer.insert(*cursor, character);
        *cursor += character.len_utf8();
    }
}

fn picker_cursor_boundary(text: &str, cursor: usize) -> usize {
    let mut cursor = cursor.min(text.len());
    while !text.is_char_boundary(cursor) {
        cursor -= 1;
    }
    cursor
}

async fn open_demo_if_requested(
    app_state: &Arc<Mutex<AppState>>,
    demo_state: &mut Option<ui::DemoState>,
) -> bool {
    let mut state = app_state.lock().await;
    if state.input_buffer.trim() != "/test" {
        return false;
    }

    let mut demo = ui::demo_state(terminal_agent::controller::render_state(&state));
    demo.freeze();
    *demo_state = Some(demo);
    state.input_buffer.clear();
    state.cursor_position = 0;
    state.reset_suggestion_cycle();
    true
}

fn previous_char_boundary(text: &str, cursor: usize) -> usize {
    text[..cursor]
        .char_indices()
        .next_back()
        .map_or(0, |(index, _)| index)
}

fn next_char_boundary(text: &str, cursor: usize) -> usize {
    text[cursor..]
        .chars()
        .next()
        .map_or(cursor, |character| cursor + character.len_utf8())
}

fn picker_word_left(text: &str, cursor: usize) -> usize {
    let mut position = cursor;
    while let Some(character) = text[..position].chars().next_back() {
        if !character.is_whitespace() {
            break;
        }
        position -= character.len_utf8();
    }
    while let Some(character) = text[..position].chars().next_back() {
        if character.is_whitespace() {
            break;
        }
        position -= character.len_utf8();
    }
    position
}

fn picker_word_right(text: &str, cursor: usize) -> usize {
    let mut position = cursor;
    while let Some(character) = text[position..].chars().next() {
        if !character.is_whitespace() {
            break;
        }
        position += character.len_utf8();
    }
    while let Some(character) = text[position..].chars().next() {
        if character.is_whitespace() {
            break;
        }
        position += character.len_utf8();
    }
    position
}

fn is_shift_tab(key: crossterm::event::KeyEvent) -> bool {
    matches!(key.code, KeyCode::BackTab)
        || (key.code == KeyCode::Tab && key.modifiers.contains(KeyModifiers::SHIFT))
}

fn is_transcript_navigation(key: crossterm::event::KeyEvent) -> bool {
    matches!(key.code, KeyCode::PageUp | KeyCode::PageDown)
        || (key.modifiers.contains(KeyModifiers::SHIFT)
            && matches!(key.code, KeyCode::Up | KeyCode::Down))
}

fn is_keyboard_range_key(key: crossterm::event::KeyEvent) -> bool {
    matches!(
        key.code,
        KeyCode::Left | KeyCode::Right | KeyCode::Up | KeyCode::Down
    ) && !key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::SUPER | KeyModifiers::ALT)
}

/// Whether the transcript selection claims Esc before any other handler.
///
/// Ctrl+C is deliberately absent because it can copy and arm double-press exit;
/// Cmd+C is handled as copy-only first. Esc only dismisses the selection.
fn selection_owns_key(transcript: &TranscriptState, key: crossterm::event::KeyEvent) -> bool {
    let selection = if transcript.panel_selection_area.is_some() {
        &transcript.panel_selection
    } else {
        &transcript.selection
    };
    (selection.has_selection() || selection.is_keyboard_mode()) && key.code == KeyCode::Esc
}

fn clear_selection_for_composer_key(
    transcript: &mut TranscriptState,
    key: crossterm::event::KeyEvent,
) {
    let selection = if transcript.panel_selection_area.is_some() {
        &mut transcript.panel_selection
    } else {
        &mut transcript.selection
    };
    if (selection.is_active() || selection.has_selection() || selection.is_keyboard_mode())
        && !is_transcript_navigation(key)
    {
        selection.clear();
    }
}

/// Let scrollable output panels own wheel input without discarding a text
/// selection in fixed info panels.
fn scroll_panel_selection(
    transcript: &mut TranscriptState,
    modal_scroll_row: &mut u16,
    direction: isize,
) -> bool {
    if transcript.panel_selection_area.is_none() {
        return false;
    }
    if transcript.panel_selection_scrollable {
        transcript.panel_selection.clear();
        if direction < 0 {
            *modal_scroll_row = modal_scroll_row.saturating_sub(3);
        } else {
            *modal_scroll_row = modal_scroll_row.saturating_add(3);
        }
    }
    true
}

/// The expand key (ctrl+o, or ctrl+shift+o for one entry at a time), also
/// reached by clicking a tool row in the transcript.
fn toggle_tool_expansion(state: &mut AppState, width: u16, step: bool) {
    let snapshot =
        ui::render_snapshot::render_snapshot(&terminal_agent::controller::render_state(state));
    let candidates = ui::collapsible_tool_indices(&snapshot, width);
    if candidates.is_empty() {
        state.set_transient_notice("No collapsed tool output");
    } else if step {
        terminal_agent::controller::toggle_expanded_thought(state, &candidates);
    } else {
        terminal_agent::controller::toggle_all_expanded_thoughts(state, &candidates);
    }
}

/// Open or close the output of one tool block: open while any of its calls is
/// closed, close once all are open.
fn toggle_tool_block(state: &mut AppState, width: u16, (first, end): ui::ToolBlock) {
    let snapshot =
        ui::render_snapshot::render_snapshot(&terminal_agent::controller::render_state(state));
    let calls = ui::collapsible_tool_indices(&snapshot, width)
        .into_iter()
        .filter(|index| (first..end).contains(index))
        .collect::<Vec<_>>();
    if calls.is_empty() {
        state.set_transient_notice("No output to show");
        return;
    }
    if calls
        .iter()
        .all(|index| state.expanded_thoughts.contains(index))
    {
        for index in &calls {
            state.expanded_thoughts.remove(index);
        }
    } else {
        state.expanded_thoughts.extend(calls);
    }
    state.expanded_thought_focus = None;
    state.request_redraw();
}

/// Esc re-enters follow when the transcript is not already showing the newest
/// row. Routed through [`TranscriptState::jump_to_latest`] so the keyboard and
/// the "back to bottom" control clear the same state (#1595).
fn return_to_latest_for_key(transcript: &mut TranscriptState, key: KeyCode) -> bool {
    if key != KeyCode::Esc || transcript.scroll_rows() == 0 {
        return false;
    }
    transcript.jump_to_latest();
    true
}

/// Payload a clipboard paste should insert: an image becomes
/// `![image](file://…)` markdown and wins over plain text, so pasting a
/// screenshot still renders as [Image #N].
fn clipboard_paste_payload() -> Option<String> {
    terminal_agent::clipboard::paste_image_from_clipboard()
        .or_else(terminal_agent::clipboard::read_text_from_clipboard)
}

/// Insert one clipboard payload into the composer.
///
/// Both the keymap paste and the Ctrl/Cmd+V fallback route through this, so
/// `Composer::handle_paste` stays the only place that normalizes newlines and
/// frames a large paste (#1527).
fn insert_clipboard_paste(composer: &ui::Composer, state: &mut AppState, payload: &str) {
    composer.handle_paste(state, payload);
}

async fn report_selection_copy(
    app_state: &Arc<Mutex<AppState>>,
    text: &str,
    copy: impl FnOnce(&str) -> terminal_agent::clipboard::ClipboardCopyStatus,
) {
    let notice = match copy(text) {
        terminal_agent::clipboard::ClipboardCopyStatus::Confirmed => {
            "Copied selection to clipboard"
        }
        terminal_agent::clipboard::ClipboardCopyStatus::Requested => {
            "Copy sent to terminal; paste to verify"
        }
        terminal_agent::clipboard::ClipboardCopyStatus::Failed => "Copy failed; try again",
    };
    app_state.lock().await.set_transient_notice(notice);
}

/// Whether this event is the Ctrl+C copy/exit chord.
fn is_copy_or_exit_chord(key: crossterm::event::KeyEvent) -> bool {
    matches!(key.code, KeyCode::Char('c') | KeyCode::Char('C'))
        && key.modifiers.contains(KeyModifiers::CONTROL)
}

/// Whether this event is Cmd+C without Control, which copies without exiting.
fn is_cmd_copy_chord(key: crossterm::event::KeyEvent) -> bool {
    matches!(key.code, KeyCode::Char('c') | KeyCode::Char('C'))
        && key.modifiers.contains(KeyModifiers::SUPER)
        && !key.modifiers.contains(KeyModifiers::CONTROL)
}

/// Copy the live transcript or composer selection, if there is one.
///
/// Ctrl+C is both a copy binding and the first half of the double-press exit,
/// so this is an action the exit path performs rather than a branch that
/// consumes the key. Returns whether anything was actually copied.
async fn copy_live_selection(
    app_state: &Arc<Mutex<AppState>>,
    transcript: &TranscriptState,
) -> bool {
    copy_live_selection_with(
        app_state,
        transcript,
        terminal_agent::clipboard::copy_to_clipboard,
    )
    .await
}

async fn copy_live_selection_with(
    app_state: &Arc<Mutex<AppState>>,
    transcript: &TranscriptState,
    copy: impl FnOnce(&str) -> terminal_agent::clipboard::ClipboardCopyStatus,
) -> bool {
    let composer_text = app_state.lock().await.composer_selected_text();
    if let Some(text) = composer_text {
        report_selection_copy(app_state, &text, copy).await;
        return true;
    }
    let selection = if transcript.panel_selection_area.is_some() {
        &transcript.panel_selection
    } else {
        &transcript.selection
    };
    match selection.selected_text() {
        Some(text) => {
            report_selection_copy(app_state, &text, copy).await;
            true
        }
        None => {
            if selection.is_keyboard_mode() {
                app_state
                    .lock()
                    .await
                    .set_transient_notice("Nothing selected to copy");
                true
            } else {
                false
            }
        }
    }
}

/// Handle Ctrl+C once, for both of its meanings.
///
/// A selection owns this chord so it can be copied, which previously meant the
/// key was consumed before the exit check ever ran: with any live selection the
/// double-press exit was unreachable, and a pinned selection survives an entire
/// turn. Copying is therefore an action here instead of a competing early
/// return, so press one both copies and arms, and press two exits.
async fn handle_copy_or_exit_chord(
    app_state: &Arc<Mutex<AppState>>,
    transcript: &TranscriptState,
) -> InputFlow {
    if copy_live_selection(app_state, transcript).await {
        app_state.lock().await.request_redraw();
    }
    if terminal_agent::app::handle_ctrl_c(app_state).await {
        return InputFlow::Exit { update: false };
    }
    InputFlow::ContinueIteration
}

async fn handle_cmd_copy_chord_with(
    app_state: &Arc<Mutex<AppState>>,
    transcript: &TranscriptState,
    copy: impl FnOnce(&str) -> terminal_agent::clipboard::ClipboardCopyStatus,
) -> InputFlow {
    app_state.lock().await.clear_ctrl_c_exit_arming();
    if copy_live_selection_with(app_state, transcript, copy).await {
        app_state.lock().await.request_redraw();
    }
    InputFlow::ContinueIteration
}

async fn handle_cmd_copy_chord(
    app_state: &Arc<Mutex<AppState>>,
    transcript: &TranscriptState,
) -> InputFlow {
    handle_cmd_copy_chord_with(
        app_state,
        transcript,
        terminal_agent::clipboard::copy_to_clipboard,
    )
    .await
}

#[path = "input_dispatch.rs"]
mod dispatch;
pub(super) use dispatch::*;
#[cfg(test)]
#[path = "input_tests.rs"]
mod tests;
