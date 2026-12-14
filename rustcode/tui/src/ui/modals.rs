//! Modal, popup, picker and welcome-screen rendering for the TUI.
//!
//! Extracted from `ui/mod.rs`. Shared colour constants and small helpers
//! (`get_themed_style`, `model_label`, `count_input_lines`) live in the parent
//! module and are pulled in via the `super::*` glob; diff highlighting comes
//! from the sibling `highlight` module.

use super::highlight::{highlight_diff_line, highlight_shell_command};
use super::*;
use crate::inline_terminal::Frame;
use crate::runtime::events::AppEvent;
#[cfg(test)]
use crossterm::event::KeyModifiers;
use crossterm::event::{KeyCode, KeyEvent};
use ratatui::{
    layout::{Constraint, Direction, Layout, Margin},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Borders, Clear, Paragraph, Wrap},
};
#[cfg(test)]
use rustcode::controller::RenderState;
use rustcode::controller::{ApprovalDecision, PendingQuestion, QuestionAnswer};
use unicode_width::{UnicodeWidthChar, UnicodeWidthStr};

mod advanced_settings;
mod confirmation;
mod context;
mod navigation;
mod panel;
mod question;
mod settings;
mod tasks;

#[cfg(test)]
mod tests;

pub(in crate::ui) use advanced_settings::{
    render_effort_picker_modal, render_protocol_picker_modal, render_thinking_picker_modal,
    render_update_prompt_modal,
};
pub(in crate::ui) use confirmation::{question_height, render_tool_confirmation_modal};
#[cfg(test)]
pub(super) use context::calculate_context_breakdown;
pub(in crate::ui) use context::{
    panel_selection_surface, render_context_modal, render_session_modal, render_stats_modal,
    render_status_modal, render_theme_picker_modal,
};
pub use navigation::{PALETTE_ITEMS, PaletteItem};
pub(in crate::ui) use navigation::{
    render_command_picker_modal, render_history_picker_modal, render_mcp_config_modal,
    render_model_picker_modal, render_skills_panel_modal, render_subagent_picker_modal,
    tool_confirmation_height,
};
#[cfg(test)]
pub(super) use panel::COMMAND_PANEL_HEIGHT;
#[cfg(test)]
pub(in crate::ui) use panel::OVER_THRESHOLD_PCT;
pub(in crate::ui) use panel::{
    HIGH_USAGE_PCT, PanelEmphasis, context_category_colors, emphasis_for_share, panel_line,
    panel_value_spans, render_command_panel,
};
pub(in crate::ui) use question::render_question_modal;
pub(in crate::ui) use settings::{
    render_scroll_speed_picker_modal, render_verbosity_picker_modal, render_yolo_picker_modal,
};
pub(in crate::ui) use tasks::render_tasks_panel_modal;

pub(crate) fn approval_event_for_key(
    key: KeyEvent,
    selected: usize,
    rememberable_prefix: Option<&str>,
    forbidden_prefix: Option<&str>,
) -> Option<AppEvent> {
    let decision = match key.code {
        KeyCode::Char('y') | KeyCode::Char('Y') => ApprovalDecision::Approve,
        KeyCode::Char('a') | KeyCode::Char('A') => ApprovalDecision::ApproveAll,
        KeyCode::Char('r') | KeyCode::Char('R') => {
            ApprovalDecision::ApproveAndRemember(rememberable_prefix?.to_owned())
        }
        KeyCode::Char('f') | KeyCode::Char('F') => {
            ApprovalDecision::ForbidAndRemember(forbidden_prefix?.to_owned())
        }
        KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => ApprovalDecision::Deny,
        KeyCode::Enter => {
            if selected == 0 {
                ApprovalDecision::Approve
            } else if selected == 1 {
                ApprovalDecision::Deny
            } else if selected == 2 && rememberable_prefix.is_some() {
                ApprovalDecision::ApproveAndRemember(rememberable_prefix?.to_owned())
            } else {
                ApprovalDecision::ForbidAndRemember(forbidden_prefix?.to_owned())
            }
        }
        _ => return None,
    };
    Some(AppEvent::ApprovalDecision(decision))
}

