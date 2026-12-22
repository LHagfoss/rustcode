use crate::app::{ChatMessage, ToolResultRecord};
use rustcode_tool_protocol::{ToolCall, resolve_tool_calls};

pub const MAX_CONTEXT_FRAGMENT_CHARS: usize = 16 * 1024;
pub const MAX_CONTEXT_TAIL_CHARS: usize = 48 * 1024;
const MAX_TOOL_CONTINUITY_CHARS: usize = 512;

/// Immutable instruction inputs assembled fresh for every provider request.
/// They are deliberately not persisted in conversation history: resume,
/// retry, and compaction all reconstruct them from current configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RequestInstructions<'a> {
    pub(crate) base: &'a str,
    pub(crate) developer: Option<&'a str>,
    pub(crate) generation: Option<u64>,
}

impl<'a> RequestInstructions<'a> {
    pub(crate) const fn new(base: &'a str, developer: Option<&'a str>) -> Self {
        Self {
            base,
            developer,
            generation: None,
        }
    }
}

/// Provider-independent history representation. Persisted `ChatMessage`
/// values remain backward-compatible, while requests are normalized through
/// explicit variants so tool calls and results cannot silently change roles.
#[derive(Debug, PartialEq)]
pub(crate) enum HistoryEntry<'a> {
    User(&'a str),
    Assistant(&'a str),
    ToolCall(ToolCall),
    ToolResult {
        tool_name: &'a str,
        content: &'a str,
        metadata: Option<&'a ToolResultRecord>,
    },
    System(&'a str),
    CompactionSummary(&'a str),
    Lifecycle(&'a str),
}

#[cfg(test)]
pub(crate) fn normalize_history(history: &[ChatMessage]) -> impl Iterator<Item = HistoryEntry<'_>> {
    history.iter().map(normalize_message)
}

fn normalize_message(message: &ChatMessage) -> HistoryEntry<'_> {
    match message.role.as_str() {
        "user" => HistoryEntry::User(&message.content),
        "assistant" => {
            if !message.tool_calls.is_empty() {
                HistoryEntry::Assistant(&message.content)
            } else {
                let calls = resolve_tool_calls(message, crate::config::ToolProtocol::Json);
                if calls.len() == 1 {
                    HistoryEntry::ToolCall(calls.into_iter().next().expect("one call"))
                } else {
                    HistoryEntry::Assistant(&message.content)
                }
            }
        }
        "tool" => {
            let (tool_name, content) = message
                .content
                .split_once(": ")
                .unwrap_or(("tool", message.content.as_str()));
            HistoryEntry::ToolResult {
                tool_name,
                content,
                metadata: message.tool_result.as_ref(),
            }
        }
        "system"
            if message
                .content
                .starts_with(crate::network::compaction::SUMMARY_MARKER) =>
        {
            HistoryEntry::CompactionSummary(&message.content)
        }
        "system" if message.content.starts_with('[') => HistoryEntry::Lifecycle(&message.content),
        "system" => HistoryEntry::System(&message.content),
        _ => HistoryEntry::Lifecycle(&message.content),
    }
}

/// Persisted tool records are intentionally rich for replay, UI, and
/// diagnostics. The model only needs the small execution contract that
/// explains whether the result is usable and how to recover from it. Keeping
/// this projection at the provider boundary avoids repeating tool names and
/// other durable bookkeeping in every subsequent request. The compact
/// arguments hash remains because replay and duplicate-call recovery use it as
/// the stable identity of the tool invocation.
fn compact_tool_result_metadata(metadata: &ToolResultRecord) -> String {
    let mut compact = serde_json::Map::new();
    compact.insert("success".into(), serde_json::json!(metadata.success));
    compact.insert(
        "completeness".into(),
        serde_json::json!(metadata.resolved_completeness().as_str()),
    );
    if !metadata.arguments_hash.is_empty() {
        compact.insert(
            "arguments_hash".into(),
            serde_json::json!(metadata.arguments_hash),
        );
    }
    if metadata.pending {
        compact.insert("pending".into(), serde_json::json!(true));
    }
    if metadata.payload_truncated {
        compact.insert("payload_truncated".into(), serde_json::json!(true));
    }
    if let Some(exit_code) = metadata.exit_code {
        compact.insert("exit_code".into(), serde_json::json!(exit_code));
    }
    if !metadata.changed_paths.is_empty() {
        compact.insert(
            "changed_paths".into(),
            serde_json::json!(metadata.changed_paths),
        );
    }
    if let Some(error_kind) = metadata.error_kind.as_deref() {
        compact.insert("error_kind".into(), serde_json::json!(error_kind));
    }
    if metadata.retryable {
        compact.insert("retryable".into(), serde_json::json!(true));
    }
    if metadata.replayed {
        compact.insert("replayed".into(), serde_json::json!(true));
    }
    if let Some(artifact) = metadata.full_output_artifact.as_deref() {
        compact.insert("full_output_artifact".into(), serde_json::json!(artifact));
    }
    if let Some(inspection) = metadata.inspection.as_ref() {
        compact.insert(
            "inspection".into(),
            serde_json::to_value(inspection).unwrap_or(serde_json::Value::Null),
        );
    }
    serde_json::to_string(&compact).unwrap_or_else(|_| "{}".to_string())
}

/// Indices of older exact-duplicate file reads excluded from the request.
///
/// Pure, non-mutating selection (#985): storage keeps every message verbatim
/// and only the rendered request drops the redundant older copy, while the
/// newer identical read is retained verbatim. Reads with different content
/// remain intact, as do errors, truncated reads, and recent raw context.
///
/// A structured duplicate is removed as a complete call/result exchange from
/// the provider projection. The persisted messages remain lossless, and an
/// answer from another scope must not satisfy a reused id in the active
/// request.
pub(crate) fn redundant_tool_result_indices(
    history: &[ChatMessage],
    keep_recent_count: usize,
) -> std::collections::HashSet<usize> {
    let cutoff = history.len().saturating_sub(keep_recent_count);
    let mut seen = std::collections::HashSet::new();
    let mut redundant = std::collections::HashSet::new();
    for (index, message) in history.iter().enumerate().rev() {
        let Some(key) = duplicate_file_read_key(&message.content) else {
            continue;
        };
        if !seen.insert(key) && index < cutoff {
            redundant.insert(index);
        }
    }
    redundant
}

fn duplicate_file_read_key(content: &str) -> Option<String> {
    let (name, body) = content.split_once(": ")?;
    if !matches!(name, "view_file" | "read_file") {
        return None;
    }
    let header = body.lines().next()?;
    if !header.starts_with("[File: ")
        || body.contains("[Truncated:")
        || body.contains("[Unchanged read replay:")
        || body.starts_with("[Unchanged since")
    {
        return None;
    }
    Some(format!("{name}\0{header}\0{body}"))
}

fn announcing_call_index(
    history: &[ChatMessage],
    result_index: usize,
    call_id: &str,
) -> Option<usize> {
    history[..result_index]
        .iter()
        .enumerate()
        .rev()
        .find(|(index, message)| {
            message.tool_calls.iter().any(|call| call.id == call_id)
                && history[index + 1..result_index]
                    .iter()
                    .all(|between| between.role == "tool")
        })
        .map(|(index, _)| index)
}

fn has_late_tool_result(history: &[ChatMessage], announcement_index: usize, call_id: &str) -> bool {
    for message in &history[announcement_index + 1..] {
        if message.role == "assistant" && message.tool_calls.iter().any(|call| call.id == call_id) {
            return false;
        }
        if message.role == "tool" && message.tool_call_id.as_deref() == Some(call_id) {
            return true;
        }
    }
    false
}

/// A tool result that only records a cancelled turn (#1592).
///
/// History keeps it verbatim so the transcript still shows what the turn was
/// doing when the user stopped it, but replaying it re-sent
/// `error: tool execution cancelled by user` plus `error_kind: "Cancelled"` on
/// every later prompt and permanently painted that tool as a failing call.
fn is_cancelled_tool_result(message: &ChatMessage) -> bool {
    message
        .tool_result
        .as_ref()
        .and_then(|record| record.parsed_error_kind())
        == Some(crate::tools::ToolErrorKind::Cancelled)
}

/// Provider text for a call the harness never ran. The cancelled result itself
/// is replaced by this stub rather than dropped: the announcement still needs
/// exactly one answer, and rewriting only the rendered payload keeps history
/// append-only (#985) while removing the cancellation noise from every later
/// prompt (#1592).
const UNRUN_CALL_RESULT: &str = "error: this call did not run — the turn ended before it could";

/// The harness stop marker the terminal renders as `User Stopped`. It is turn
/// bookkeeping rather than conversation, so it stays in history for the user
/// and leaves the provider projection (#1592).
fn is_turn_cancelled_marker_message(message: &ChatMessage) -> bool {
    message.role == "system"
        && crate::network::lifecycle::is_turn_cancelled_marker(&message.content)
}

/// A bounded, named piece of turn-varying context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ContextFragment {
    pub name: String,
    pub content: String,
}

impl ContextFragment {
    pub fn new(name: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            content: content.into(),
        }
    }

    fn render(&self) -> String {
        let mut content = self.content.clone();
        if content.len() > MAX_CONTEXT_FRAGMENT_CHARS {
            content.truncate(content.floor_char_boundary(MAX_CONTEXT_FRAGMENT_CHARS));
            content.push_str("\n[context fragment truncated]");
        }
        content
    }
}

