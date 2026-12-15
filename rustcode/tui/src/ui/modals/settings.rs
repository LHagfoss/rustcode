use super::*;

pub(in crate::ui) fn render_verbosity_picker_modal(
    f: &mut Frame,
    state: &RenderSnapshot,
    input_area: ratatui::layout::Rect,
) {
    let choices = [
        (
            "Low",
            rustcode::controller::Verbosity::Low,
            "Runs of tool calls fold into one row · click opens",
        ),
        (
            "High",
            rustcode::controller::Verbosity::High,
            "Tool calls only · click or ctrl+o opens output",
        ),
        (
            "Edits",
            rustcode::controller::Verbosity::Edits,
            "Like low · file edits stay open · ctrl+d toggles",
        ),
    ];
    render_choice_picker(
        f,
        input_area,
        VERBOSITY_PICKER_HEIGHT,
        2,
        "Output verbosity",
        state.modal_picker_index(),
        choices
            .iter()
            .map(|(name, level, desc)| (*name, *desc, *state.verbosity() == *level)),
        false,
        STANDARD_PICKER_FOOTER,
    );
}

pub(in crate::ui) fn render_yolo_picker_modal(
    f: &mut Frame,
    state: &RenderSnapshot,
    input_area: ratatui::layout::Rect,
) {
    let choices = [
        (
            "On",
            true,
            "Auto-confirm tool executions without prompting (YOLO)",
        ),
        (
            "Off",
            false,
            "Prompt for confirmation before executing mutating tools",
        ),
    ];
    render_choice_picker(
        f,
        input_area,
        YOLO_PICKER_HEIGHT,
        2,
        "Automatic tool confirmation",
        state.modal_picker_index(),
        choices
            .iter()
            .map(|(name, val, desc)| (*name, *desc, state.auto_confirm() == *val)),
        false,
        STANDARD_PICKER_FOOTER,
    );
}

/// The `/scroll-speed` panel: one value, stepped with the arrow keys, drawn
/// as a number and a bar so the choice reads at a glance.
pub(in crate::ui) fn render_scroll_speed_picker_modal(
    f: &mut Frame,
    state: &RenderSnapshot,
    input_area: ratatui::layout::Rect,
) {
    let inner_area = open_modal_panel(f, input_area, SCROLL_SPEED_PICKER_HEIGHT);
    let width = inner_area.width as usize;
    let range = rustcode::controller::SCROLL_LINES_RANGE;
    let max = usize::from(*range.end());
    let selected = state
        .modal_picker_index()
        .clamp(usize::from(*range.start()), max);
    let current = usize::from(rustcode::controller::effective_scroll_lines(
        state.config().scroll_lines,
    ));

    let header = modal_header_line(width, "Scroll speed", "esc");

    let value = format!(
        "{selected} line{} per wheel tick",
        if selected == 1 { "" } else { "s" }
    );
    let badge = if selected == current { "(active)" } else { "" };
    let value_line = Line::from(vec![
        Span::styled("‹ ", Style::default().fg(COLOR_MUTED())),
        Span::styled(
            value.clone(),
            Style::default()
                .fg(COLOR_PRIMARY())
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled(" ›", Style::default().fg(COLOR_MUTED())),
        Span::raw(" ".repeat(picker_row_padding(width, &format!("‹ {value} ›"), badge))),
        Span::styled(badge, Style::default().fg(COLOR_MUTED())),
    ]);

    let bar_width = max.min(width);
    let filled = selected * bar_width / max;
    let bar_line = Line::from(vec![
        Span::styled("■".repeat(filled), Style::default().fg(COLOR_PRIMARY())),
        Span::styled(
            "·".repeat(bar_width.saturating_sub(filled)),
            Style::default().fg(COLOR_MUTED()),
        ),
    ]);

    let hint = Line::from(Span::styled(
        "Your terminal sets how many ticks a wheel notch sends (kitty: touch_scroll_multiplier).",
        Style::default().fg(COLOR_MUTED()),
    ));
    let footer = Line::from(vec![
        Span::styled("adjust ", Style::default().fg(COLOR_TEXT())),
        Span::styled("←/→   ", Style::default().fg(COLOR_MUTED())),
        Span::styled("save ", Style::default().fg(COLOR_TEXT())),
        Span::styled("enter   ", Style::default().fg(COLOR_MUTED())),
        Span::styled("cancel ", Style::default().fg(COLOR_TEXT())),
        Span::styled("esc", Style::default().fg(COLOR_MUTED())),
    ]);
    let lines = vec![
        header,
        Line::default(),
        value_line,
        bar_line,
        Line::default(),
        hint,
        Line::default(),
        footer,
    ];
    f.render_widget(
        Paragraph::new(lines).style(Style::default().bg(COLOR_PANEL())),
        inner_area,
    );
}