pub(crate) fn question_custom_answer_event(question: &PendingQuestion) -> AppEvent {
    let answer = question.custom_input.as_deref().unwrap_or_default().trim();
    let answer = if answer.is_empty() {
        "No response provided"
    } else {
        answer
    };
    AppEvent::AnswerQuestion(QuestionAnswer::Custom(answer.to_owned()))
}

pub(crate) fn question_answer_event(question: &PendingQuestion) -> Option<AppEvent> {
    if question.selected > question.options.len() {
        return None;
    }
    let answer = question.display_answer();
    if answer.is_empty() {
        return None;
    }
    Some(AppEvent::AnswerQuestion(QuestionAnswer::Selected(answer)))
}

pub(crate) fn question_cancel_event() -> AppEvent {
    AppEvent::AnswerQuestion(QuestionAnswer::Cancelled)
}

#[cfg(test)]
pub(super) fn render_popup_menu(
    f: &mut Frame,
    state: &RenderSnapshot,
    filtered_cmds: &[&CommandInfo],
    area: ratatui::layout::Rect,
) {
    let rows: Vec<(&str, &str)> = filtered_cmds
        .iter()
        .map(|command| (command.name, command.desc))
        .collect();
    render_popup_rows(f, state, &rows, &state.input_buffer(), area);
}

/// Paint the slash completion menu: one `(name, description)` row per command
/// or argument value, with the characters matching `search` marked.
pub(super) fn render_popup_rows(
    f: &mut Frame,
    state: &RenderSnapshot,
    rows: &[(&str, &str)],
    search: &str,
    area: ratatui::layout::Rect,
) {
    // Scroll the menu while keeping the selected command in the space above
    // the composer. A zero-height area never paints over the input.
    let max_rows = area.height as usize;
    if max_rows == 0 || area.width == 0 {
        return;
    }
    let selected = state.active_suggestion_index().unwrap_or(0);
    let offset = if selected >= max_rows {
        selected + 1 - max_rows
    } else {
        0
    };

    f.render_widget(Clear, area);
    let mut popup_lines = Vec::new();
    let name_width = rows
        .iter()
        .map(|(name, _)| name.width())
        .max()
        .unwrap_or(0)
        .min(picker_column_budget(area.width as usize, 0));
    for (idx, (row_name, row_desc)) in rows.iter().enumerate().skip(offset).take(max_rows) {
        let is_selected = state
            .active_suggestion_index()
            .map(|i| i == idx)
            .unwrap_or(false);

        // The command and description share a row, with the whole selected row
        // highlighted like Codex's completion menu. The gap between the two
        // columns is the shared picker gap, so this menu measures its rows with
        // the same rule as the inline pickers (#1528).
        let marker = if is_selected { "› " } else { "  " };
        let name = format!("{:<name_width$}", truncate_to_width(row_name, name_width));
        let description_width = (area.width as usize)
            .saturating_sub(PICKER_MARKER_WIDTH + name_width + PICKER_COLUMN_GAP);
        let desc_text = truncate_to_width(row_desc, description_width);
        let padding_len = description_width.saturating_sub(desc_text.width());
        let background = if is_selected {
            COLOR_PRIMARY()
        } else {
            COLOR_PANEL()
        };
        let foreground = if is_selected {
            Color::Black
        } else {
            COLOR_TEXT()
        };
        let modifier = if is_selected {
            Modifier::BOLD
        } else {
            Modifier::empty()
        };
        // The matched characters of the command name are marked in place, so a
        // fuzzy hit shows why it matched. The selected row is already marked in
        // full by its background, so it needs no match marking (#1588).
        let name_style = Style::default()
            .fg(foreground)
            .bg(background)
            .add_modifier(modifier);
        let mut spans = vec![Span::styled(marker.to_owned(), name_style)];
        spans.extend(highlight_match_spans(
            &name,
            if is_selected { "" } else { search },
            name_width,
            name_style,
        ));
        spans.push(Span::styled(" ".repeat(PICKER_COLUMN_GAP), name_style));
        spans.push(Span::styled(
            desc_text,
            Style::default()
                .fg(if is_selected {
                    Color::Black
                } else {
                    COLOR_MUTED()
                })
                .bg(background)
                .add_modifier(modifier),
        ));
        spans.push(Span::styled(
            " ".repeat(padding_len),
            Style::default().bg(background),
        ));
        popup_lines.push(Line::from(spans));
    }
    f.render_widget(
        Paragraph::new(popup_lines).style(Style::default().bg(COLOR_PANEL())),
        area,
    );
}

