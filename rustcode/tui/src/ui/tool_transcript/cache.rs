//! Tool result rendering cache, ask-question extraction, status labeling, and body indentation.

use super::action::{
    format_pi_tool_action, own_line, spawn_agent_row_target, spawn_receipt_agent_id,
};
use super::entry::tool_call_arguments;
use super::layout::{cap_collapsed_tool_body, replace_emoji_shortcodes, tool_body_spine};
use crate::ui::*;

/// Maximum number of rendered tool results kept in [`TOOL_RESULT_CACHE`].
pub(in crate::ui) const TOOL_RESULT_CACHE_CAP: usize = 256;

thread_local! {
    /// Rendered tool results keyed by content hash. Bounded with LRU eviction
    /// so overflowing the cap drops one cold entry instead of flushing every
    /// still-visible result and forcing a full re-highlight on the next frame.
    pub(in crate::ui) static TOOL_RESULT_CACHE: RefCell<lru::LruCache<u64, Vec<Line<'static>>>> =
        RefCell::new(lru::LruCache::new(TOOL_RESULT_CACHE_CAP));
}

pub(in crate::ui) fn tool_result_cache_key(
    tool_name: &str,
    result: &str,
    width: usize,
    verbosity: &rustcode::controller::Verbosity,
    show_picker: bool,
) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    tool_name.hash(&mut hasher);
    result.hash(&mut hasher);
    width.hash(&mut hasher);
    verbosity.hash(&mut hasher);
    show_picker.hash(&mut hasher);
    theme::active_palette().name.hash(&mut hasher);
    hasher.finish()
}

pub(in crate::ui) fn cached_tool_result(
    tool_name: &str,
    result: &str,
    width: usize,
    verbosity: &rustcode::controller::Verbosity,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let key = tool_result_cache_key(tool_name, result, width, verbosity, show_picker);

    TOOL_RESULT_CACHE.with(|cache| {
        cached_tool_result_in(cache, key, || {
            render_tool_result(tool_name, result, width, verbosity, show_picker)
                .iter()
                .map(own_line)
                .collect()
        })
    })
}

pub(super) fn cached_file_edit_diff(
    diff: &str,
    path: &str,
    width: usize,
    show_picker: bool,
) -> Vec<Line<'static>> {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (
        "inline-file-diff",
        diff,
        path,
        width,
        show_picker,
        theme::active_palette().name,
    )
        .hash(&mut hasher);
    let key = hasher.finish();
    TOOL_RESULT_CACHE.with(|cache| {
        cached_tool_result_in(cache, key, || {
            render_file_edit_diff_for_path(diff, path, width, show_picker)
        })
    })
}

pub(in crate::ui) fn cached_tool_result_in(
    cache: &RefCell<lru::LruCache<u64, Vec<Line<'static>>>>,
    key: u64,
    render: impl FnOnce() -> Vec<Line<'static>>,
) -> Vec<Line<'static>> {
    // A hit refreshes recency, so results currently on screen are never the
    // eviction victim.
    if let Some(lines) = cache.borrow_mut().get(&key) {
        return lines.clone();
    }
    let lines = render();
    cache.borrow_mut().insert(key, lines.clone());
    lines
}

pub(in crate::ui) fn tool_result_is_hidden(tool_name: &str) -> bool {
    // `ask_question` used to be hidden here, but its tool result carries the
    // user's answer ("User selected: …"). Hiding it left no trace of the
    // question or the choice in the transcript, so it stays visible.
    matches!(tool_name, "set_goal" | "todo_write" | "complete_task")
}

