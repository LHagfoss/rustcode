use super::*;

pub(crate) fn completion_block_message(failed: usize) -> String {
    format!(
        "[Finish blocked — {failed} edit(s) were attempted in this task and every one failed, so this task \
wrote nothing. Exactly one of these is true; establish which from a fresh read, then act.\n\
 1. The change still needs making — make it, verify it, then finish.\n\
 2. The workspace is already in the requested state, possibly from before this task began — say exactly \
that and finish. This is a valid outcome and requires no edit.\n\
 3. The change cannot be made — finish by stating why.\n\
Do NOT edit something else, delete existing content, or reverse the request in order to clear this check. \
An edit that moves the workspace further from what was asked is worse than writing nothing.]"
    )
}

/// Whether a `system` history entry is something the model must actually read.
///
/// Everything the harness tells the model — loop warnings, rejected tool calls,
/// blocked completions, compaction summaries — is written into history as a
/// system message. Those were filtered out of the request, so the harness spent
/// entire sessions correcting a model that never received a word of it: one
/// session issued 25 loop warnings while the model repeated the same read 25
/// times, having been told nothing.
///
/// Session chatter that only makes sense in the TUI (command output, model
/// switches) stays out: it is noise in the prompt and was never meant for the
/// model. Harness notes are bracketed; compaction summaries carry their marker.
pub(crate) fn is_model_directed_note(message: &ChatMessage) -> bool {
    message.role == "system"
        && (message.content.starts_with('[')
            || message
                .content
                .starts_with(crate::network::compaction::SUMMARY_MARKER))
}

/// Largest read output kept for replay to an identical repeat call. Small reads
/// are cheaper to repeat than to argue about; large ones stay behind a notice so
/// a loop cannot re-send a whole file every turn. Sized to hold up to an 800-line
/// view_file window.
pub(crate) const REPLAYABLE_READ_LIMIT: usize = 24_576;

/// How many times the completion gate argues before letting a claim through.
pub(super) const MAX_COMPLETION_BLOCKS: u8 = 2;

/// Whether a `complete_task` claim describes work that never reached disk.
///
/// True when every mutating call in the task failed: the workspace is untouched,
/// yet the model is reporting the job done — usually because it read the file,
/// found the state it wanted already there for some unrelated reason, and took
/// that as proof of its own edit. Capped so the gate cannot argue forever with a
/// model that insists.
pub(crate) fn completion_claims_unapplied_work(
    made_edits: bool,
    failed: usize,
    blocks: u8,
) -> bool {
    !made_edits && failed > 0 && blocks < MAX_COMPLETION_BLOCKS
}

pub(crate) fn record_provider_error(ctx: &mut TurnContext, error: &str) {
    ctx.metrics.provider_errors += 1;
    let is_quota =
        error.contains("429") || error.to_ascii_lowercase().contains("too many requests");
    if is_quota {
        ctx.metrics.provider_429s += 1;
        ctx.lifecycle.stop_reason = Some(lifecycle::StopReason::ProviderError(Some(429)));
    } else if ctx.lifecycle.stop_reason.is_none() {
        ctx.lifecycle.stop_reason = Some(lifecycle::StopReason::ProviderError(None));
    }
}

pub(crate) fn active_todo_checkpoint(todos: &[crate::app::TodoItem]) -> Option<String> {
    todos
        .iter()
        .find(|todo| todo.status == "in_progress")
        .map(|todo| todo.content.clone())
}

/// Pair calls with provider ids. Native calls carry their id directly; the
/// positional fallback covers the older stream bookkeeping path.
pub(crate) fn call_refs_for(
    calls: &[crate::tools::ToolCall],
    ids: &[String],
) -> Vec<crate::app::ToolCallRef> {
    calls
        .iter()
        .enumerate()
        .filter_map(|(position, call)| {
            let id = call
                .call_id
                .clone()
                .or_else(|| ids.get(position).cloned())?;
            Some(crate::app::ToolCallRef {
                id,
                name: call.name.clone(),
                arguments: call.arguments.to_string(),
            })
        })
        .collect()
}

#[cfg(test)]
pub(crate) fn unanswered_call_results(
    calls: &[crate::app::ToolCallRef],
    reason: &str,
) -> Vec<ChatMessage> {
    unanswered_call_results_with_kind(calls, reason, crate::tools::ToolErrorKind::Internal)
}

pub(crate) fn unanswered_call_results_with_kind(
    calls: &[crate::app::ToolCallRef],
    reason: &str,
    error_kind: crate::tools::ToolErrorKind,
) -> Vec<ChatMessage> {
    calls
        .iter()
        .map(|call| {
            ChatMessage::new("tool", format!("{}: error: {reason}", call.name))
                .answering(Some(call.id.clone()))
                .with_tool_result(crate::app::ToolResultRecord {
                    workspace_generation: None,
                    workspace_epoch: None,
                    evidence_hash: None,
                    tool_name: call.name.clone(),
                    success: false,
                    error_kind: Some(format!("{error_kind:?}")),
                    retryable: matches!(
                        error_kind,
                        crate::tools::ToolErrorKind::Cancelled
                            | crate::tools::ToolErrorKind::Internal
                            | crate::tools::ToolErrorKind::OutputLimit
                    ),
                    ..Default::default()
                })
        })
        .collect()
}

/// Replacement transcript text for a response whose tool batch was truncated.
/// Records only which tools survived, never the model's prose: a response that
/// plans a whole session ahead also narrates results for calls that never ran,
/// and replaying that text lets the next turn treat its own fiction as
/// observed fact.
#[cfg(test)]
pub(crate) fn truncated_batch_summary(kept: &[crate::tools::ToolCall], dropped: usize) -> String {
    let names = kept
        .iter()
        .map(|call| call.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "[Oversized response: only the first {} tool calls were kept ({names}); {dropped} more were dropped. Anything the response claimed about their results was imagined — continue from the real results below.]",
        kept.len()
    )
}

/// Replacement transcript text for a response whose batch was selectively
/// truncated. Unlike the legacy count-only form, this preserves the names of
/// the calls that did not run without replaying their arguments or prose.
#[cfg(test)]
pub(crate) fn truncated_batch_summary_with_dropped(
    kept: &[crate::tools::ToolCall],
    dropped: &[crate::tools::ToolCall],
) -> String {
    let names = kept
        .iter()
        .map(|call| call.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    let dropped_names = dropped
        .iter()
        .map(|call| call.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "[Oversized response: {} tool calls were kept ({names}); {} were dropped ({dropped_names}). Anything the response claimed about dropped results was imagined — continue from the real results below.]",
        kept.len(),
        dropped.len(),
    )
}
