//! Tool transcript entry construction, classification, argument recovery, and task folding.

use super::action::{contract_home_path, format_pi_tool_action, resolve_tool_result_name};
use super::cache::{
    cached_file_edit_diff, cached_tool_result, tool_result_action, tool_result_is_hidden,
    tool_result_status,
};
use super::layout::{call_summary, tool_body_spine};
use crate::ui::*;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToolTranscriptKind {
    Explored,
    Command,
    Edit,
    Tool,
}

pub(crate) fn tool_transcript_kind(tool_name: &str) -> ToolTranscriptKind {
    if rustcode_core::activity::is_exploration_tool(tool_name) {
        ToolTranscriptKind::Explored
    } else if tool_name == "run_command" || tool_name.eq_ignore_ascii_case("bash") {
        ToolTranscriptKind::Command
    } else if rustcode_core::activity::is_editing_tool(tool_name) {
        ToolTranscriptKind::Edit
    } else {
        ToolTranscriptKind::Tool
    }
}

pub(crate) fn tool_result_group_kind(
    state: &RenderSnapshot,
    message_indices: &[usize],
    width: u16,
) -> Option<ToolTranscriptKind> {
    let mut kinds = message_indices
        .iter()
        .filter_map(|&index| tool_transcript_entry(state, index, width, false))
        .map(|entry| entry.kind);
    let first = kinds.next()?;
    Some(if kinds.all(|kind| kind == first) {
        first
    } else {
        ToolTranscriptKind::Tool
    })
}

pub(in crate::ui) fn format_exploration_action(
    name: &str,
    args: &serde_json::Value,
    home_path: Option<&str>,
) -> (String, String) {
    match name {
        "view_file" => {
            let path = args
                .get("TargetFile")
                .or_else(|| args.get("AbsolutePath"))
                .or_else(|| args.get("path"))
                .and_then(|value| value.as_str())
                .unwrap_or("?");
            ("Read".to_string(), contract_home_path(path, home_path))
        }
        "list_directory" | "list_dir" | "glob" => {
            let path = args
                .get("DirectoryPath")
                .or_else(|| args.get("SearchPath"))
                .or_else(|| args.get("path"))
                .or_else(|| args.get("pattern"))
                .and_then(|value| value.as_str())
                .unwrap_or(".");
            ("List".to_string(), contract_home_path(path, home_path))
        }
        "grep" | "grep_search" => {
            let query = args
                .get("Query")
                .or_else(|| args.get("query"))
                .or_else(|| args.get("pattern"))
                .and_then(|value| value.as_str())
                .unwrap_or("?");
            let path = args
                .get("SearchPath")
                .or_else(|| args.get("path"))
                .and_then(|value| value.as_str())
                .filter(|path| !path.is_empty() && *path != ".");
            let target = path
                .map(|path| format!("{query} in {}", contract_home_path(path, home_path)))
                .unwrap_or_else(|| query.to_string());
            ("Search".to_string(), target)
        }
        "find_symbol" | "codebase_search" | "codebase_symbol" => {
            let query = args
                .get("query")
                .or_else(|| args.get("Query"))
                .and_then(|value| value.as_str())
                .unwrap_or("?");
            ("Search".to_string(), query.to_string())
        }
        "get_project_map" => ("Read".to_string(), "project map".to_string()),
        _ => format_pi_tool_action(name, args, home_path),
    }
}

pub(in crate::ui) struct ToolTranscriptEntry {
    pub(in crate::ui) message_index: usize,
    pub(in crate::ui) tool_name: String,
    pub(in crate::ui) action: String,
    pub(in crate::ui) target: String,
    pub(in crate::ui) success: bool,
    pub(in crate::ui) status: String,
    pub(in crate::ui) body: Vec<Line<'static>>,
    pub(in crate::ui) kind: ToolTranscriptKind,
    pub(in crate::ui) diff_counts: Option<(usize, usize)>,
    /// Task completions folded into this row by [`fold_task_completions`],
    /// and how many of those did not succeed.
    pub(in crate::ui) earlier: usize,
    pub(in crate::ui) earlier_failed: usize,
    /// The target stands in for a command history no longer holds, so it is
    /// drawn as a note instead of as the command.
    pub(in crate::ui) target_is_note: bool,
    /// What the model said the call does: its `summary` argument.
    pub(in crate::ui) summary: Option<String>,
}

