use super::*;

pub(crate) fn render_committed_tool_result_group_snapshot(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    render_tool_result_group_snapshot(state, message_indices, width, show_picker, true)
}

/// Render a later tool-only round as children of an already committed group.
/// Terminal scrollback cannot revise the first round's heading, so the
/// transcript cursor uses this form when one-tool rounds arrive incrementally.
pub(crate) fn render_committed_tool_result_continuation_snapshot(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    render_tool_result_group_snapshot(state, message_indices, width, show_picker, false)
}

/// Whether the tool result at `message_index` opens a provider round that
/// should be set apart from the round before it in the same chain.
///
/// A model that emits no prose between rounds produces one unbroken column of
/// rows. A spine-only row between rounds restores the batches as visual
/// groups; runs of single-call rounds stay compact.
pub(super) fn tool_round_needs_spacer(history: &[ChatMessage], message_index: usize) -> bool {
    let is_tool = |index: usize| {
        history
            .get(index)
            .is_some_and(|message| message.role == "tool")
    };
    if message_index == 0 || is_tool(message_index - 1) {
        return false;
    }
    let round_len = (message_index..)
        .take_while(|&index| is_tool(index))
        .count();
    let mut previous_end = message_index - 1;
    while !is_tool(previous_end) {
        if previous_end == 0 || history[previous_end].role == "user" {
            return false;
        }
        previous_end -= 1;
    }
    let previous_len = (0..=previous_end)
        .rev()
        .take_while(|&index| is_tool(index))
        .count();
    round_len > 1 || previous_len > 1
}

pub(super) fn tool_round_spacer(show_picker: bool) -> Line<'static> {
    Line::from(Span::styled(
        "│",
        get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::DIM, show_picker),
    ))
}

pub(super) fn render_tool_result_group_snapshot(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
    include_header: bool,
) -> Vec<Line<'static>> {
    render_tool_result_group_detailed(state, message_indices, width, show_picker, include_header)
}

pub(super) fn render_tool_result_group_detailed(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
    show_picker: bool,
    include_header: bool,
) -> Vec<Line<'static>> {
    let entries = fold_task_completions(
        message_indices
            .iter()
            .filter_map(|&index| tool_transcript_entry(state, index, width, show_picker))
            .collect(),
    );
    let mut lines = Vec::new();
    let mut index = 0;
    while index < entries.len() {
        let group_end = entries.len();
        let group = &entries[index..group_end];
        if include_header && !lines.is_empty() {
            lines.push(Line::from(""));
        }
        {
            if include_header {
                lines.push(tool_group_header(TOOL_BLOCK_HEADING, show_picker));
            }
            let mut seen = std::collections::HashSet::new();
            let visible: Vec<&ToolTranscriptEntry> = group
                .iter()
                .filter(|entry| {
                    entry.kind != ToolTranscriptKind::Explored
                        || seen.insert(format!("{}\0{}", entry.action, entry.target))
                })
                .collect();
            for (child_index, entry) in visible.iter().enumerate() {
                let continues_block = child_index > 0 || !include_header;
                if continues_block
                    && tool_round_needs_spacer(state.active_history(), entry.message_index)
                {
                    lines.push(tool_round_spacer(show_picker));
                }
                {
                    let is_expanded = state.expanded_thoughts().contains(&entry.message_index);
                    let expandable = matches!(
                        entry.kind,
                        ToolTranscriptKind::Tool
                            | ToolTranscriptKind::Command
                            | ToolTranscriptKind::Explored
                    ) || edit_entry_is_expandable(entry);
                    let full_rows = if entry.kind == ToolTranscriptKind::Edit {
                        indent_full_tool_body(entry.body.clone(), width, show_picker).len()
                    } else {
                        indent_tool_result_body(
                            entry.body.clone(),
                            &entry.tool_name,
                            &state.verbosity(),
                            width,
                            true,
                        )
                        .len()
                    };
                    let low = matches!(
                        state.verbosity(),
                        terminal_agent::controller::Verbosity::Low
                    );
                    let closed_until_opened = entry.tool_name == TASK_COMPLETION_TOOL;
                    let show_hint = expandable
                        && (full_rows > COLLAPSED_TOOL_BODY_MAX_LINES
                            || (closed_until_opened && full_rows > 0))
                        && !is_expanded
                        && low;
                    let is_last = include_header && child_index + 1 == visible.len();
                    let hint_in_row = show_hint && closed_until_opened;
                    let title = if entry.kind == ToolTranscriptKind::Command {
                        command_child_lines(entry, is_last, hint_in_row, width, show_picker)
                    } else {
                        tool_child_line(entry, is_last, hint_in_row, width, show_picker)
                    };
                    let hint = expand_hint_span(width, show_picker);
                    let hint_drawn = hint_in_row
                        && title.first().is_some_and(|line| {
                            line.spans
                                .last()
                                .is_some_and(|span| span.content == hint.content)
                        });
                    let mut body = Vec::new();
                    if entry.kind == ToolTranscriptKind::Edit && edit_entry_is_expandable(entry) {
                        if is_expanded {
                            body.extend(indent_full_tool_body(
                                entry.body.clone(),
                                width,
                                show_picker,
                            ));
                        } else if low {
                            body.extend(indent_file_edit_preview_body(
                                entry.body.clone(),
                                width,
                                show_picker,
                            ));
                        }
                    } else if expandable && (is_expanded || (low && !closed_until_opened)) {
                        if entry.kind == ToolTranscriptKind::Command {
                            body.extend(indent_tool_result_body(
                                entry.body.clone(),
                                &entry.tool_name,
                                &state.verbosity(),
                                width,
                                is_expanded,
                            ));
                        } else {
                            body.extend(indent_generic_tool_body(
                                entry.body.clone(),
                                &state.verbosity(),
                                width,
                                show_picker,
                                is_expanded,
                            ));
                        }
                    }
                    append_tool_preview(
                        &mut lines,
                        title,
                        body,
                        entry,
                        show_hint && !hint_drawn,
                        width,
                        show_picker,
                    );
                }
            }
        }

        index = group_end;
    }
    lines
}

