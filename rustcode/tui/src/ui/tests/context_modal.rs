use super::*;

fn render_context_modal_to_text(state: &RenderState, width: u16, height: u16) -> String {
    render_context_modal_to_buffer(state, width, height)
        .iter()
        .map(|row| {
            row.iter()
                .map(|cell| cell.symbol.as_str())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// One rendered cell: symbol plus the colours and modifiers the panel painted
/// it with. `/context` is a colour change, so assertions and screenshots both
/// need the appearance, not just the glyphs.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RenderedCell {
    symbol: String,
    fg: ratatui::style::Color,
    bg: ratatui::style::Color,
    modifier: ratatui::style::Modifier,
}

/// Render `/context` into a `TestBackend` and keep each cell's appearance.
/// This is what makes a real image of the panel possible without a PTY: the
/// buffer carries truecolor `Color::Rgb` values, which `buffer_to_ansi` turns
/// into escape sequences and a screenshot turns into pixels.
fn render_context_modal_to_buffer(
    state: &RenderState,
    width: u16,
    height: u16,
) -> Vec<Vec<RenderedCell>> {
    use crate::inline_terminal::InlineTerminal as Terminal;
    use ratatui::{backend::TestBackend, layout::Rect};

    let snapshot = render_snapshot(&state);
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal
        .draw(|frame| {
            crate::ui::modals::render_context_modal(
                frame,
                &snapshot,
                Rect::new(0, height.saturating_sub(3), width, 3),
            );
        })
        .unwrap();

    let buffer = terminal.backend().buffer();
    (0..height)
        .map(|row| {
            (0..width)
                .map(|column| {
                    let cell = &buffer[(column, row)];
                    RenderedCell {
                        symbol: cell.symbol().to_owned(),
                        fg: cell.fg,
                        bg: cell.bg,
                        modifier: cell.modifier,
                    }
                })
                .collect()
        })
        .collect()
}

/// SGR truecolor for a `Color`, falling back to `fallback` for `Reset`.
fn sgr(color: ratatui::style::Color, fallback: ratatui::style::Color) -> String {
    let ratatui::style::Color::Rgb(r, g, b) = color else {
        let ratatui::style::Color::Rgb(r, g, b) = fallback else {
            return "39".to_owned();
        };
        return format!("38;2;{r};{g};{b}");
    };
    format!("38;2;{r};{g};{b}")
}

/// CSS colour for a cell. `Reset` means "whatever the terminal paints", which
/// inside the panel is the panel surface, so it falls back to that.
fn hex(color: ratatui::style::Color, fallback: ratatui::style::Color) -> String {
    match color {
        ratatui::style::Color::Rgb(r, g, b) => format!("#{r:02x}{g:02x}{b:02x}"),
        _ => hex(fallback, ratatui::style::Color::Rgb(0, 0, 0)),
    }
}

/// Drop rows the panel never painted, so the screenshot is the panel rather
/// than the empty transcript above it.
fn crop_to_panel(rows: Vec<Vec<RenderedCell>>) -> Vec<Vec<RenderedCell>> {
    let painted = |row: &Vec<RenderedCell>| row.iter().any(|c| c.symbol != " ");
    let first = rows.iter().position(painted).unwrap_or(0);
    let last = rows.iter().rposition(painted).unwrap_or(rows.len() - 1);
    rows[first..=last].to_vec()
}

/// The rendered buffer as a truecolor ANSI block. Only used for eyeballing a
/// terminal session; the screenshot path goes through `buffer_to_html`.
fn buffer_to_ansi(rows: &[Vec<RenderedCell>], panel: ratatui::style::Color) -> String {
    let mut out = String::new();
    for row in rows {
        out.push_str(&format!(
            "\x1b[48;2;{}m",
            match panel {
                ratatui::style::Color::Rgb(r, g, b) => format!("{r};{g};{b}"),
                _ => "0;0;0".to_owned(),
            }
        ));
        for cell in row {
            out.push_str(&format!(
                "\x1b[{};{}m{}",
                sgr(cell.fg, ratatui::style::Color::Rgb(255, 255, 255)),
                match cell.bg {
                    ratatui::style::Color::Rgb(r, g, b) => format!("48;2;{r};{g};{b}"),
                    _ => "49".to_owned(),
                },
                cell.symbol
            ));
        }
        out.push_str("\x1b[0m\n");
    }
    out
}

/// The rendered buffer as a self-contained HTML page, one `<span>` per run of
/// identically-styled cells, so headless Chrome can turn it into a PNG with the
/// panel's real truecolor values.
fn buffer_to_html(rows: &[Vec<RenderedCell>], title: &str, panel: ratatui::style::Color) -> String {
    let rows = crop_to_panel(rows.to_vec());
    let rows = rows.as_slice();
    let mut body = String::new();
    for row in rows {
        body.push_str("<div class=\"row\">");
        let mut index = 0;
        while index < row.len() {
            let cell = &row[index];
            let mut end = index;
            while end < row.len()
                && row[end].fg == cell.fg
                && row[end].bg == cell.bg
                && row[end].modifier == cell.modifier
            {
                end += 1;
            }
            let text: String = row[index..end].iter().map(|c| c.symbol.as_str()).collect();
            let bold = if cell.modifier.contains(ratatui::style::Modifier::BOLD) {
                "font-weight:700;"
            } else {
                ""
            };
            body.push_str(&format!(
                "<span style=\"color:{};background:{};{bold}\">{}</span>",
                hex(cell.fg, panel),
                hex(cell.bg, panel),
                text.replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;")
                    .replace(' ', "&nbsp;")
            ));
            index = end;
        }
        body.push_str("</div>");
    }
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>{title}</title>\
<style>body{{margin:0;padding:24px;background:#000}}\
.pre{{background:{panel};padding:20px 22px;border-radius:10px;display:inline-block}}\
.row{{font-family:ui-monospace,'SF Mono',Menlo,Consolas,monospace;font-size:15px;\
line-height:19px;white-space:pre;color-scheme:light}}</style></head>\
<body><div class=\"pre\">{body}</div></body></html>",
        title = title,
        panel = hex(panel, ratatui::style::Color::Rgb(0, 0, 0)),
        body = body
    )
}

#[test]
fn acceptance_context_modal_renders_usage_and_breakdown() {
    let mut state = RenderState::new();
    state
        .history
        .push(ChatMessage::new("user", "Hello assistant"));
    state.history.push(ChatMessage::new(
        "assistant",
        "Hello! How can I help you today?",
    ));
    state.show_context_modal = true;

    let breakdown = modals::calculate_context_breakdown(&render_snapshot(&state));
    assert!(breakdown.user_tokens > 0);
    assert!(breakdown.assistant_tokens > 0);
    assert!(breakdown.remaining_tokens < breakdown.context_window);

    let rendered = render_context_modal_to_text(&state, 120, 24);
    assert!(rendered.contains("context usage"), "rendered: {rendered:?}");
    assert!(rendered.contains("esc"), "rendered: {rendered:?}");
    assert!(
        rendered.contains("saved history estimate"),
        "rendered: {rendered:?}"
    );
    assert!(rendered.contains("User messages"), "rendered: {rendered:?}");
    assert!(
        rendered.contains("Agent responses"),
        "rendered: {rendered:?}"
    );
    assert!(rendered.contains("REMAINING"), "rendered: {rendered:?}");

    let lines = rendered.lines().collect::<Vec<_>>();
    let header_row = lines
        .iter()
        .position(|line| line.contains("context usage"))
        .expect("context header should be rendered");
    let summary_row = lines
        .iter()
        .position(|line| line.contains("USED"))
        .expect("context summary should be rendered");
    let first_grid_row = lines
        .iter()
        .position(|line| line.chars().take(60).collect::<String>().contains("● "))
        .expect("context grid should be rendered");
    let remaining_row = lines
        .iter()
        .position(|line| line.contains("REMAINING"))
        .expect("remaining row should be rendered");
    assert!(header_row > 0);
    assert!(
        lines[header_row - 1].trim().is_empty(),
        "context modal should have top padding above the header: {rendered:?}"
    );
    assert_eq!(summary_row, header_row + 1);
    assert_eq!(first_grid_row, summary_row + 1);
    assert_eq!(remaining_row, summary_row + 1);
    assert!(rendered.contains("Saved history categories · % of window"));
}

/// A `/context` state with one category well over `OVER_THRESHOLD_PCT` of the
/// window, so the screenshot and the emphasis assertions both have something to
/// show. Uses a profile with an explicit window so the percentages are stable.
fn context_state_with_over_threshold_category() -> RenderState {
    let mut state = RenderState::new();
    state.model_name = "claude-opus-5".to_owned();
    let mut profile = rustcode::controller::ModelProfile::default();
    profile.name = state.model_name.clone();
    profile.model = state.model_name.clone();
    profile.url = state.api_base_url.clone();
    profile.context_window = Some(128_000);
    state.config.models.clear();
    state.config.models.push(profile.clone());
    state.active_model_profile = Some(profile);
    state.active_context_window = 128_000;
    state.history.push(ChatMessage::new(
        "user",
        "summarise the release notes for the parser",
    ));
    state.history.push(ChatMessage::new(
        "assistant",
        "Here is a walkthrough of the parser changes, grouped by subsystem.",
    ));
    // `token` encodes close to one token per token under cl100k_base, so this
    // lands comfortably above the 20% threshold for the tool-call category.
    state
        .history
        .push(ChatMessage::new("tool", "token ".repeat(60_000)));
    state.history.push(ChatMessage::new(
        "tool",
        "render_state_to_ansi buffer_to_html render_snapshot",
    ));
    state.show_context_modal = true;
    state
}

/// Every shipped theme, so a per-theme claim is backed by a rendered panel
/// rather than by reading palette tables.
const CONTEXT_SHOT_THEMES: [&str; 8] = [
    "default",
    "rain",
    "cozy-rain",
    "light",
    "nord",
    "dracula",
    "tokyo-night",
    "sky",
];

#[test]
fn context_panel_tells_filled_from_empty_blocks_by_colour_not_only_by_glyph() {
    let _theme_guard = lock_theme_test();
    let state = context_state_with_over_threshold_category();
    for theme in CONTEXT_SHOT_THEMES {
        crate::ui::theme::set_active_theme(theme);
        let rows = render_context_modal_to_buffer(&state, 120, 24);
        let panel = COLOR_PANEL();
        let mut filled = Vec::new();
        let mut empty = Vec::new();
        for row in &rows {
            for cell in row {
                match cell.symbol.as_str() {
                    "●" => filled.push(cell.fg),
                    "□" => empty.push(cell.fg),
                    _ => {}
                }
            }
        }
        assert!(
            filled.len() > 2 && empty.len() > 2,
            "theme {theme}: expected filled and empty blocks, got {filled:?} / {empty:?}"
        );
        for color in empty.iter().chain(filled.iter()) {
            let ratio = crate::ui::categorical::contrast(*color, panel);
            assert!(
                ratio >= crate::ui::categorical::MIN_PANEL_CONTRAST,
                "theme {theme}: block {color:?} is only {ratio:.2}:1 against panel {panel:?}"
            );
        }
        // #1515 reported the empty block as effectively invisible on light
        // palettes; it must now be colour-distinct from every filled block.
        for free in empty.iter() {
            for used in filled.iter() {
                assert_ne!(
                    free, used,
                    "theme {theme}: empty block {free:?} matches a filled block {used:?}"
                );
                assert!(
                    crate::ui::categorical::separation(*free, *used)
                        >= crate::ui::categorical::MIN_SEPARATION,
                    "theme {theme}: empty block {free:?} and filled {used:?} are too close"
                );
            }
        }
    }
    crate::ui::theme::set_active_theme("default");
}

#[test]
fn context_panel_emphasises_an_over_threshold_category_in_the_rendered_buffer() {
    let _theme_guard = lock_theme_test();
    let state = context_state_with_over_threshold_category();
    let breakdown = modals::calculate_context_breakdown(&render_snapshot(&state));
    let share = breakdown.tool_tokens as f64 / breakdown.context_window as f64 * 100.0;
    assert!(
        share >= crate::ui::modals::OVER_THRESHOLD_PCT,
        "fixture must exercise the over-threshold path, got {share:.1}%"
    );

    crate::ui::theme::set_active_theme("default");
    let rows = render_context_modal_to_buffer(&state, 120, 24);
    let tool_row = rows
        .iter()
        .find(|row| row.iter().any(|c| c.symbol == "T"))
        .expect("tool-call stats row");
    let value: String = tool_row
        .iter()
        .skip_while(|c| c.symbol != "T")
        .skip(1)
        .map(|c| c.symbol.as_str())
        .collect();
    assert!(
        value.contains("tokens"),
        "tool-call row should carry its value: {value:?}"
    );
    let emphasized: Vec<&RenderedCell> = tool_row
        .iter()
        .filter(|c| c.symbol != " " && c.fg == COLOR_TIP() && c.modifier.contains(Modifier::BOLD))
        .collect();
    assert!(
        emphasized.len() >= 3,
        "over-threshold value should be bold tip: {:?}",
        tool_row
            .iter()
            .map(|c| (c.symbol.as_str(), c.fg, c.modifier))
            .collect::<Vec<_>>()
    );

    let normal_row = rows
        .iter()
        .find(|row| {
            row.iter()
                .any(|c| c.symbol == "S" && row.iter().any(|d| d.symbol == "k"))
        })
        .expect("skills stats row");
    assert!(
        !normal_row
            .iter()
            .any(|c| c.fg == COLOR_TIP() && c.modifier.contains(Modifier::BOLD)),
        "an under-threshold category must not borrow the emphasis: {normal_row:?}"
    );
    crate::ui::theme::set_active_theme("default");
}

#[test]
fn context_panel_screenshots_are_written_when_requested() {
    // Colour changes cannot be reviewed from `Color` equality or the text
    // goldens in `fixtures/`, so this dumps the rendered buffer as HTML (plus a
    // truecolor ANSI copy) for conversion to PNG by
    // `scripts/context-panel-screenshots.sh`, which also runs this test.
    let Ok(dir) = std::env::var("RUSTCODE_CONTEXT_PANEL_SHOTS") else {
        return;
    };
    let _theme_guard = lock_theme_test();
    let dir = std::path::PathBuf::from(dir);
    std::fs::create_dir_all(&dir).expect("screenshot directory");
    let state = context_state_with_over_threshold_category();

    for theme in CONTEXT_SHOT_THEMES {
        crate::ui::theme::set_active_theme(theme);
        let rows = render_context_modal_to_buffer(&state, 120, 24);
        let panel = COLOR_PANEL();
        std::fs::write(
            dir.join(format!("context-panel-{theme}.html")),
            buffer_to_html(&rows, &format!("/context — {theme}"), panel),
        )
        .expect("write html");
        std::fs::write(
            dir.join(format!("context-panel-{theme}.ansi")),
            buffer_to_ansi(&rows, panel),
        )
        .expect("write ansi");
    }
    crate::ui::theme::set_active_theme("default");
}

#[test]
fn activity_screenshots_are_written_when_requested() {
    let Ok(dir) = std::env::var("RUSTCODE_ACTIVITY_SHOTS") else {
        return;
    };
    use crate::inline_terminal::InlineTerminal;
    use ratatui::{backend::TestBackend, widgets::Paragraph};
    use rustcode::controller::{LiveToolCall, SubAgentStatus, SubAgentView, TaskDisplay};
    let _theme_guard = lock_theme_test();
    theme::set_active_theme("default");
    let dir = std::path::PathBuf::from(dir);
    std::fs::create_dir_all(&dir).expect("screenshot directory");
    let mut queued = RenderState::new();
    queued.status = AppStatus::Streaming;
    queued.config.reduced_motion = true;
    queued.home_path = Some("/Users/lagos".into());
    let mut call = LiveToolCall::new(
        "write-1",
        None,
        "write_to_file",
        "Writing",
        "/Users/lagos/code/benchmark/src/index.ts",
    );
    call.execution_started = false;
    queued.live_tool_calls = std::sync::Arc::new(vec![call]);
    let mut running = RenderState::new();
    running.status = AppStatus::Streaming;
    running.config.reduced_motion = true;
    running.live_tool_calls = std::sync::Arc::new(vec![LiveToolCall::new(
        "build-1",
        None,
        "run_command",
        "Bash",
        "cargo test --workspace",
    )]);
    let mut tasks = RenderState::new();
    tasks.config.reduced_motion = true;
    tasks.background_tasks = vec![TaskDisplay {
        id: "build-1".into(),
        command: "cargo build --release".into(),
        started_at: std::time::Instant::now(),
        child_pid: None,
    }];
    let mut agent = RenderState::new();
    agent.config.reduced_motion = true;
    let child = SubAgentView {
        id: 7,
        name: "reviewer".into(),
        task: "Review the patch".into(),
        history: std::sync::Arc::new(vec![ChatMessage::new("assistant", "Checking the patch.")]),
        status: SubAgentStatus::Running,
        active_turn: true,
        parent_id: None,
        model: None,
        elapsed_ms: 0,
    };
    agent.subagents.push(child.clone());
    agent.selected_subagent = Some(child);
    agent.selected_subagent_id = Some(7);
    let mut agents = RenderState::new();
    agents.show_subagent_picker = true;
    for id in 1..=18 {
        agents.subagents.push(SubAgentView {
            id,
            name: format!("worker-{id}"),
            task: "Check the patch".into(),
            history: std::sync::Arc::new(Vec::new()),
            status: SubAgentStatus::Running,
            active_turn: true,
            parent_id: None,
            model: None,
            elapsed_ms: 0,
        });
    }
    agents.subagent_picker_index = 18;
    for (name, state) in [
        ("queued", queued),
        ("running", running),
        ("tasks", tasks),
        ("subagent", agent),
        ("agents-tail", agents),
    ] {
        for width in [40u16, 80] {
            let mut terminal = InlineTerminal::new(TestBackend::new(width, 18)).unwrap();
            let mut transcript = TranscriptState::default();
            terminal
                .draw(|frame| {
                    let _ = render_with_transcript_snapshot(
                        frame,
                        &render_snapshot(&state),
                        &mut transcript,
                    );
                })
                .unwrap();
            write_activity_shot(&dir, name, width, terminal.backend().buffer());
        }
    }
    for width in [40u16, 80] {
        let diff = "@@ -0,0 +1,3 @@\n+import { Database } from \"bun:sqlite\";\n+const PORT: number = 3000;\n+console.log(`Task tracker listening on http://localhost:${PORT}`);\n";
        let lines = crate::ui::tool_result::render_file_edit_diff_for_path(
            diff,
            "src/index.ts",
            width as usize,
            false,
        );
        let mut terminal = InlineTerminal::new(TestBackend::new(width, 12)).unwrap();
        terminal
            .draw(|frame| frame.render_widget(Paragraph::new(lines), frame.area()))
            .unwrap();
        write_activity_shot(&dir, "diff", width, terminal.backend().buffer());
    }
}

fn write_activity_shot(
    dir: &std::path::Path,
    name: &str,
    width: u16,
    buffer: &ratatui::buffer::Buffer,
) {
    let rows = (0..buffer.area.height)
        .map(|row| {
            (0..width)
                .map(|column| {
                    let cell = &buffer[(column, row)];
                    RenderedCell {
                        symbol: cell.symbol().to_owned(),
                        fg: cell.fg,
                        bg: cell.bg,
                        modifier: cell.modifier,
                    }
                })
                .collect::<Vec<_>>()
        })
        .collect::<Vec<_>>();
    std::fs::write(
        dir.join(format!("{name}-{width}.html")),
        buffer_to_html(&rows, name, COLOR_BG()),
    )
    .expect("write activity screenshot");
}

#[test]
fn footer_and_context_modal_use_provider_prompt_usage_for_the_active_context() {
    let mut state = RenderState::new();
    let mut profile = rustcode::controller::ModelProfile::default();
    profile.name = state.model_name.clone();
    profile.model = state.model_name.clone();
    profile.url = state.api_base_url.clone();
    profile.context_window = Some(100_000);
    state.config.models.clear();
    state.config.models.push(profile.clone());
    state.active_model_profile = Some(profile);
    state.active_context_window = 100_000;
    state
        .history
        .push(ChatMessage::new("tool", "x".repeat(80_000)));
    state.current_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 4_000,
        completion_tokens: 500,
        total_tokens: 4_500,
        ..Default::default()
    });
    state.show_context_modal = true;

    let snapshot = render_snapshot(&state);
    let active_usage = crate::ui::context_usage::context_usage(&snapshot);
    assert_eq!(active_usage.used_tokens, 4_000);
    assert_eq!(
        rustcode_core::status::context_remaining_percent(active_usage.used_tokens, 100_000),
        96
    );

    let breakdown = modals::calculate_context_breakdown(&snapshot);
    assert_eq!(
        breakdown.remaining_tokens, 96_000,
        "live prompt headroom must be based on provider prompt usage, not the stored transcript estimate"
    );
    let stored_history_estimate = breakdown
        .user_tokens
        .saturating_add(breakdown.assistant_tokens)
        .saturating_add(breakdown.tool_tokens)
        .saturating_add(breakdown.system_prompt_tokens)
        .saturating_add(breakdown.system_tools_tokens)
        .saturating_add(breakdown.skills_tokens)
        .saturating_add(breakdown.subagent_tokens);
    assert!(stored_history_estimate > active_usage.used_tokens as usize);
    let rendered = render_context_modal_to_text(&state, 120, 24);
    assert!(
        rendered.contains("USED 4.0k/100k · 4%"),
        "context summary must match provider prompt usage: {rendered:?}"
    );
    assert!(
        rendered.contains("measured provider prompt"),
        "estimated saved history must be distinguished from active prompt usage: {rendered:?}"
    );

    state.show_context_modal = false;
    let footer = render_state_to_text(&mut state, 120, 24);
    assert!(footer.contains("96% context left"), "footer: {footer:?}");
}

#[test]
fn context_modal_labels_used_remaining_and_configured_reserves_at_narrow_widths() {
    let mut state = RenderState::new();
    let mut profile = rustcode::controller::ModelProfile::default();
    profile.name = state.model_name.clone();
    profile.model = state.model_name.clone();
    profile.url = state.api_base_url.clone();
    profile.context_window = Some(272_000);
    profile.max_output_tokens = Some(16_000);
    state.config.models.clear();
    state.config.models.push(profile.clone());
    state.active_model_profile = Some(profile);
    state.active_context_window = 272_000;
    state.current_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 116_706,
        completion_tokens: 600,
        total_tokens: 117_306,
        ..Default::default()
    });

    let breakdown = modals::calculate_context_breakdown(&render_snapshot(&state));
    assert_eq!(breakdown.current_usage.used_tokens, 116_706);
    assert_eq!(breakdown.remaining_tokens, 155_294);
    assert!(breakdown.configured_guards.is_some());

    for (width, height) in [(120, 24), (60, 24), (40, 24), (40, 12)] {
        let rendered = render_context_modal_to_text(&state, width, height);
        assert!(
            rendered.contains("USED 116.7k/272k · 43%"),
            "used percentage must remain visible at {width}x{height}: {rendered:?}"
        );
        assert!(
            rendered.contains("measured provider prompt"),
            "usage source must remain visible at {width}x{height}: {rendered:?}"
        );
        assert!(
            rendered.contains("REMAINING 155.3k · 57%"),
            "remaining percentage must remain visible at {width}x{height}: {rendered:?}"
        );
    }

    let rendered = render_context_modal_to_text(&state, 120, 24);
    assert!(rendered.contains("Configured reserves:") && rendered.contains("not usage"));
    assert!(rendered.contains("provider overhead"), "{rendered:?}");
    assert!(rendered.contains("thinking") && rendered.contains("incl."));

    let rendered = render_context_modal_to_text(&state, 60, 24);
    assert!(
        rendered.contains("Configured reserves (not usage)"),
        "{rendered:?}"
    );
    assert!(
        rendered.contains("thinking 0 within output"),
        "{rendered:?}"
    );
    assert!(rendered.contains("provider overhead"), "{rendered:?}");
}