/// What a command or task row says when its command cannot be recovered.
const UNKNOWN_COMMAND_NOTE: &str = "(command not recorded)";

pub(super) fn target_is_missing(target: &str) -> bool {
    target.is_empty() || target == "?"
}

/// The command a background launch receipt quotes
/// (`… Command: <cmd>. Completion notification: …`).
fn launched_command(result: &str) -> Option<&str> {
    let rest = result.split_once(" Command: ")?.1;
    let command = rest
        .rsplit_once(". Completion notification: ")
        .map_or(rest, |(command, _)| command);
    (!command.trim().is_empty()).then_some(command)
}

/// Whether a command result is the receipt for a task that was started, not
/// the output of a command that ran.
fn is_launch_receipt(result: &str) -> bool {
    (result.starts_with("Task started in background.")
        || result.starts_with("Detached task started."))
        && launched_task_id(result).is_some()
}

/// The task id a completion names (`Task <id> completed.`).
fn completed_task_id(result: &str) -> Option<&str> {
    let id = result.strip_prefix("Task ")?.split_once(" completed.")?.0;
    (!id.is_empty() && !id.contains(char::is_whitespace)).then_some(id)
}

/// Tool name of the result a finished background task adds to history.
const TASK_COMPLETION_TOOL: &str = "background_task";

/// The task id a background launch receipt names (`… Task ID: <id>. Status: …`).
fn launched_task_id(result: &str) -> Option<&str> {
    let rest = result.split_once("Task ID: ")?.1;
    let id = rest
        .split(char::is_whitespace)
        .next()?
        .trim_end_matches('.');
    (!id.is_empty()).then_some(id)
}

fn message_tool_name(message: &ChatMessage) -> Option<String> {
    resolve_tool_result_name(
        None,
        message
            .tool_result
            .as_ref()
            .map(|result| result.tool_name.as_str()),
        &message.content,
    )
}

fn message_tool_payload(message: &ChatMessage) -> &str {
    message
        .content
        .split_once(": ")
        .map(|(_, result)| result)
        .unwrap_or(&message.content)
}

/// Outcome named by a `manage_task` `wait` result for `task_id`. A result the
/// model read through `wait` never becomes a `background_task` message.
fn waited_task_outcome(result: &str, task_id: &str) -> Option<(bool, String)> {
    let rest = result.strip_prefix(&format!("Task '{task_id}' "))?;
    if rest.starts_with("exited successfully") {
        Some((true, "completed".to_owned()))
    } else if rest.starts_with("cancelled") {
        Some((false, "cancelled".to_owned()))
    } else if let Some(code) = rest.strip_prefix("failed (exit code ") {
        let code = code.split(')').next().unwrap_or_default();
        Some(match code.parse::<i32>() {
            Ok(code) => (false, format!("exit {code}")),
            Err(_) => (false, "failed".to_owned()),
        })
    } else if rest.starts_with("terminated by")
        || rest.starts_with("spawn failed")
        || rest.starts_with("failed")
    {
        Some((false, "failed".to_owned()))
    } else {
        None
    }
}

/// How the task started by the launch receipt at `message_index` ended, read
/// from the later result for the same task id. `None` while history holds no
/// such result, which is what a still-running task looks like.
///
/// Deriving this per render keeps history append-only: the receipt the model
/// saw is never rewritten.
fn background_launch_outcome(
    history: &[ChatMessage],
    message_index: usize,
    launch_result: &str,
) -> Option<(bool, String)> {
    let task_id = launched_task_id(launch_result)?;
    let completed = format!("Task {task_id} completed.");
    history[message_index + 1..]
        .iter()
        .filter(|message| message.role == "tool")
        .find_map(|message| {
            let payload = message_tool_payload(message);
            match message_tool_name(message)?.as_str() {
                TASK_COMPLETION_TOOL if payload.starts_with(&completed) => {
                    Some(tool_result_status(message, TASK_COMPLETION_TOOL, payload))
                }
                "manage_task" => waited_task_outcome(payload, task_id),
                _ => None,
            }
        })
}

