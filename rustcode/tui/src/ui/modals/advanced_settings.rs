use super::*;

/// Binary-local current version for the update prompt.
///
/// `env!("CARGO_PKG_VERSION")` here resolves to the shipping `rustcode-tui`
/// binary (which owns the `rustcode` binary), not the engine library, so the
/// render layer names only the shared core update leaf plus this
/// local helper instead of reaching into the engine directly.
fn current_binary_version() -> rustcode_core::update::Version {
    rustcode_core::update::parse_semver(env!("CARGO_PKG_VERSION")).unwrap_or((0, 0, 0))
}

pub(in crate::ui) fn render_thinking_picker_modal(
    f: &mut Frame,
    state: &RenderSnapshot,
    input_area: ratatui::layout::Rect,
) {
    let current = state
        .active_model_profile()
        .and_then(|prof| prof.enable_thinking);
    let choices = [
        ("On", Some(true), "Force <think> reasoning on"),
        (
            "Off",
            Some(false),
            "Skip <think> entirely (faster, no trace)",
        ),
        ("Default", None, "Leave it to the server/Modelfile"),
    ];
    render_choice_picker(
        f,
        input_area,
        THINKING_PICKER_HEIGHT,
        3,
        "Model thinking",
        state.modal_picker_index(),
        choices
            .iter()
            .map(|(name, val, desc)| (*name, *desc, current == *val)),
        false,
        STANDARD_PICKER_FOOTER,
    );
}

pub(in crate::ui) fn render_effort_picker_modal(
    f: &mut Frame,
    state: &RenderSnapshot,
    input_area: ratatui::layout::Rect,
) {
    let current = state
        .active_model_profile()
        .and_then(|prof| prof.reasoning_effort.as_deref());
    let choices = rustcode::controller::effort_choices(state.active_model_profile())
        .into_iter()
        .map(|effort| {
            let (name, desc) = match effort.as_deref() {
                None => ("Off".to_owned(), "Clear reasoning effort parameter"),
                Some("minimal") => ("Minimal".to_owned(), "Least reasoning"),
                Some("low") => ("Low".to_owned(), "Compact reasoning traces (fastest)"),
                Some("medium") => ("Medium".to_owned(), "Balanced reasoning depth"),
                Some("high") => ("High".to_owned(), "Deep reasoning analysis"),
                Some("xhigh") => ("xHigh".to_owned(), "Deepest reasoning (slowest)"),
                Some(other) => (rustcode::controller::effort_label(other), ""),
            };
            let is_current = current == effort.as_deref();
            (name, desc, is_current)
        });
    render_choice_picker(
        f,
        input_area,
        EFFORT_PICKER_HEIGHT,
        4,
        "Reasoning effort",
        state.modal_picker_index(),
        choices,
        false,
        STANDARD_PICKER_FOOTER,
    );
}

pub(in crate::ui) fn render_protocol_picker_modal(
    f: &mut Frame,
    state: &RenderSnapshot,
    input_area: ratatui::layout::Rect,
) {
    let current = state.active_tool_protocol();
    let choices = [
        (
            "ApiNative",
            rustcode::controller::ToolProtocol::ApiNative,
            "Structured API schema (`tools` field + `tool_calls` output)",
        ),
        (
            "Json",
            rustcode::controller::ToolProtocol::Json,
            "Standard JSON markdown (```tool)",
        ),
        (
            "Native",
            rustcode::controller::ToolProtocol::Native,
            "Bracketed format ([TOOL_CALLS])",
        ),
    ];
    render_choice_picker(
        f,
        input_area,
        PROTOCOL_PICKER_HEIGHT,
        3,
        "Tool protocol",
        state.modal_picker_index(),
        choices
            .iter()
            .map(|(name, val, desc)| (*name, *desc, current == *val)),
        false,
        STANDARD_PICKER_FOOTER,
    );
}

/// Render the startup Homebrew update prompt directly above the chat input.
pub(in crate::ui) fn render_update_prompt_modal(
    f: &mut Frame,
    state: &RenderSnapshot,
    input_area: ratatui::layout::Rect,
) {
    let inner_area = open_modal_panel(f, input_area, UPDATE_PROMPT_HEIGHT);
    let modal_chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Length(1),
            Constraint::Min(3),
            Constraint::Length(1),
        ])
        .split(inner_area);

    let header = Line::from(vec![
        Span::styled(
            "RustCode update available",
            Style::default()
                .fg(COLOR_TEXT())
                .add_modifier(Modifier::BOLD),
        ),
        Span::styled("  esc to skip", Style::default().fg(COLOR_MUTED())),
    ]);
    f.render_widget(
        Paragraph::new(header).style(Style::default().bg(COLOR_PANEL())),
        modal_chunks[0],
    );

    let latest = match state.update_check() {
        rustcode_core::update::UpdateState::Available(latest) => latest,
        _ => current_binary_version(),
    };
    let versions = format!(
        "v{} → v{}",
        rustcode_core::update::format_version(current_binary_version()),
        rustcode_core::update::format_version(latest)
    );
    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled("New version: ", Style::default().fg(COLOR_MUTED())),
            Span::styled(versions, Style::default().fg(COLOR_TEXT())),
        ]))
        .style(Style::default().bg(COLOR_PANEL())),
        modal_chunks[1],
    );

    let (command_label, command_text, update_action_desc) =
        if rustcode_core::update::is_brew_install() {
            (
                "Method: ",
                rustcode_core::update::HARNESS_BREW_UPGRADE_COMMAND,
                "run Homebrew and restart rustcode",
            )
        } else {
            (
                "Method: ",
                "GitHub Releases (in-place update)",
                "download update and restart rustcode",
            )
        };

    f.render_widget(
        Paragraph::new(Line::from(vec![
            Span::styled(command_label, Style::default().fg(COLOR_MUTED())),
            Span::styled(command_text, Style::default().fg(COLOR_PRIMARY())),
        ]))
        .style(Style::default().bg(COLOR_PANEL())),
        modal_chunks[2],
    );

    let options = [
        ("Update now", update_action_desc),
        ("Skip", "do not update this time"),
        ("Skip until next version", "hide this version for this run"),
    ];
    let selected = state.update_prompt_index().min(options.len() - 1);
    let width = inner_area.width as usize;
    let option_lines: Vec<Line<'static>> = options
        .iter()
        .enumerate()
        .map(|(index, (label, description))| {
            picker_row_line(width, label, description, index == selected)
        })
        .collect();
    f.render_widget(
        Paragraph::new(option_lines).style(Style::default().bg(COLOR_PANEL())),
        modal_chunks[4],
    );

    render_modal_footer(
        f,
        modal_chunks[5],
        &[
            ("select ", "↑/↓   "),
            ("confirm ", "enter   "),
            ("skip ", "esc"),
        ],
    );
}