/// True when a panel row matches its search field, using the shared fuzzy rule
/// so a typo or a subsequence still finds the row (#1588).
pub(super) fn panel_row_matches(text: &str, search: &str) -> bool {
    rustcode::controller::fuzzy_matches(text, search)
}

/// Split `text` into spans with the characters that matched `search` marked in
/// the primary color, so a fuzzy hit shows why it matched instead of appearing
/// out of nowhere (#1588). `max_width` truncates the text the way
/// [`truncate_to_width`] does, keeping the marked positions valid because
/// truncation keeps a prefix.
///
/// A query of one character marks nothing: it would light up the same character
/// in every row and tell the reader nothing. Callers pass an empty search for
/// the selected row, which already marks itself in full.
pub(super) fn highlight_match_spans(
    text: &str,
    search: &str,
    max_width: usize,
    base: Style,
) -> Vec<Span<'static>> {
    if search.trim_start_matches('/').chars().take(2).count() < 2 {
        return vec![Span::styled(truncate_to_width(text, max_width), base)];
    }
    let Some(positions) = rustcode::controller::fuzzy_match_positions(text, search) else {
        return vec![Span::styled(truncate_to_width(text, max_width), base)];
    };
    let marked = base.fg(COLOR_PRIMARY()).add_modifier(Modifier::BOLD);
    let mut spans = Vec::new();
    let mut run = String::new();
    let mut run_marked = false;
    let mut used = 0;
    let mut truncated = false;
    for (index, character) in text.chars().enumerate() {
        let width = UnicodeWidthChar::width(character).unwrap_or(0);
        if used + width > max_width.saturating_sub(usize::from(text.width() > max_width)) {
            truncated = true;
            break;
        }
        let is_marked = positions.contains(&index);
        if is_marked != run_marked && !run.is_empty() {
            spans.push(Span::styled(
                std::mem::take(&mut run),
                if run_marked { marked } else { base },
            ));
        }
        run_marked = is_marked;
        run.push(character);
        used += width;
    }
    if !run.is_empty() {
        spans.push(Span::styled(run, if run_marked { marked } else { base }));
    }
    if truncated {
        spans.push(Span::styled("…", base));
    }
    if spans.is_empty() {
        spans.push(Span::styled(String::new(), base));
    }
    spans
}

fn truncate_to_width(text: &str, max_width: usize) -> String {
    if text.width() <= max_width {
        return text.to_owned();
    }
    if max_width == 0 {
        return String::new();
    }

    let budget = max_width.saturating_sub(1);
    let mut output = String::new();
    let mut used = 0;
    for character in text.chars() {
        let char_width = UnicodeWidthChar::width(character).unwrap_or(0);
        if used + char_width > budget {
            break;
        }
        used += char_width;
        output.push(character);
    }
    output.push('…');
    output
}

pub(super) fn render_at_popup_menu(
    f: &mut Frame,
    state: &RenderSnapshot,
    file_matches: &[String],
    area: ratatui::layout::Rect,
) {
    let max_rows = area.height as usize;
    if max_rows == 0 || area.width == 0 {
        return;
    }
    let selected = state.active_suggestion_index().unwrap_or(0);
    let offset = if selected >= max_rows {
        selected + 1 - max_rows
    } else {
        0
    };

    f.render_widget(Clear, area);

    let mut popup_lines = Vec::new();
    for (i, file) in file_matches.iter().skip(offset).take(max_rows).enumerate() {
        let is_selected = selected == (offset + i);
        let marker = if is_selected { "› " } else { "  " };
        let left_text = truncate_to_width(&format!("{marker}{file}"), area.width as usize);
        let padding_len = (area.width as usize).saturating_sub(left_text.width());
        let background = if is_selected {
            COLOR_PRIMARY()
        } else {
            COLOR_PANEL()
        };
        let line = Line::from(vec![
            Span::styled(
                left_text,
                Style::default()
                    .fg(if is_selected {
                        Color::Black
                    } else {
                        COLOR_TEXT()
                    })
                    .bg(background)
                    .add_modifier(if is_selected {
                        Modifier::BOLD
                    } else {
                        Modifier::empty()
                    }),
            ),
            Span::styled(" ".repeat(padding_len), Style::default().bg(background)),
        ]);
        popup_lines.push(line);
    }
    f.render_widget(
        Paragraph::new(popup_lines).style(Style::default().bg(COLOR_PANEL())),
        area,
    );
}