/// Command and output of a task completion (`Task <id> completed. Command:
/// <cmd>. Output:\n<output>`).
fn task_completion_parts(result: &str) -> (Option<&str>, &str) {
    let Some((head, output)) = result.split_once(" Output:\n") else {
        return (None, result);
    };
    let command = head
        .split_once(" Command: ")
        .map(|(_, command)| command.strip_suffix('.').unwrap_or(command));
    (command, output)
}

/// Draw each run of consecutive task completions as its latest one.
///
/// Tasks that finish during a turn join history together at its end, so ten
/// tasks used to add ten rows. The kept entry counts what it stands for; the
/// expand key and a click act on it alone, so they open the latest output.
pub(in crate::ui) fn fold_task_completions(
    entries: Vec<ToolTranscriptEntry>,
) -> Vec<ToolTranscriptEntry> {
    let mut folded: Vec<ToolTranscriptEntry> = Vec::with_capacity(entries.len());
    for mut entry in entries {
        if entry.tool_name == TASK_COMPLETION_TOOL
            && let Some(previous) = folded
                .last()
                .filter(|previous| previous.tool_name == TASK_COMPLETION_TOOL)
        {
            entry.earlier = previous.earlier + 1;
            entry.earlier_failed = previous.earlier_failed + usize::from(!previous.success);
            folded.pop();
        }
        folded.push(entry);
    }
    folded
}

/// ` · +2 earlier` behind a folded task completion row.
pub(super) fn earlier_completions_suffix(entry: &ToolTranscriptEntry) -> Option<String> {
    (entry.earlier > 0).then(|| {
        if entry.earlier_failed > 0 {
            format!(
                " · +{} earlier ({} failed)",
                entry.earlier, entry.earlier_failed
            )
        } else {
            format!(" · +{} earlier", entry.earlier)
        }
    })
}

pub(in crate::ui) fn tool_call_arguments(
    state: &RenderSnapshot,
    message_index: usize,
    tool_name: &str,
) -> serde_json::Value {
    let history = state.active_history();
    let message = &history[message_index];
    if let Some(call_id) = message.tool_call_id.as_deref() {
        return history[..message_index]
            .iter()
            .rev()
            .filter(|message| message.role == "assistant")
            .flat_map(|message| message.tool_calls.iter().rev())
            .find(|call| call.id == call_id)
            .and_then(|call| serde_json::from_str(&call.arguments).ok())
            .unwrap_or(serde_json::Value::Null);
    }

    let candidates = state.tool_call_candidate_indices();
    let before_result = candidates.partition_point(|index| *index < message_index);

    // A call the scheduler held runs in a later round, and its result joins
    // that round without a call id. Counting results after the nearest
    // assistant message then points past that message's calls, at nothing or
    // at an unrelated earlier call. The hash the record keeps of its
    // arguments names the call itself. Held calls are released when the user
    // speaks, so the call is always within the current turn.
    if let Some(hash) = message
        .tool_result
        .as_ref()
        .map(|record| record.arguments_hash.as_str())
        .filter(|hash| !hash.is_empty())
    {
        let turn_start = history[..message_index]
            .iter()
            .rposition(|message| message.role == "user")
            .unwrap_or(0);
        for &assistant_index in candidates[..before_result]
            .iter()
            .rev()
            .take_while(|index| **index >= turn_start)
        {
            let calls = rustcode_tool_protocol::resolve_tool_calls(
                &history[assistant_index],
                state.active_tool_protocol(),
            );
            if let Some(call) = calls.into_iter().find(|call| {
                call.name == tool_name
                    && rustcode::controller::tool_arguments_hash(&call.arguments) == hash
            }) {
                return call.arguments;
            }
        }
    }

    for &assistant_index in candidates[..before_result].iter().rev() {
        let assistant = &history[assistant_index];
        let calls =
            rustcode_tool_protocol::resolve_tool_calls(assistant, state.active_tool_protocol());
        if !calls.iter().any(|call| call.name == tool_name) {
            continue;
        }
        let prior_same_name_results = history[assistant_index + 1..message_index]
            .iter()
            .filter(|message| {
                message.role == "tool"
                    && resolve_tool_result_name(
                        None,
                        message
                            .tool_result
                            .as_ref()
                            .map(|result| result.tool_name.as_str()),
                        &message.content,
                    )
                    .as_deref()
                        == Some(tool_name)
            })
            .count();
        if let Some(call) = calls
            .into_iter()
            .filter(|call| call.name == tool_name)
            .nth(prior_same_name_results)
        {
            return call.arguments;
        }
    }

    serde_json::Value::Null
}