#[test]
fn context_modal_clamps_remaining_when_provider_prompt_exceeds_window() {
    let mut state = RenderState::new();
    state.active_context_window = 272_000;
    state.current_token_usage = Some(rustcode::controller::TokenUsage {
        prompt_tokens: 300_000,
        ..Default::default()
    });

    let breakdown = modals::calculate_context_breakdown(&render_snapshot(&state));
    assert_eq!(breakdown.remaining_tokens, 0);
    let rendered = render_context_modal_to_text(&state, 80, 24);
    assert!(rendered.contains("REMAINING 0 · 0%"), "{rendered:?}");
}

#[test]
fn context_modal_hides_configured_reserves_without_a_matching_profile() {
    let mut state = RenderState::new();
    state.active_context_window = 272_000;
    let mut profile = rustcode::controller::ModelProfile::default();
    profile.name = state.model_name.clone();
    profile.model = state.model_name.clone();
    profile.url = state.api_base_url.clone();
    profile.context_window = Some(272_000);
    state.config.models.clear();
    state.config.models.push(profile.clone());
    state.active_model_profile = None;

    assert!(
        modals::calculate_context_breakdown(&render_snapshot(&state))
            .configured_guards
            .is_none()
    );

    state.active_model_profile = Some(profile.clone());
    let child = rustcode::controller::SubAgentView {
        id: 7,
        name: "reviewer".to_owned(),
        task: "review".to_owned(),
        history: std::sync::Arc::new(Vec::new()),
        status: rustcode::controller::SubAgentStatus::Completed,
        active_turn: false,
        parent_id: None,
        model: Some("another-model".to_owned()),
        elapsed_ms: 0,
    };
    state.selected_subagent = Some(child.clone());
    state.subagents.push(child);
    state.selected_subagent_id = Some(7);
    assert!(
        modals::calculate_context_breakdown(&render_snapshot(&state))
            .configured_guards
            .is_none()
    );

    state.subagents[0].model = Some(profile.model.clone());
    state.selected_subagent.as_mut().unwrap().model = Some(profile.model.clone());
    state.active_context_window = 128_000;
    assert!(
        modals::calculate_context_breakdown(&render_snapshot(&state))
            .configured_guards
            .is_none()
    );
}