#[derive(Clone)]
pub struct PickerItem {
    pub name: String,
    pub desc: String,
}

/// Model picker rows for the current config profiles, filtered by the
/// active search string. Shared by rendering (ui) and selection (main).
/// The filter uses the shared fuzzy rule, so a typo still finds its profile
/// and the row list agrees with the engine's selection rule (#1588).
pub fn get_filtered_picker_items(state: &RenderSnapshot) -> Vec<PickerItem> {
    rustcode::controller::filtered_model_picker_profiles(
        &state.config().models,
        state.model_picker_search(),
    )
    .iter()
    .map(|p| PickerItem {
        name: p.name.clone(),
        desc: p.model.clone(),
    })
    .collect()
}

/// Panel heights for the inline modals anchored above the composer. Each
/// modal renders within its own bound; `open_modal_max_height` reserves the
/// same number of rows so the transcript stays visible above the panel.
pub(super) const MODEL_PICKER_HEIGHT: u16 = 14;
pub(super) const HISTORY_PICKER_HEIGHT: u16 = 14;
pub(super) const HISTORY_CONFIRM_HEIGHT: u16 = 10;
pub(super) const SUBAGENT_PICKER_HEIGHT: u16 = 18;
pub(super) const TASKS_PANEL_HEIGHT: u16 = 18;
pub(super) const MCP_CONFIG_HEIGHT: u16 = 14;
pub(super) const SKILLS_PANEL_HEIGHT: u16 = 16;
pub(super) const COMMAND_PICKER_HEIGHT: u16 = 14;
pub(super) const THEME_PICKER_HEIGHT: u16 = 12;
/// Header and padding plus eight legend rows, the reserves line and the grid.
pub(super) const CONTEXT_MODAL_HEIGHT: u16 = 15;
/// Header, provider/account, model/session/messages, optional token line and
/// one-row padding above and below the panel.
pub(super) const STATUS_MODAL_HEIGHT: u16 = 10;
/// Header, provider usage and help, local turn tokens, optional latency, and
/// monthly totals, plus panel padding.
pub(super) const STATS_MODAL_HEIGHT: u16 = 16;
/// Rows one subscription quota window adds to the usage panel: label, bar,
/// reset time, and a blank separator.
pub(super) const STATS_QUOTA_WINDOW_ROWS: u16 = 4;

/// Usage panel height: the local totals, plus a block per reported
/// subscription quota window. The blocks and the blank row above them replace
/// the two-row usage hint.
pub(super) fn stats_modal_height(state: &RenderSnapshot) -> u16 {
    let windows = state.provider_rate_limits().map_or(0, |limits| {
        u16::from(limits.primary.is_some()) + u16::from(limits.secondary.is_some())
    });
    // Padding, header and blank row, two provider rows, the two-row usage
    // hint, turn and session totals, the billing note, a blank row and the
    // monthly heading (or its placeholder), then whatever this session adds.
    // The panel never shrinks below its long-standing height, so a short
    // terminal keeps the transcript rows it had.
    let months = state.stats_usage_history().len().min(4) as u16;
    let rows = 13 + u16::from(state.response_time().is_some()) + months;
    let base = rows.max(STATS_MODAL_HEIGHT);
    if windows == 0 {
        base
    } else {
        base + windows * STATS_QUOTA_WINDOW_ROWS - 1
    }
}
/// Header, blank row, id/model/messages, the context and token budget rows
/// and the one-row padding above and below the panel.
pub(super) const SESSION_MODAL_HEIGHT: u16 = 10;
pub(super) const UPDATE_PROMPT_HEIGHT: u16 = 14;
pub(super) const VERBOSITY_PICKER_HEIGHT: u16 = 10;
pub(super) const YOLO_PICKER_HEIGHT: u16 = 10;
pub(super) const THINKING_PICKER_HEIGHT: u16 = 10;
pub(super) const EFFORT_PICKER_HEIGHT: u16 = 14;
pub(super) const PROTOCOL_PICKER_HEIGHT: u16 = 10;
/// Header, blank, value and bar, blank, hint, blank, footer, plus padding.
pub(super) const SCROLL_SPEED_PICKER_HEIGHT: u16 = 10;