/// Message indices the expand key can act on, oldest first.
///
/// Derived from the same rules the renderer applies, so the hint and the key
/// can never disagree about what is expandable (#1541, #1563):
/// - generic Tool entries with a non-empty body;
/// - Command entries with a non-empty body, whether their provider batch is
///   homogeneous or mixed;
/// - Edit entries with an expandable diff body (successful changes with
///   changed lines; no-op/failed keep truthful status, #1567).
/// Already expanded entries stay in the list: they are what the next press
/// collapses, so dropping them would make a second press skip past the entry
/// it expanded.
pub(crate) fn collapsible_tool_indices(state: &RenderSnapshot, width: u16) -> Vec<usize> {
    let history = state.active_history();
    let mut batches: Vec<Vec<usize>> = Vec::new();
    let mut current: Vec<usize> = Vec::new();
    let mut idx = 0;
    while idx < history.len() {
        let Some(msg) = history.get(idx) else {
            break;
        };
        if msg.role == "tool" {
            current.push(idx);
            idx += 1;
            continue;
        }
        if msg.role == "assistant" && !current.is_empty() {
            let has_calls = !msg.tool_calls.is_empty()
                || !rustcode_tool_protocol::resolve_tool_calls(msg, state.active_tool_protocol())
                    .is_empty();
            let next_is_tool = history.get(idx + 1).is_some_and(|next| next.role == "tool");
            if has_calls && tool_step_is_silent(state, idx) && next_is_tool {
                idx += 1;
                continue;
            }
        }
        if !current.is_empty() {
            batches.push(std::mem::take(&mut current));
        }
        idx += 1;
    }
    if !current.is_empty() {
        batches.push(current);
    }

    let mut out = Vec::new();
    for batch in batches {
        let mut seen_explorations: std::collections::HashSet<String> =
            std::collections::HashSet::new();
        let entries = fold_task_completions(
            batch
                .iter()
                .filter_map(|&i| tool_transcript_entry(state, i, width, false))
                .collect(),
        );
        for entry in entries {
            let i = entry.message_index;
            if entry.kind == ToolTranscriptKind::Explored
                && !seen_explorations.insert(format!("{}\0{}", entry.action, entry.target))
            {
                continue;
            }
            match entry.kind {
                ToolTranscriptKind::Tool => {
                    if !entry.body.is_empty() {
                        out.push(i);
                    }
                }
                ToolTranscriptKind::Command => {
                    if !entry.body.is_empty() {
                        out.push(i);
                    }
                }
                ToolTranscriptKind::Edit => {
                    if edit_entry_is_expandable(&entry) {
                        out.push(i);
                    }
                }
                ToolTranscriptKind::Explored => {
                    if !entry.body.is_empty() {
                        out.push(i);
                    }
                }
            }
        }
    }
    out
}