#[test]
fn selected_subagent_context_usage_and_categories_use_child_history() {
    let mut state = RenderState::new();
    state.history.push(ChatMessage::new(
        "assistant",
        "parent history that is not active",
    ));
    let child_history = vec![ChatMessage::new("user", "child task")];
    let child = rustcode::controller::SubAgentView {
        id: 7,
        name: "reviewer".to_owned(),
        task: "review".to_owned(),
        history: std::sync::Arc::new(child_history.clone()),
        status: rustcode::controller::SubAgentStatus::Completed,
        active_turn: false,
        parent_id: None,
        model: None,
        elapsed_ms: 0,
    };
    state.selected_subagent = Some(child.clone());
    state.subagents.push(child);
    state.selected_subagent_id = Some(7);
    state.show_context_modal = true;

    let snapshot = render_snapshot(&state);
    let breakdown = modals::calculate_context_breakdown(&snapshot);
    assert_eq!(
        breakdown.user_tokens,
        rustcode::controller::estimate_tokens("child task")
    );
    assert_eq!(breakdown.assistant_tokens, 0);
    assert_eq!(breakdown.subagent_tokens, 0);
}

#[test]
fn context_window_rounds_to_human_figures() {
    // #1771: `1000.0K` was the banner's rendering of a one-million window.
    for (tokens, expected) in [
        (0, "0"),
        (999, "999"),
        (8_192, "8k"),
        (32_000, "32k"),
        (100_000, "100k"),
        (128_000, "128k"),
        (200_000, "200k"),
        (262_144, "262k"),
        (1_000_000, "1M"),
        (1_048_576, "1M"),
        (1_500_000, "1.5M"),
        (2_000_000, "2M"),
    ] {
        assert_eq!(
            crate::ui::composer_render::format_context_window(tokens),
            expected,
            "{tokens}"
        );
    }
}