/// Smallest usable panel, so a modal never collapses to a title bar when the
/// terminal is short.
pub(super) const MIN_MODAL_HEIGHT: u16 = 4;

/// Cells a picker row spends on the `› ` / `  ` selection marker.
const PICKER_MARKER_WIDTH: usize = 2;

/// Cells between the primary (name) and secondary (description) column of a
/// picker row. Every inline picker uses this gap, so the two columns line up
/// across the whole picker family (#1528).
const PICKER_COLUMN_GAP: usize = 3;

/// Column budget for a picker row whose secondary column needs `secondary`
/// cells, given the frame width the row must fit inside.
///
/// The primary column is truncated to this budget rather than wrapped, so a row
/// never outgrows its frame no matter how long the name or description is.
/// Single owner of the marker-plus-gap reservation: the inline pickers and the
/// popup menu all derive their name column from here (#1528).
pub(super) fn picker_column_budget(frame_width: usize, secondary: usize) -> usize {
    frame_width.saturating_sub(secondary + PICKER_MARKER_WIDTH + PICKER_COLUMN_GAP)
}

/// Cells between the title and the right-hand hint on a picker header row.
/// Saturates to zero when the pair already fills the row, so a header is never
/// built wider than its frame.
pub(super) fn picker_header_padding(frame_width: usize, title: &str, right: &str) -> usize {
    frame_width.saturating_sub(title.width() + right.width())
}

/// Cells between the primary and secondary halves of a picker row. Saturates to
/// zero when the two halves already fill the row.
pub(super) fn picker_row_padding(frame_width: usize, primary: &str, secondary: &str) -> usize {
    frame_width.saturating_sub(primary.width() + secondary.width())
}

/// First row of the `list_height`-row window that keeps `selected` visible.
///
/// Aims a third of a screen above the selection so the rows below stay legible
/// without hiding the selection itself. Single owner of the list-window rule:
/// every scrollable inline picker scrolls by this (#1528).
pub(super) fn picker_list_window(selected: usize, total: usize, list_height: usize) -> u16 {
    if total <= list_height {
        return 0;
    }
    let ideal = selected.saturating_sub(list_height / 3);
    let lo = selected.saturating_sub(list_height.saturating_sub(1));
    let hi = selected.min(total - list_height);
    ideal.clamp(lo, hi) as u16
}

/// Panel height the currently open modal claims above the composer. Callers
/// reserve these rows in the chat area so the panel overlays blank space
/// instead of painting over transcript text.
pub(super) fn open_modal_max_height(state: &RenderSnapshot) -> u16 {
    let height = if state.show_model_picker() {
        MODEL_PICKER_HEIGHT
    } else if state.show_theme_picker() {
        THEME_PICKER_HEIGHT
    } else if state.show_command_picker() {
        COMMAND_PICKER_HEIGHT
    } else if state.show_history_picker() {
        if state.pending_delete_session_idx().is_some() {
            HISTORY_CONFIRM_HEIGHT
        } else {
            HISTORY_PICKER_HEIGHT
        }
    } else if state.show_subagent_picker() {
        SUBAGENT_PICKER_HEIGHT
    } else if state.tasks_panel().is_some() {
        TASKS_PANEL_HEIGHT
    } else if state.command_panel().is_some() {
        18
    } else if state.show_context_modal() {
        CONTEXT_MODAL_HEIGHT
    } else if state.show_status_modal() {
        STATUS_MODAL_HEIGHT
    } else if state.show_stats_modal() {
        stats_modal_height(state)
    } else if state.show_session_modal() {
        SESSION_MODAL_HEIGHT
    } else if state.show_update_prompt() {
        UPDATE_PROMPT_HEIGHT
    } else if state.show_mcp_config() {
        MCP_CONFIG_HEIGHT
    } else if state.skills_panel().is_some() {
        SKILLS_PANEL_HEIGHT
    } else {
        match state.settings_picker() {
            Some(rustcode::controller::SettingsPicker::Verbosity) => VERBOSITY_PICKER_HEIGHT,
            Some(rustcode::controller::SettingsPicker::Thinking) => THINKING_PICKER_HEIGHT,
            Some(rustcode::controller::SettingsPicker::Effort) => EFFORT_PICKER_HEIGHT,
            Some(rustcode::controller::SettingsPicker::Protocol) => PROTOCOL_PICKER_HEIGHT,
            Some(rustcode::controller::SettingsPicker::Yolo) => YOLO_PICKER_HEIGHT,
            Some(rustcode::controller::SettingsPicker::ScrollSpeed) => SCROLL_SPEED_PICKER_HEIGHT,
            _ => return 0,
        }
    };
    height.max(MIN_MODAL_HEIGHT)
}