/// How much of the transcript is expanded, as `(expanded, collapsible)`.
///
/// The transcript-level readout, so the whole-session state is visible while
/// scrolling instead of only inferable from per-row hints (#1594).
pub(crate) fn expand_progress(state: &RenderSnapshot, width: u16) -> (usize, usize) {
    let candidates = collapsible_tool_indices(state, width);
    let expanded = candidates
        .iter()
        .filter(|index| state.expanded_thoughts().contains(index))
        .count();
    (expanded, candidates.len())
}

pub(crate) fn render_committed_tool_result(
    state: &RenderSnapshot,
    message_index: usize,
    _tool_name: &str,
    _result: &str,
    width: u16,
    show_picker: bool,
) -> Vec<Line<'static>> {
    render_committed_tool_result_group_snapshot(state, &[message_index], width, show_picker)
}

pub(crate) fn format_elapsed_compact(milliseconds: u64) -> String {
    let seconds = milliseconds / 1_000;
    let minutes = seconds / 60;
    let seconds = seconds % 60;
    if milliseconds < 1_000 {
        "<1s".to_owned()
    } else if minutes > 0 {
        format!("{minutes}m {seconds:02}s")
    } else {
        format!("{seconds}s")
    }
}

pub(crate) fn render_work_separator_before_assistant_snapshot(
    state: &RenderSnapshot,
    assistant_index: usize,
    width: u16,
) -> Vec<Line<'static>> {
    let history = state.active_history();
    let Some(message) = history.get(assistant_index) else {
        return Vec::new();
    };
    if message.role != "assistant" || message.content.trim().is_empty() {
        return Vec::new();
    }
    let follows_work = history[..assistant_index]
        .iter()
        .rev()
        .find(|candidate| {
            !((candidate.role == "system" || candidate.role == "assistant")
                && is_hidden_system_notice(&candidate.content))
        })
        .is_some_and(|candidate| candidate.role == "tool");
    if !follows_work {
        return Vec::new();
    }

    let label = message
        .response_time_ms
        .map(|milliseconds| format!("─ Worked for {} ─", format_elapsed_compact(milliseconds)));
    let text = if let Some(label) = label {
        let label_width = label.width();
        format!(
            "{label}{}",
            "─".repeat((width as usize).saturating_sub(label_width))
        )
    } else {
        "─".repeat(width.max(1) as usize)
    };
    vec![
        Line::from(Span::styled(
            text,
            get_themed_style(COLOR_TURN_SEPARATOR(), COLOR_BG(), Modifier::empty(), false),
        )),
        Line::from(""),
    ]
}

pub(crate) fn push_centered_separator<'a>(
    lines: &mut Vec<Line<'a>>,
    label_text: &str,
    width: u16,
    show_picker: bool,
) {
    if lines.last().map_or(true, |l| !l.spans.is_empty()) {
        lines.push(Line::from(""));
    }
    let label = format!(" {} ", label_text.trim());
    let remaining = (width as usize).saturating_sub(label.width());
    let left = remaining / 2;
    let right = remaining - left;
    let line_style = get_themed_style(
        COLOR_TURN_SEPARATOR(),
        COLOR_BG(),
        Modifier::empty(),
        show_picker,
    );
    let label_style = get_themed_style(
        COLOR_TURN_SEPARATOR(),
        COLOR_BG(),
        Modifier::BOLD,
        show_picker,
    );
    lines.push(Line::from(vec![
        Span::styled("─".repeat(left), line_style),
        Span::styled(label, label_style),
        Span::styled("─".repeat(right), line_style),
    ]));
}

pub(crate) fn push_left_aligned_separator<'a>(
    lines: &mut Vec<Line<'a>>,
    label_text: &str,
    width: u16,
    show_picker: bool,
) {
    if lines.last().map_or(true, |l| !l.spans.is_empty()) {
        lines.push(Line::from(""));
    }
    let label = format!("─ {} ─", label_text.trim());
    let label_width = label.width();
    let line_style = get_themed_style(
        COLOR_TURN_SEPARATOR(),
        COLOR_BG(),
        Modifier::empty(),
        show_picker,
    );
    let label_style = get_themed_style(
        COLOR_TURN_SEPARATOR(),
        COLOR_BG(),
        Modifier::BOLD,
        show_picker,
    );
    lines.push(Line::from(vec![
        Span::styled(label, label_style),
        Span::styled(
            "─".repeat((width as usize).saturating_sub(label_width)),
            line_style,
        ),
    ]));
}

#[cfg(test)]
pub(crate) fn push_new_chat_separator<'a>(
    lines: &mut Vec<Line<'a>>,
    width: u16,
    show_picker: bool,
) {
    push_centered_separator(lines, "✨ NEW CHAT", width, show_picker);
    lines.push(Line::from(""));
}