pub(crate) fn render_context_fragments(fragments: &[ContextFragment]) -> String {
    let mut rendered = String::new();
    for fragment in fragments {
        let content = fragment.render();
        if content.is_empty() {
            continue;
        }
        if !rendered.is_empty() {
            rendered.push_str("\n\n");
        }
        rendered.push_str(&content);
        if rendered.len() >= MAX_CONTEXT_TAIL_CHARS {
            rendered.truncate(rendered.floor_char_boundary(MAX_CONTEXT_TAIL_CHARS));
            rendered.push_str("\n[context tail truncated]");
            break;
        }
    }
    rendered
}

/// Convert normalized conversation history into provider message values.
///
/// Tool outputs are represented as user-context messages and user messages
/// retain multimodal content. Keeping this conversion in one place prevents
/// the raw CLI and TUI from drifting as the context manager evolves.
#[cfg(test)]
pub(crate) fn to_messages(
    history: &[ChatMessage],
    system_prompt: impl Into<String>,
) -> Vec<serde_json::Value> {
    let system_prompt = system_prompt.into();
    to_messages_with_instructions(history, RequestInstructions::new(&system_prompt, None))
}

#[cfg(test)]
pub(crate) fn to_messages_with_instructions(
    history: &[ChatMessage],
    instructions: RequestInstructions<'_>,
) -> Vec<serde_json::Value> {
    to_messages_with_scope(history, instructions, RequestHistoryScope::Full)
}

