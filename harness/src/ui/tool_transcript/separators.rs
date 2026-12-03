//! Elapsed formatting, work/chat separators, system notice filtering, and width fitting.

use crate::ui::*;
use unicode_width::UnicodeWidthStr;

pub(in crate::ui) fn format_elapsed_compact(milliseconds: u64) -> String {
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

pub(in crate::ui) fn push_centered_separator<'a>(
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

pub(in crate::ui) fn push_left_aligned_separator<'a>(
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
pub(in crate::ui) fn push_new_chat_separator<'a>(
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
        || rustcode::controller::is_compaction_summary(content)
        // Budget stops: `[harness: stopped — <limit>, after N tool round(s)…]`,
        // and the older `[harness: stopped after N tool round(s) — …]`.
        || content.starts_with("[harness: stopped ")
        || (content.starts_with("[harness: turn stopped — ") && !is_turn_cancelled_notice(content))
        || content.contains("Your reasoning became repetitive")
        || content.contains("reasoning loop")
        || content.starts_with("The provider exhausted the output-token budget")
}

const COMPACT_TOOL_WARNING: &str = "[Warning, check debug for more info]";
const DEFERRED_TOOL_NOTICE: &str = "Tool calls were deferred by the scheduler; they did not run.";
const MIXED_TOOL_NOTICE: &str = "Some tool calls were queued; review the other results above.";
const UNSCHEDULED_TOOL_NOTICE: &str = "Some tool calls were not run; review the results above.";

fn is_deferred_tool_batch_notice(content: &str) -> bool {
    let content = content.trim();
    content.starts_with("[The model emitted ")
        && content.contains(" tool calls.")
        && content.contains("remaining calls (")
        && content.contains("were not executed or scheduled.")
}

fn is_current_tool_batch_notice(content: &str) -> bool {
    let content = content.trim();
    content.starts_with("[The model emitted ")
        && content.contains(" tool calls.")
        && content.contains("were executed this round.")
}

/// The notice for a round that did not run every call, or `None` when the
/// harness only held calls it runs by itself: those need nothing from the
/// reader, and their rows appear when they run.
fn current_tool_batch_notice_for_display(content: &str) -> Option<&'static str> {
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

fn is_validation_rejection_notice(content: &str) -> bool {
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
pub(in crate::ui) fn tool_result_follows(history: &[ChatMessage], assistant_index: usize) -> bool {
    next_visible_message(history, assistant_index).is_some_and(|message| message.role == "tool")
}

#[cfg(test)]
pub(in crate::ui) fn next_visible_message(
    history: &[ChatMessage],
    index: usize,
) -> Option<&ChatMessage> {
    history.iter().skip(index + 1).find(|message| {
        !((message.role == "system" || message.role == "assistant")
            && is_hidden_system_notice(&message.content))
    })
}

#[cfg(test)]
pub(crate) fn tool_result_needs_assistant_gap(history: &[ChatMessage], tool_index: usize) -> bool {
    next_visible_message(history, tool_index).is_some_and(|message| message.role == "assistant")
}

pub(in crate::ui) fn fit_to_width(s: &str, target_width: usize) -> String {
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