pub(crate) fn is_hidden_system_notice(content: &str) -> bool {
    content.contains("Loop warning:")
        || matches!(
            content.trim(),
            "YOLO mode enabled"
                | "YOLO mode disabled"
                | "Request cancelled by user"
                | "[harness: turn stopped — cancelled]"
        )
        || content.contains("tool calls in that response were dropped")
        || content.contains("Oversized response:")
        || is_deferred_tool_batch_notice(content)
        || terminal_agent::controller::is_compaction_summary(content)
        || content.starts_with("[harness: stopped after ")
        || (content.starts_with("[harness: turn stopped — ") && !is_turn_cancelled_notice(content))
        || content.contains("Your reasoning became repetitive")
        || content.contains("reasoning loop")
        || content.starts_with("The provider exhausted the output-token budget")
}

pub(super) const COMPACT_TOOL_WARNING: &str = "[Warning, check debug for more info]";
pub(super) const DEFERRED_TOOL_NOTICE: &str =
    "Tool calls were deferred by the scheduler; they did not run.";
pub(super) const MIXED_TOOL_NOTICE: &str =
    "Some tool calls were queued; review the other results above.";
pub(super) const UNSCHEDULED_TOOL_NOTICE: &str =
    "Some tool calls were not run; review the results above.";

pub(super) fn is_deferred_tool_batch_notice(content: &str) -> bool {
    let content = content.trim();
    content.starts_with("[The model emitted ")
        && content.contains(" tool calls.")
        && content.contains("remaining calls (")
        && content.contains("were not executed or scheduled.")
}

pub(super) fn is_current_tool_batch_notice(content: &str) -> bool {
    let content = content.trim();
    content.starts_with("[The model emitted ")
        && content.contains(" tool calls.")
        && content.contains("were executed this round.")
}

/// The notice for a round that did not run every call, or `None` when the
/// harness only held calls it runs by itself: those need nothing from the
/// reader, and their rows appear when they run.
pub(super) fn current_tool_batch_notice_for_display(content: &str) -> Option<&'static str> {
    let queued = content.contains("scheduler held ")
        && content.contains("queued them for automatic execution");
    let others =
        content.contains("The harness did not schedule ") || content.contains("The remaining ");
    match (queued, others) {
        (true, true) => Some(MIXED_TOOL_NOTICE),
        (true, false) => None,
        (false, _) => Some(UNSCHEDULED_TOOL_NOTICE),
    }
}

pub(super) fn is_validation_rejection_notice(content: &str) -> bool {
    let content = content.trim();
    content.starts_with("[Tool call rejected before execution:")
        && content.contains("] Emit one corrected tool call.")
}

/// Return the presentation-safe form of a system notice.
///
/// Detailed harness diagnostics stay in canonical history and debug logs, but
/// implementation details such as validation schemas, deferred tool names, and
/// call ids should not expand into a wide, noisy transcript row.
pub(crate) fn system_notice_for_display(content: &str) -> Option<&str> {
    if is_current_tool_batch_notice(content) {
        current_tool_batch_notice_for_display(content)
    } else if is_deferred_tool_batch_notice(content) {
        Some(DEFERRED_TOOL_NOTICE)
    } else if is_validation_rejection_notice(content) {
        Some(COMPACT_TOOL_WARNING)
    } else if is_hidden_system_notice(content) {
        None
    } else {
        Some(content)
    }
}

#[cfg(test)]
pub(crate) fn tool_result_follows(history: &[ChatMessage], assistant_index: usize) -> bool {
    next_visible_message(history, assistant_index).is_some_and(|message| message.role == "tool")
}

#[cfg(test)]
pub(crate) fn next_visible_message(history: &[ChatMessage], index: usize) -> Option<&ChatMessage> {
    history.iter().skip(index + 1).find(|message| {
        !((message.role == "system" || message.role == "assistant")
            && is_hidden_system_notice(&message.content))
    })
}

#[cfg(test)]
pub(crate) fn tool_result_needs_assistant_gap(history: &[ChatMessage], tool_index: usize) -> bool {
    next_visible_message(history, tool_index).is_some_and(|message| message.role == "assistant")
}

pub(crate) fn fit_to_width(s: &str, target_width: usize) -> String {
    let char_count = s.chars().count();
    if char_count > target_width {
        if target_width > 1 {
            let truncated: String = s.chars().take(target_width - 1).collect();
            format!("{truncated}…")
        } else {
            s.chars().take(target_width).collect()
        }
    } else {
        format!("{:<width$}", s, width = target_width)
    }
}