/// Bounded panel for an inline modal, anchored directly above the chat input
/// box (`input_area`) and never taller than the space available there.
pub(super) fn input_anchor_rect(
    f: &Frame,
    input_area: ratatui::layout::Rect,
    max_height: u16,
) -> ratatui::layout::Rect {
    let viewport = f.area();
    let width = input_area
        .width
        .min(viewport.width.saturating_sub(input_area.x));
    let available_h = input_area.y.saturating_sub(viewport.y);
    let height = max_height
        .min(available_h)
        .max(MIN_MODAL_HEIGHT.min(available_h));
    let x = input_area.x;
    let y = input_area.y.saturating_sub(height);
    ratatui::layout::Rect::new(x, y, width, height)
}

fn render_padded_panel(f: &mut Frame, area: ratatui::layout::Rect) -> ratatui::layout::Rect {
    render_padded_panel_with_color(f, area, COLOR_PANEL())
}

fn render_padded_panel_with_color(
    f: &mut Frame,
    area: ratatui::layout::Rect,
    panel: Color,
) -> ratatui::layout::Rect {
    f.render_widget(Clear, area);
    f.render_widget(Block::default().style(Style::default().bg(panel)), area);
    area.inner(Margin {
        vertical: 1,
        horizontal: 0,
    })
}

pub(super) const STANDARD_PICKER_FOOTER: &[(&str, &str)] = &[
    ("select ", "↑/↓   "),
    ("confirm ", "enter   "),
    ("cancel ", "esc"),
];

pub(super) fn open_modal_panel(
    f: &mut Frame,
    input_area: ratatui::layout::Rect,
    height: u16,
) -> ratatui::layout::Rect {
    let modal_area = input_anchor_rect(f, input_area, height);
    f.render_widget(Clear, modal_area);
    f.render_widget(
        Block::default().style(Style::default().bg(COLOR_PANEL())),
        modal_area,
    );
    modal_area.inner(Margin {
        vertical: 1,
        horizontal: 2,
    })
}

pub(super) fn modal_header_line(width: usize, title: &str, right: &str) -> Line<'static> {
    let padding = picker_header_padding(width, title, right);
    Line::from(vec![
        Span::styled(
            title.to_owned(),
            Style::default()
                .fg(COLOR_TEXT())
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(" ".repeat(padding), Style::default()),
        Span::styled(right.to_owned(), Style::default().fg(COLOR_MUTED())),
    ])
}

pub(super) fn render_modal_header(
    f: &mut Frame,
    area: ratatui::layout::Rect,
    title: &str,
    right: &str,
) {
    let line = modal_header_line(area.width as usize, title, right);
    f.render_widget(
        Paragraph::new(line).style(Style::default().bg(COLOR_PANEL())),
        area,
    );
}

pub(super) fn render_modal_footer(
    f: &mut Frame,
    area: ratatui::layout::Rect,
    hints: &[(&str, &str)],
) {
    let mut spans = Vec::with_capacity(hints.len() * 2);
    for (label, key) in hints {
        spans.push(Span::styled(*label, Style::default().fg(COLOR_TEXT())));
        spans.push(Span::styled(*key, Style::default().fg(COLOR_MUTED())));
    }
    f.render_widget(
        Paragraph::new(Line::from(spans)).style(Style::default().bg(COLOR_PANEL())),
        area,
    );
}

pub(super) fn render_picker_frame(
    f: &mut Frame,
    input_area: ratatui::layout::Rect,
    height: u16,
    min_body: u16,
    title: &str,
) -> (ratatui::layout::Rect, [ratatui::layout::Rect; 4]) {
    let inner = open_modal_panel(f, input_area, height);
    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Min(min_body),
            Constraint::Length(1),
        ])
        .split(inner);
    render_modal_header(f, chunks[0], title, "esc");
    (inner, [chunks[0], chunks[1], chunks[2], chunks[3]])
}