/// Extract the human question from an `ask_question` call's arguments, across
/// both the flat (`question`) and nested (`questions[0].question`) shapes the
/// harness accepts.
pub(in crate::ui) fn ask_question_text(args: &serde_json::Value) -> String {
    let nested = args
        .get("questions")
        .and_then(|value| value.as_array())
        .and_then(|items| items.first());
    let text = nested
        .and_then(|item| {
            item.get("question")
                .or_else(|| item.get("prompt"))
                .or_else(|| item.get("message"))
        })
        .and_then(|value| value.as_str())
        .or_else(|| {
            args.get("question")
                .or_else(|| args.get("prompt"))
                .or_else(|| args.get("message"))
                .and_then(|value| value.as_str())
        })
        .unwrap_or("");
    let clean = rustcode_core::activity::sanitize_tool_parameter(text, 110);
    if clean.is_empty() {
        "a question".to_owned()
    } else {
        clean
    }
}

/// Extract the user's answer from a committed `ask_question` tool message.
/// The executor records a single answer as `User selected: <answer>` and a
/// chain as `User answers:` plus one `[header] question → answer` line each;
/// a cancellation arrives as a plain notice. Surface a compact summary so the
/// transcript child line reads as a prompt/response pair.
pub(in crate::ui) fn ask_question_answer(history: &[ChatMessage], message_index: usize) -> String {
    let raw = history
        .get(message_index)
        .map(|message| message.content.as_str())
        .unwrap_or("");
    let result = raw.split_once(": ").map(|(_, rest)| rest).unwrap_or(raw);
    let summary = if let Some(body) = result.strip_prefix("User answers:") {
        body.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("; ")
    } else {
        result
            .strip_prefix("User selected: ")
            .unwrap_or(result)
            .to_owned()
    };
    let summary = summary.trim();
    // The legacy cancel text travelled the success channel before typed
    // cancellations existed; never render it as if the user chose it.
    let summary = if summary == "User cancelled prompt." {
        "cancelled"
    } else {
        summary
    };
    let clean = rustcode_core::activity::sanitize_tool_parameter(summary, 90);
    if clean.is_empty() {
        "no answer".to_owned()
    } else {
        clean
    }
}

pub(in crate::ui) fn tool_result_action(
    state: &RenderSnapshot,
    message_index: usize,
    tool_name: &str,
) -> (String, String) {
    // Render the Q&A pair on one child line ("Asked <question> → <answer>")
    // so the user's choice is visible without expanding the entry. Chains
    // summarize as a question count plus every header/answer pair.
    if tool_name == "ask_question" {
        let args = tool_call_arguments(state, message_index, tool_name);
        let answer =
            replace_emoji_shortcodes(&ask_question_answer(state.active_history(), message_index));
        let chain_len = args
            .get("questions")
            .and_then(|value| value.as_array())
            .map(|items| items.len())
            .unwrap_or(0);
        if chain_len > 1 {
            return (
                "Asked".to_owned(),
                format!("{chain_len} questions → {answer}"),
            );
        }
        let question = replace_emoji_shortcodes(&ask_question_text(&args));
        return ("Asked".to_owned(), format!("{question} → {answer}"));
    }
    let args = tool_call_arguments(state, message_index, tool_name);
    let (action, target) = format_pi_tool_action(tool_name, &args, state.home_path());
    if tool_name == "spawn_agent" {
        // The receipt names the child and the model it resolved to.
        let result = state
            .active_history()
            .get(message_index)
            .and_then(|message| message.content.split_once(": "))
            .map(|(_, result)| result);
        let live = result
            .and_then(spawn_receipt_agent_id)
            .and_then(|id| state.subagents().iter().find(|agent| agent.id == id));
        return (action, spawn_agent_row_target(&args, result, live));
    }
    (action, target)
}