pub(in crate::ui) fn tool_transcript_entry(
    state: &RenderSnapshot,
    message_index: usize,
    width: u16,
    show_picker: bool,
) -> Option<ToolTranscriptEntry> {
    let message = state.active_history().get(message_index)?;
    if message.role != "tool" {
        return None;
    }
    if message
        .tool_result
        .as_ref()
        .and_then(|record| record.error_kind.as_deref())
        .is_some_and(|kind| kind == "Deferred")
        || message
            .content
            .contains("error: intentionally deferred by the scheduler")
    {
        return None;
    }
    let tool_name = resolve_tool_result_name(
        None,
        message
            .tool_result
            .as_ref()
            .map(|result| result.tool_name.as_str()),
        &message.content,
    )
    .unwrap_or_else(|| "Tool".to_owned());
    if tool_result_is_hidden(&tool_name) {
        return None;
    }

    let result = message
        .content
        .split_once(": ")
        .map(|(_, result)| result)
        .unwrap_or(&message.content);
    let kind = tool_transcript_kind(&tool_name);
    let is_task_completion = tool_name == TASK_COMPLETION_TOOL;
    let (task_command, task_output) = if is_task_completion {
        task_completion_parts(result)
    } else {
        (None, result)
    };
    let (action, mut target) = if kind == ToolTranscriptKind::Explored {
        let args = tool_call_arguments(state, message_index, &tool_name);
        format_exploration_action(&tool_name, &args, state.home_path())
    } else {
        tool_result_action(state, message_index, &tool_name)
    };
    let recorded_command = message
        .tool_result
        .as_ref()
        .and_then(|record| record.command.as_deref())
        .filter(|command| !command.trim().is_empty());
    let mut target_is_note = false;
    if is_task_completion && target_is_missing(&target) {
        // No call precedes a completion, so name the task by its command, or
        // by its id when the result kept no command. The row fits it.
        target = recorded_command
            .or(task_command.filter(|command| !command.trim().is_empty()))
            .or_else(|| completed_task_id(result))
            .map(str::to_owned)
            .unwrap_or_else(|| {
                target_is_note = true;
                UNKNOWN_COMMAND_NOTE.to_owned()
            });
    } else if kind == ToolTranscriptKind::Command && target_is_missing(&target) {
        // The call could not be found (history trimmed, or a session written
        // before results were matched by hash): the result still records what
        // ran, and a launch receipt quotes it.
        match recorded_command.or_else(|| launched_command(result)) {
            Some(command) => target = command.to_owned(),
            None => {
                target_is_note = true;
                target = launched_task_id(result)
                    .map(|id| format!("(task {id})"))
                    .unwrap_or_else(|| UNKNOWN_COMMAND_NOTE.to_owned());
            }
        }
    }
    let (mut success, mut status) = tool_result_status(message, &tool_name, result);
    if status == "background"
        && let Some(outcome) =
            background_launch_outcome(state.active_history(), message_index, result)
    {
        (success, status) = outcome;
    }
    let edit_diff = if kind == ToolTranscriptKind::Edit && success && !edit_result_is_noop(result) {
        message
            .diff
            .as_deref()
            .filter(|diff| !diff.is_empty() && !diff.contains('\0'))
            .or_else(|| embedded_edit_diff(result))
    } else {
        None
    };
    let diff_counts = edit_diff.and_then(edit_diff_counts);
    // Every tool carries what it returned. An edit shows its diff instead of
    // the receipt that repeats it.
    let mut body = if let Some(diff) = edit_diff {
        cached_file_edit_diff(
            diff,
            &target,
            // Reserve the side spine the body hangs under. The diff pads every
            // row to this width, so a row wider than the space beside the spine
            // wraps its padding onto a row of its own.
            usize::from(width).saturating_sub(tool_body_spine(show_picker).width()),
            show_picker,
        )
    } else if is_launch_receipt(result) {
        // The receipt repeats the command and tells the model how to wait for
        // the task. The row already says both; the output comes with the
        // task's own row.
        Vec::new()
    } else if kind == ToolTranscriptKind::Edit {
        // The receipt of an edit only restates the path; its lines come from
        // the diff above or the synthesized preview below.
        Vec::new()
    } else {
        // The entry always carries its output; whether it is shown is the
        // group renderer's decision (verbosity default, or opened).
        cached_tool_result(
            if is_task_completion {
                "run_command"
            } else {
                &tool_name
            },
            task_output,
            width as usize,
            &rustcode::controller::Verbosity::Low,
            show_picker,
        )
    };
    if kind == ToolTranscriptKind::Edit && success && edit_result_is_noop(result) {
        status = "no changes".to_owned();
    }
    // Write/edit calls whose result carries no embedded diff (e.g.
    // `write_to_file` reports only `wrote 'path' (N lines, M bytes)`) still
    // need their changed lines at low verbosity (#1567). Synthesize an
    // added-lines preview from the call arguments; no-op and failed changes
    // keep their truthful single-line status.
    if kind == ToolTranscriptKind::Edit
        && success
        && !edit_result_is_noop(result)
        && !edit_diff_unavailable(result)
        && edit_diff.is_none()
        && !result_has_embedded_diff(result)
    {
        let args = tool_call_arguments(state, message_index, &tool_name);
        let preview = synthesized_edit_preview(
            &tool_name,
            &args,
            result,
            success,
            // Padded rows, so the same spine reservation as a real diff.
            usize::from(width).saturating_sub(tool_body_spine(show_picker).width()),
            show_picker,
        );
        if !preview.is_empty() {
            // Keep the synthesized code at the head of the capped body so the
            // five-row preview shows its beginning before the omitted marker.
            // The title row already carries the edited path.
            let status = std::mem::take(&mut body);
            body = preview;
            body.extend(status);
        }
    }

    let summary = call_summary(&tool_call_arguments(state, message_index, &tool_name));
    Some(ToolTranscriptEntry {
        message_index,
        tool_name,
        action,
        target,
        success,
        status,
        body,
        kind,
        diff_counts,
        earlier: 0,
        earlier_failed: 0,
        target_is_note,
        summary,
    })
}

/// Whether an assistant step between two tool rounds shows nothing: it only
/// carries the calls of the next round. Such a step sits inside the tool
/// block around it. A step that says or thinks something is a boundary: its
/// text is rendered as text and the next round opens a block of its own.
pub(crate) fn tool_step_is_silent(state: &RenderSnapshot, index: usize) -> bool {
    let Some(message) = state.active_history().get(index) else {
        return false;
    };
    message.role == "assistant"
        && !message.conversation_recap
        && (!message.tool_calls.is_empty()
            || !rustcode_tool_protocol::resolve_tool_calls(message, state.active_tool_protocol())
                .is_empty())
        // The renderer is the authority on what shows. Whether a block is
        // empty does not depend on the width, and an empty message skips it.
        && (message.content.trim().is_empty()
            || crate::ui::render_committed_history_block_snapshot(state, index, 80).is_empty())
}