pub(super) fn picker_row_line(
    width: usize,
    name: &str,
    desc: &str,
    selected: bool,
) -> Line<'static> {
    let left_text = if selected {
        format!("› {name}")
    } else {
        format!("  {name}")
    };
    let padding = picker_row_padding(width, &left_text, desc);
    if selected {
        let hover = Style::default().fg(COLOR_TEXT()).bg(COLOR_HOVER_BG());
        Line::from(vec![
            Span::styled(left_text, hover.add_modifier(Modifier::BOLD)),
            Span::styled(" ".repeat(padding), hover),
            Span::styled(desc.to_owned(), hover),
        ])
    } else {
        Line::from(vec![
            Span::styled(left_text, Style::default().fg(COLOR_TEXT())),
            Span::styled(" ".repeat(padding), Style::default()),
            Span::styled(desc.to_owned(), Style::default().fg(COLOR_MUTED())),
        ])
    }
}

pub(super) fn render_scrollable_picker_list(
    f: &mut Frame,
    area: ratatui::layout::Rect,
    lines: Vec<Line<'static>>,
    selected_idx: usize,
) {
    let scroll_y = picker_list_window(selected_idx, lines.len(), area.height as usize);
    f.render_widget(
        Paragraph::new(lines)
            .scroll((scroll_y, 0))
            .style(Style::default().bg(COLOR_PANEL())),
        area,
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) fn render_choice_picker<N, D, I>(
    f: &mut Frame,
    input_area: ratatui::layout::Rect,
    height: u16,
    min_body: u16,
    title: &str,
    selected_idx: usize,
    choices: I,
    scroll: bool,
    footer: &[(&str, &str)],
) where
    N: AsRef<str>,
    D: AsRef<str>,
    I: IntoIterator<Item = (N, D, bool)>,
{
    let (inner, chunks) = render_picker_frame(f, input_area, height, min_body, title);
    let items: Vec<_> = choices.into_iter().collect();
    let selected = selected_idx.min(items.len().saturating_sub(1));
    let width = inner.width as usize;
    let lines: Vec<Line<'static>> = items
        .iter()
        .enumerate()
        .map(|(idx, (name, desc, is_active))| {
            let full_desc = if *is_active {
                format!("{} (active)", desc.as_ref())
            } else {
                desc.as_ref().to_owned()
            };
            picker_row_line(width, name.as_ref(), &full_desc, selected == idx)
        })
        .collect();
    if scroll {
        render_scrollable_picker_list(f, chunks[2], lines, selected);
    } else {
        f.render_widget(
            Paragraph::new(lines).style(Style::default().bg(COLOR_PANEL())),
            chunks[2],
        );
    }
    render_modal_footer(f, chunks[3], footer);
}

fn paint_panel_line_backgrounds(lines: &mut [Line<'static>], panel: Color) {
    for line in lines {
        line.style = line.style.patch(Style::default().bg(panel));
        for span in &mut line.spans {
            span.style = span.style.patch(Style::default().bg(panel));
        }
    }
}

pub(super) fn truncate_middle_to_width(text: &str, max_width: usize) -> String {
    let text = text.replace(['\r', '\n'], " ");
    if text.width() <= max_width {
        return text;
    }
    if max_width == 0 {
        return String::new();
    }
    if max_width == 1 {
        return "…".to_owned();
    }

    let content_width = max_width - 1;
    let tail_width = (content_width / 3).max(1);
    let head_width = content_width.saturating_sub(tail_width);
    let mut head = String::new();
    let mut used = 0;
    for character in text.chars() {
        let width = character.width().unwrap_or(0);
        if used + width > head_width {
            break;
        }
        head.push(character);
        used += width;
    }

    let mut tail = Vec::new();
    used = 0;
    for character in text.chars().rev() {
        let width = character.width().unwrap_or(0);
        if used + width > tail_width {
            break;
        }
        tail.push(character);
        used += width;
    }
    tail.reverse();
    format!("{head}…{}", tail.into_iter().collect::<String>())
}