pub(in crate::ui) fn tool_result_status(
    message: &ChatMessage,
    tool_name: &str,
    result: &str,
) -> (bool, String) {
    if let Some(record) = &message.tool_result {
        // A background launch receipt is pending, not failed: the real
        // outcome arrives later as a `background_task` completion. Rendering
        // it as failed (issue #1221) misleads the user into thinking the
        // command itself failed.
        if record.pending {
            // The command left the turn and runs as a task; `/tasks` and the
            // footer follow it from here.
            return (true, "background".to_owned());
        }
        if record
            .error_kind
            .as_deref()
            .is_some_and(|kind| kind == "Cancelled")
        {
            return (false, "cancelled".to_owned());
        }
        return match record.exit_code {
            Some(code) => (record.success, format!("exit {code}")),
            None if record.success => (true, "completed".to_owned()),
            None => (false, "failed".to_owned()),
        };
    }

    if tool_name == "run_command" {
        if let Some(code) = result.lines().find_map(|line| {
            line.strip_prefix("exit code: ")
                .and_then(|code| code.trim().parse::<i32>().ok())
        }) {
            return (code == 0, format!("exit {code}"));
        }
    }

    let failed = result
        .lines()
        .find(|line| !line.trim().is_empty())
        .is_some_and(|line| {
            let line = line.trim_start().to_ascii_lowercase();
            line.starts_with("error") || line.starts_with('✗')
        });
    if failed {
        (false, "failed".to_owned())
    } else {
        (true, "completed".to_owned())
    }
}

/// Hang a body row under the group's side spine, stripping the payload's own
/// baked gutter (`  │ ` stdout, `  ! ` stderr) so wrapped rows keep one
/// continuous line instead of a dangling stub (#1725). Returns the prefixed
/// spans plus the matching wrap continuation.
pub(super) fn spine_body_spans(
    line: Line<'static>,
    show_picker: bool,
) -> (Vec<Span<'static>>, Span<'static>) {
    let mut spans_iter = line.spans.into_iter();
    let mut first = spans_iter.next().expect("non-empty line");
    let stderr = if let Some(rest) = first.content.strip_prefix("  ! ") {
        first.content = rest.to_owned().into();
        true
    } else {
        if let Some(rest) = first.content.strip_prefix("  │ ") {
            first.content = rest.to_owned().into();
        } else if first.content == "  │" {
            // Blank-run gutter marker: the spine prefix below replaces it.
            first.content = "".into();
        }
        false
    };
    let mut spans = Vec::with_capacity(spans_iter.len() + 2);
    spans.push(tool_body_spine(show_picker));
    if stderr {
        spans.push(Span::styled(
            "! ",
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::empty(), show_picker),
        ));
    }
    spans.push(first);
    spans.extend(spans_iter);
    let continuation = if stderr {
        Span::styled(
            "  │   ",
            get_themed_style(COLOR_MUTED(), COLOR_BG(), Modifier::DIM, show_picker),
        )
    } else {
        tool_body_spine(show_picker)
    };
    (spans, continuation)
}

pub(in crate::ui) fn indent_tool_result_body(
    lines: Vec<Line<'static>>,
    tool_name: &str,
    verbosity: &rustcode::controller::Verbosity,
    width: u16,
    expanded: bool,
) -> Vec<Line<'static>> {
    if verbosity.closed_by_default() && !expanded {
        return Vec::new();
    }

    let filtered = lines
        .into_iter()
        .filter(|line| {
            tool_name != "run_command"
                || !line
                    .spans
                    .iter()
                    .any(|span| span.content.trim_start().starts_with('✗'))
        })
        .collect::<Vec<_>>();
    // Expanded bodies render in full; collapsed ones are capped after width-
    // aware wrapping so the limit counts terminal rows (#1602).
    let visible = filtered;
    let max_w = (width as usize).max(10);
    let mut indented = Vec::new();
    for line in visible {
        if line.spans.is_empty() {
            // A blank payload line still belongs to the body, so it keeps the
            // spine instead of breaking the vertical line (#1725).
            indented.push(Line::from(tool_body_spine(false)));
            continue;
        }
        // Command payloads arrive with their own baked gutter (`  │ ` stdout,
        // `  ! ` stderr). Strip it and re-hang the row under the group's side
        // spine so wrapped rows keep the line instead of dropping to spaces.
        let (spans, continuation) = spine_body_spans(line, false);
        push_wrapped_with_continuation(&mut indented, spans, max_w, Some(continuation));
    }
    if expanded {
        indented
    } else {
        cap_collapsed_tool_body(indented, false)
    }
}