/// Render the full persisted history for an active model turn.
pub(crate) fn to_messages_for_request(
    history: &[ChatMessage],
    instructions: RequestInstructions<'_>,
) -> Vec<serde_json::Value> {
    to_messages_with_scope(history, instructions, RequestHistoryScope::Full)
}

/// Render a request with an explicit history scope. Request assembly starts
/// with `Full` and retries with `RecentTurns` only when its measured preflight
/// exceeds the safe context target.
pub(crate) fn to_messages_for_request_with_scope(
    history: &[ChatMessage],
    instructions: RequestInstructions<'_>,
    scope: RequestHistoryScope,
) -> Vec<serde_json::Value> {
    to_messages_with_scope(history, instructions, scope)
}

/// Check the final OpenAI-compatible native-tool message sequence immediately
/// before sending it. Provider parsers require each assistant tool-call batch
/// to be followed by exactly one tool result per announced ID, with no other
/// conversation message interleaved in the batch.
pub(crate) fn validate_native_tool_messages(messages: &[serde_json::Value]) -> Result<(), String> {
    let mut index = 0;
    while index < messages.len() {
        let message = &messages[index];
        if message["role"] == "tool" {
            return Err(format!(
                "tool result at message {index} has no immediately preceding assistant tool-call batch"
            ));
        }
        let Some(calls) = message["tool_calls"].as_array() else {
            index += 1;
            continue;
        };
        if calls.is_empty() {
            index += 1;
            continue;
        }

        let mut pending = std::collections::BTreeSet::new();
        for call in calls {
            let Some(call_id) = call["id"].as_str().filter(|id| !id.is_empty()) else {
                return Err(format!(
                    "assistant message {index} contains a native tool call without a call ID"
                ));
            };
            if !pending.insert(call_id.to_owned()) {
                return Err(format!(
                    "assistant message {index} announces native tool call ID {call_id:?} more than once"
                ));
            }
        }

        while !pending.is_empty() {
            let result_index = index + 1;
            let Some(result) = messages.get(result_index) else {
                let missing = pending.iter().next().expect("pending result ID");
                return Err(format!(
                    "assistant message {index} announces native tool call {missing:?} without a matching tool result"
                ));
            };
            let Some(result_id) = result["tool_call_id"].as_str() else {
                let missing = pending.iter().next().expect("pending result ID");
                return Err(format!(
                    "assistant message {index} announces native tool call {missing:?}, but the next message is not its tool result"
                ));
            };
            if result["role"] != "tool" || !pending.remove(result_id) {
                let missing = pending.iter().next().expect("pending result ID");
                return Err(format!(
                    "assistant message {index} announces native tool call {missing:?}, but message {result_index} has an unexpected tool result ID {result_id:?}"
                ));
            }
            index += 1;
        }
        index += 1;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RequestHistoryScope {
    Full,
    RecentTurns,
}

fn to_messages_with_scope(
    history: &[ChatMessage],
    instructions: RequestInstructions<'_>,
    scope: RequestHistoryScope,
) -> Vec<serde_json::Value> {
    let mut messages = vec![serde_json::json!({
        "role": "system",
        "content": instructions.base,
    })];
    if let Some(developer) = instructions.developer.filter(|value| !value.is_empty()) {
        messages.push(serde_json::json!({
            "role": "developer",
            "content": developer,
        }));
    }
    let mut first_user = true;

    let redundant = match scope {
        RequestHistoryScope::Full => std::collections::HashSet::new(),
        RequestHistoryScope::RecentTurns => {
            redundant_tool_result_indices(history, super::compaction::KEEP_RECENT_TURNS)
        }
    };
    let turn_starts = request_turn_starts(history);
    let included: std::collections::HashSet<usize> = history
        .iter()
        .enumerate()
        .filter(|(index, message)| {
            should_include_request_message(*index, message, scope, turn_starts)
                && !redundant.contains(index)
        })
        .map(|(index, _)| index)
        .collect();
    let redundant_calls: std::collections::HashSet<(usize, String)> = redundant
        .iter()
        .filter_map(|result_index| {
            let call_id = history[*result_index].tool_call_id.as_ref()?;
            let announcement = announcing_call_index(history, *result_index, call_id)?;
            Some((announcement, call_id.clone()))
        })
        .collect();
    let rendered_calls: std::collections::HashMap<usize, Vec<crate::app::ToolCallRef>> = included
        .iter()
        .filter_map(|index| {
            let message = &history[*index];
            if message.role != "assistant" || message.tool_calls.is_empty() {
                return None;
            }
            let calls = message
                .tool_calls
                .iter()
                .filter(|call| !redundant_calls.contains(&(*index, call.id.clone())))
                .cloned()
                .collect::<Vec<_>>();
            Some((*index, calls))
        })
        .collect();
    let answered: std::collections::HashSet<(usize, String)> = history
        .iter()
        .enumerate()
        .filter_map(|(index, message)| {
            let call_id = message.tool_call_id.as_deref()?;
            let announcement = announcing_call_index(history, index, call_id)?;
            (included.contains(&announcement)
                && included.contains(&index)
                && rendered_calls
                    .get(&announcement)
                    .is_some_and(|calls| calls.iter().any(|call| call.id == call_id)))
            .then_some((announcement, call_id.to_owned()))
        })
        .collect();
    let announced: std::collections::HashSet<(usize, String)> = rendered_calls
        .iter()
        .flat_map(|(index, calls)| calls.iter().map(|call| (*index, call.id.clone())))
        .collect();

    for (index, message) in history.iter().enumerate() {
        if !included.contains(&index) {
            continue;
        }
        if message.conversation_recap {
            continue;
        }
        let orphan_result = message.tool_call_id.as_deref().is_some_and(|id| {
            match announcing_call_index(history, index, id) {
                Some(announcement) => !announced.contains(&(announcement, id.to_owned())),
                None => true,
            }
        });
        let evidence_projection = (scope == RequestHistoryScope::RecentTurns)
            .then(|| {
                crate::evidence::project(
                    message,
                    instructions.generation,
                    index
                        >= history
                            .len()
                            .saturating_sub(super::compaction::KEEP_RECENT_TURNS),
                )
            })
            .flatten();
        let projected_message =
            if rendered_calls.contains_key(&index) || evidence_projection.is_some() {
                let mut projected = message.clone();
                if let Some(calls) = rendered_calls.get(&index) {
                    projected.tool_calls = calls.clone();
                }
                if let Some(content) = evidence_projection {
                    let name = projected
                        .tool_result
                        .as_ref()
                        .map(|r| r.tool_name.as_str())
                        .unwrap_or("tool");
                    projected.content = format!("{name}: {content}");
                }
                Some(projected)
            } else {
                None
            };
        let message_for_render = projected_message.as_ref().unwrap_or(message);
        if let Some(structured) = (!orphan_result)
            .then(|| structured_message(message_for_render))
            .flatten()
        {
            messages.push(structured);
            for call in rendered_calls
                .get(&index)
                .into_iter()
                .flat_map(|calls| calls.iter())
                .filter(|call| !answered.contains(&(index, call.id.clone())))
            {
                let content = if has_late_tool_result(history, index, &call.id) {
                    "error: this call's result arrived after the conversation moved on"
                } else {
                    UNRUN_CALL_RESULT
                };
                messages.push(serde_json::json!({
                    "role": "tool",
                    "tool_call_id": call.id,
                    "content": content,
                }));
            }
            continue;
        }
        let entry = normalize_message(message_for_render);
        messages.push(match entry {
        HistoryEntry::ToolResult { tool_name, content, metadata } => {
            let (content, metadata) = if is_cancelled_tool_result(message_for_render) {
                (UNRUN_CALL_RESULT, None)
            } else {
                (content, metadata)
            };
            let metadata_line = metadata
                .map(|value| format!("\nmetadata: {}", compact_tool_result_metadata(value)))
                .unwrap_or_default();
            serde_json::json!({
                "role": "user",
                "content": format!("<tool_result>\n{}: {}{}\n</tool_result>", tool_name, content, metadata_line),
            })
        },
        HistoryEntry::User(content) if first_user => {
            first_user = false;
            serde_json::json!({
                "role": "user",
                "content": super::parse_multimodal_content(&content),
            })
        }
        HistoryEntry::User(content) => serde_json::json!({
            "role": "user",
            "content": super::parse_multimodal_content(&content),
        }),
        HistoryEntry::ToolCall(call) => serde_json::json!({
            "role": "assistant",
            "content": format!("```tool\n{}\n```", serde_json::json!({"name": call.name, "arguments": call.arguments})),
        }),
        HistoryEntry::Assistant(content) => {
            let prose = rustcode_tool_protocol::text::strip_think_blocks(&content);
            let prose = prose.trim();
            let final_content = if prose.is_empty() {
                "(completed reasoning)".to_string()
            } else {
                prose.to_string()
            };
            serde_json::json!({
                "role": "assistant",
                "content": final_content,
            })
        }
        HistoryEntry::System(content) => runtime_notice("historical_system", content),
        HistoryEntry::CompactionSummary(content) => runtime_notice("compaction", content),
        HistoryEntry::Lifecycle(content) => runtime_notice("lifecycle", content),
        });
    }

    messages
}

fn request_turn_starts(history: &[ChatMessage]) -> Option<(usize, Option<usize>)> {
    let mut users = history
        .iter()
        .enumerate()
        .filter(|(_, message)| message.role == "user")
        .map(|(index, _)| index);
    let active = users.next_back()?;
    let previous = users.next_back();
    Some((active, previous))
}

fn is_compaction_summary(message: &ChatMessage) -> bool {
    message.role == "system"
        && message
            .content
            .starts_with(crate::network::compaction::SUMMARY_MARKER)
}

fn is_lifecycle_notice(message: &ChatMessage) -> bool {
    message.role == "system" && !is_compaction_summary(message)
}

fn is_durable_older_message(message: &ChatMessage) -> bool {
    if message.conversation_recap || is_lifecycle_notice(message) {
        return is_compaction_summary(message);
    }
    match message.role.as_str() {
        "tool" => false,
        "assistant" => message.tool_calls.is_empty(),
        _ => true,
    }
}

fn should_include_request_message(
    index: usize,
    message: &ChatMessage,
    scope: RequestHistoryScope,
    turn_starts: Option<(usize, Option<usize>)>,
) -> bool {
    if message.conversation_recap {
        return false;
    }
    if is_turn_cancelled_marker_message(message) {
        return false;
    }
    match scope {
        RequestHistoryScope::Full => true,
        RequestHistoryScope::RecentTurns => {
            let Some((active_start, previous_start)) = turn_starts else {
                return true;
            };
            if index >= active_start {
                return true;
            }
            if previous_start.is_some_and(|start| index >= start) {
                return !is_lifecycle_notice(message);
            }
            is_durable_older_message(message)
        }
    }
}

fn runtime_notice(kind: &str, content: &str) -> serde_json::Value {
    let mut bounded = content.to_string();
    if bounded.len() > MAX_CONTEXT_FRAGMENT_CHARS {
        bounded.truncate(bounded.floor_char_boundary(MAX_CONTEXT_FRAGMENT_CHARS));
        bounded.push_str("\n[runtime notice truncated]");
    }
    serde_json::json!({
        "role": "user",
        "content": format!(
            "<rustcode_runtime_notice provenance=\"{kind}\">\n{bounded}\n</rustcode_runtime_notice>"
        ),
    })
}

/// Provider message for one history entry when the transcript carries call ids,
/// or `None` when this history has none and the text rendering applies.
fn structured_message(message: &ChatMessage) -> Option<serde_json::Value> {
    match message.role.as_str() {
        "assistant" if !message.tool_calls.is_empty() => {
            let calls: Vec<serde_json::Value> = message
                .tool_calls
                .iter()
                .map(|call| {
                    serde_json::json!({
                        "id": call.id,
                        "type": "function",
                        "function": {
                            "name": call.name,
                            "arguments": call.arguments,
                            "thought_signature": "context",
                        },
                    })
                })
                .collect();
            let prose = rustcode_tool_protocol::text::strip_tool_call_syntax(&message.content);
            let prose = prose.trim();
            let content = if prose.is_empty() {
                serde_json::Value::String(tool_continuity_note(message))
            } else {
                serde_json::Value::String(prose.to_string())
            };
            Some(serde_json::json!({
                "role": "assistant",
                "content": content,
                "tool_calls": calls,
            }))
        }
        "tool" => {
            let call_id = message.tool_call_id.as_ref()?;
            if is_cancelled_tool_result(message) {
                return Some(serde_json::json!({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": UNRUN_CALL_RESULT,
                }));
            }
            let content = message
                .content
                .split_once(": ")
                .map(|(_, rest)| rest.to_string())
                .unwrap_or_else(|| message.content.clone());
            let content = if let Some(metadata) = message.tool_result.as_ref() {
                format!(
                    "{content}\n[result_metadata: {}]",
                    compact_tool_result_metadata(metadata)
                )
            } else {
                content
            };
            Some(serde_json::json!({
                "role": "tool",
                "tool_call_id": call_id,
                "content": content,
            }))
        }
        _ => None,
    }
}

/// Keep a compact action breadcrumb when an assistant tool turn contained only
/// private reasoning. The structured call remains the source of truth for its
/// arguments; this note only makes the attempted action and resume intent
/// explicit without replaying the reasoning itself.
fn tool_continuity_note(message: &ChatMessage) -> String {
    let mut names = String::new();
    for call in &message.tool_calls {
        if !names.is_empty() {
            names.push_str(", ");
        }
        names.push('`');
        names.push_str(&call.name);
        names.push('`');
    }
    let mut note = format!(
        "[Continuity: attempted {names}; use the tool result to continue the pending task without repeating this call unless needed.]"
    );
    if note.len() > MAX_TOOL_CONTINUITY_CHARS {
        const SUFFIX: &str = "...; continue from the tool result.]";
        let keep = MAX_TOOL_CONTINUITY_CHARS.saturating_sub(SUFFIX.len());
        note.truncate(note.floor_char_boundary(keep));
        note.push_str(SUFFIX);
    }
    note
}

#[cfg(test)]
#[path = "history_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "history_evidence_projection_tests.rs"]
mod evidence_projection_tests;
