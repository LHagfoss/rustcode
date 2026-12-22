use std::sync::Arc;

use tokio::sync::Mutex;

use crate::app::{AppState, AppStatus, ChatMessage, StreamTracker, TokenUsage};

use super::super::compiler::{CompilerCheckOutcome, update_compiler_outcome_streak};
use super::super::events::{self, ToolResult};
use super::super::lifecycle;
use super::super::loop_detect;
use super::super::policy;
use super::super::tool_exec::{get_tool_project_root, tool_result_history_message};
use super::super::verification;
use super::super::{
    FORCE_ANSWER_PROMPT, LoopRecoveryAction, active_todo_checkpoint, cached_compiler_check,
    call_refs_for, compiler_diagnostic_fingerprint, completion_block_message,
    completion_claims_unapplied_work, failure_replan_message, is_mutating_tool,
    log_recovery_decision, loop_recovery_action_for, mutation_made_progress,
    push_or_replace_loop_warning, push_or_replace_recovery_notice,
    unanswered_call_results_with_kind, update_compiler_diagnostic_streak,
};
use super::recovery::{loop_recovery_prompt, record_malformed_call};
use super::{
    GroundedArtifactEvidence, TurnContext, append_cancelled_batch_results,
    hydrate_explicit_verification_from_history,
};
use rustcode_tool_protocol::text::has_intended_tool_call;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ToolHandlingOutcome {
    Continue,
    Stop,
    NotHandled,
}

fn should_apply_loop_recovery(
    completion_requested: bool,
    output_abort: bool,
    round_had_meaningful: bool,
    has_evidence_recovery: bool,
) -> bool {
    !completion_requested && (has_evidence_recovery || (output_abort && !round_had_meaningful))
}

/// The system notice for a round that did not run every call, or `None` when
/// every unexecuted call was rejected by validation: each of those is already
/// answered by its own tool result.
fn unexecuted_calls_notice(
    requested_calls: usize,
    executed_calls: usize,
    queued: &[usize],
    reissue: &[usize],
    closed: &[usize],
    describe: impl Fn(&[usize]) -> String,
) -> Option<String> {
    if queued.is_empty() && reissue.is_empty() && closed.is_empty() {
        return None;
    }
    let mut notice = format!(
        "[The model emitted {requested_calls} tool calls. {executed_calls} were executed this round."
    );
    if !queued.is_empty() {
        notice.push_str(&format!(
            " The scheduler held {} over the per-response workspace-change limit and queued them for automatic execution in a later round ({}); do not reissue them, their real results arrive without another request from you.",
            queued.len(),
            describe(queued),
        ));
    }
    if !reissue.is_empty() {
        notice.push_str(&format!(
            " The harness did not schedule {} call(s) ({}); reissue them only after reviewing the real results.",
            reissue.len(),
            describe(reissue),
        ));
    }
    if !closed.is_empty() {
        notice.push_str(&format!(
            " The remaining {} call(s) ({}) were not executed: review the real results above.",
            closed.len(),
            describe(closed),
        ));
    }
    notice.push(']');
    Some(notice)
}

/// Write targets that do not exist yet, so a successful write can be recorded
/// as a creation rather than a change to an existing file.
fn absent_write_targets(
    calls: &[crate::tools::ToolCall],
    workspace_root: Option<&std::path::Path>,
) -> std::collections::BTreeMap<String, std::path::PathBuf> {
    let Some(root) = workspace_root else {
        return Default::default();
    };
    calls
        .iter()
        .filter(|call| matches!(call.name.as_str(), "write_to_file" | "write_file_chunk"))
        .filter_map(|call| call.arguments.get("path")?.as_str())
        .map(|path| (path.to_owned(), root.join(path)))
        .filter(|(_, resolved)| !resolved.exists())
        .collect()
}

fn tool_changes_workspace(name: &str, arguments: Option<&serde_json::Value>) -> bool {
    if name == "spawn_agent" {
        return arguments
            .is_some_and(crate::app::subagent_context::AgentRole::spawn_requests_write);
    }
    is_mutating_tool(name)
}

fn loop_signal_event(
    output_stagnation: Option<&loop_detect::LoopStatus>,
    round_had_meaningful: Option<bool>,
    evidence_recovery: Option<loop_detect::ProgressReason>,
    recovery_taken: bool,
    recovery_suppressed_reason: Option<&str>,
    cancelled: bool,
) -> serde_json::Value {
    let (status, repeats) = match output_stagnation {
        Some(loop_detect::LoopStatus::Ok) => ("ok", serde_json::json!(0)),
        Some(loop_detect::LoopStatus::Warning(repeats)) => ("warning", serde_json::json!(repeats)),
        Some(loop_detect::LoopStatus::Abort(repeats)) => ("abort", serde_json::json!(repeats)),
        None => ("not_evaluated", serde_json::Value::Null),
    };

    serde_json::json!({
        "output_stagnation": {
            "status": status,
            "repeats": repeats,
        },
        "round_had_meaningful": round_had_meaningful,
        "evidence_recovery": evidence_recovery.map(loop_detect::ProgressReason::label),
        "recovery_taken": recovery_taken,
        "recovery_suppressed_reason": recovery_suppressed_reason,
        "cancelled": cancelled,
    })
}

fn batch_invalidates_read_recovery(
    made_progress: bool,
    recovery: Option<&(loop_detect::ProgressReason, usize, String)>,
) -> bool {
    made_progress
        && recovery
            .is_some_and(|(reason, _, _)| *reason == loop_detect::ProgressReason::NoNewInformation)
}

/// Append a completed tool batch and atomically follow it with any steering
/// text accepted for the same turn session. Callers hold the AppState mutex so
/// the result/steer ordering cannot interleave with queue or session changes.
fn append_finalized_tool_batch(
    state: &mut AppState,
    turn_session_id: &str,
    result_messages: Vec<ChatMessage>,
) {
    state.history.extend(result_messages);
    append_pending_steers(state, turn_session_id);
}

/// Consume only steers that still belong to the captured turn and active
/// session. A session replacement or an Esc promotion wins by making this a
/// no-op, so no accepted text can leak into another session or appear twice.
fn append_pending_steers(state: &mut AppState, turn_session_id: &str) {
    if state.active_session_id != turn_session_id {
        return;
    }
    for text in state.take_steers_for_history(turn_session_id) {
        state.history.push(ChatMessage::new("user", text));
    }
}

/// Fold one model round's stagnation signals into the consecutive counter.
/// A batched round contributes at most one step no matter how many of its
/// calls stagnated, and any meaningful result clears the streak.
fn apply_round_stagnation(
    consecutive_no_progress: usize,
    had_meaningful: bool,
    hits: usize,
) -> usize {
    if had_meaningful {
        0
    } else if hits > 0 {
        consecutive_no_progress.saturating_add(1)
    } else {
        consecutive_no_progress
    }
}

fn mutation_batch_guidance(policy: &crate::config::ToolSchedulingPolicy) -> String {
    if policy.allow_batching {
        format!(
            "This trusted profile permits a bounded batch of up to {} read-only and {} workspace-changing tool calls per response. Control-plane calls run first with read-only calls following in order; keep mutations grounded and sequential, and never assume an unexecuted call ran.",
            policy.max_read_only_calls, policy.max_mutating_calls
        )
    } else {
        format!(
            "Batch independent read-only calls freely in one response and wait for their results before choosing the next action. Up to {} workspace-changing calls per response run in the order given; control-plane calls run first with read-only calls following in order. Read-only inspection never consumes the mutation budget. Never assume an unexecuted call ran.",
            policy.max_mutating_calls
        )
    }
}

async fn populate_shell_assessments(
    state: &Arc<Mutex<AppState>>,
    ctx: &mut TurnContext,
    calls: &[crate::tools::ToolCall],
) {
    let (mode, auto_confirm) = {
        let state = state.lock().await;
        (state.agent_mode, state.auto_confirm)
    };
    for call in calls {
        if call.name != "run_command" {
            continue;
        }
        let key = crate::tools::shell_assessment_cache_key(call);
        if ctx
            .shell_assessments
            .get(&key)
            .is_some_and(|assessment| crate::tools::shell_assessment_matches_call(assessment, call))
        {
            continue;
        }
        if let Some(assessment) = crate::tools::assess_shell_call(call, mode, auto_confirm) {
            ctx.shell_assessments.insert(key, assessment);
        }
    }
}

fn targeted_no_progress_guidance(
    reason: loop_detect::ProgressReason,
    streak: usize,
    action: &str,
) -> String {
    let action = action
        .char_indices()
        .nth(160)
        .map_or(action, |(end, _)| &action[..end]);
    let repeated_verification = action.starts_with("verification:");
    if repeated_verification {
        return format!(
            "The harness observed a repeated successful verification for `{action}`. That check already passed after the latest edit; do not rerun it unless the workspace changes or new evidence invalidates it. Continue from the result already in the transcript, or explain the blocker. This recovery is bounded and preserves completed tool results."
        );
    }
    format!(
        "The harness observed {} for `{action}` {streak} consecutive result(s) without a state change. Do not replay that action. Continue from the result already in the transcript: choose one different, bounded evidence-producing step or explain the blocker. This recovery is bounded; preserve completed tool results and do not claim an action ran unless its result is present.",
        reason.label(),
    )
}

fn shell_call_is_read_only(call: &crate::tools::ToolCall) -> bool {
    crate::tools::is_read_only_call(call)
}

/// Outcome of scheduling one model response: the calls to execute now, the
/// valid calls the harness takes over so they run in a later round, and the
/// ones it refuses to take over.
///
/// Dropping an over-budget call and telling the model to reissue it cost a
/// whole provider round trip for work the harness already held (#1590). Queued
/// calls keep their identity, execute under their own budget, and never ask
/// the model for them again. Invalid and duplicate calls are neither queued nor
/// reissued: they are answered in this round instead.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ScheduledCalls {
    selected: Vec<usize>,
    queued: Vec<usize>,
    reissue: Vec<usize>,
}

impl ScheduledCalls {
    fn selected_only(selected: Vec<usize>) -> Self {
        Self {
            selected,
            queued: Vec::new(),
            reissue: Vec::new(),
        }
    }
}

/// Per-round mutation allowance for one scheduling decision. A drain of the
/// deferred queue uses the same cap so it can never re-enter a round's budget.
fn mutation_cap(policy: crate::config::ToolSchedulingPolicy) -> usize {
    policy.max_mutating_calls.max(1)
}

/// Whether the harness may run this call later instead of asking the model to
/// reissue it (#1590).
///
/// A completion request answers the model rather than the workspace, and it
/// arrives over budget because `complete_task` is deliberately not
/// read-only. Queueing it would park the end of the turn behind a queued edit
/// and — with the "do not reissue" notice — leave the task unable to finish, so
/// it stays with the model.
fn is_queueable(call: &crate::tools::ToolCall) -> bool {
    call.name != "complete_task"
}

/// The calls the harness is holding for this round (#1590), in queue order,
/// together with the length of the queue prefix they cover.
///
/// The prefix is always a strict prefix and the batch is bounded by a fresh
/// mutation allowance, so a non-empty queue always shrinks and the drain can
/// never re-enter the current round's budget or spin. A queued call the model
/// re-issued anyway is covered by that round's execution instead of running
/// twice. Only calls queued by *earlier* rounds are eligible: the point of the
/// mutation limit is that the model reads one mutation's result before the
/// next one runs.
fn take_deferred_batch(
    queued: &[crate::tools::ToolCall],
    policy: crate::config::ToolSchedulingPolicy,
    selected: &[crate::tools::ToolCall],
) -> (Vec<crate::tools::ToolCall>, usize) {
    let cap = mutation_cap(policy);
    let mut seen = selected
        .iter()
        .map(crate::tools::duplicate_tool_call_key)
        .collect::<std::collections::HashSet<_>>();
    let mut mutating = 0;
    let mut batch = Vec::new();
    let mut prefix = 0;
    for call in queued {
        if mutating >= cap && !shell_call_is_read_only(call) {
            break;
        }
        prefix += 1;
        if shell_call_is_read_only(call) {
            if seen.insert(crate::tools::duplicate_tool_call_key(call)) {
                batch.push(call.clone());
            }
            continue;
        }
        mutating += 1;
        if seen.insert(crate::tools::duplicate_tool_call_key(call)) {
            batch.push(call.clone());
        }
    }
    (batch, prefix)
}

/// One executable unit of a round's batch.
///
/// `announced` is the call's index in the model's announcement, which is both
/// its transcript position and the provider call id its result must answer.
/// Harness-queued calls (#1590) have no announcement of their own: their
/// earlier announcement was already closed, so their result is harness-authored
/// and carries no call id.
struct BatchEntry {
    call: crate::tools::ToolCall,
    answered_call: Option<String>,
    announced: usize,
}

impl BatchEntry {
    fn from_announcement(
        call: &crate::tools::ToolCall,
        index: usize,
        call_refs: &[crate::app::ToolCallRef],
    ) -> Self {
        Self {
            call: call.clone(),
            answered_call: call_refs.get(index).map(|call_ref| call_ref.id.clone()),
            announced: index,
        }
    }

    fn from_deferred(call: crate::tools::ToolCall) -> Self {
        Self {
            call,
            answered_call: None,
            announced: usize::MAX,
        }
    }
}

#[cfg(test)]
fn selected_tool_call_indices(
    calls: &[crate::tools::ToolCall],
    validation_errors: &[Option<String>],
    policy: crate::config::ToolSchedulingPolicy,
) -> Vec<usize> {
    scheduled_tool_calls(calls, validation_errors, policy).selected
}

fn scheduled_tool_calls(
    calls: &[crate::tools::ToolCall],
    validation_errors: &[Option<String>],
    policy: crate::config::ToolSchedulingPolicy,
) -> ScheduledCalls {
    let first_control = calls.iter().enumerate().find(|(index, call)| {
        validation_errors[*index].is_none()
            && matches!(
                crate::tools::tool_safety(&call.name),
                crate::tools::ToolSafety::ControlPlane
            )
    });
    if let Some((index, control)) = first_control {
        let mut selected = vec![index];
        let mut queued = Vec::new();
        let mut reissue = Vec::new();
        let mut seen = std::collections::HashSet::new();
        seen.insert(crate::tools::duplicate_tool_call_key(control));
        for (other, call) in calls.iter().enumerate() {
            if other == index || validation_errors[other].is_some() {
                continue;
            }
            if matches!(
                crate::tools::tool_safety(&call.name),
                crate::tools::ToolSafety::ControlPlane
            ) {
                reissue.push(other);
                continue;
            }
            if !seen.insert(crate::tools::duplicate_tool_call_key(call)) {
                continue;
            }
            if shell_call_is_read_only(call) {
                selected.push(other);
            } else if is_queueable(call) {
                queued.push(other);
            } else {
                reissue.push(other);
            }
        }
        return ScheduledCalls {
            selected,
            queued,
            reissue,
        };
    }

    let first_valid = calls
        .iter()
        .enumerate()
        .find(|(index, _)| validation_errors[*index].is_none())
        .map(|(index, _)| index);
    let Some(first_valid) = first_valid else {
        return ScheduledCalls::selected_only(if calls.is_empty() {
            Vec::new()
        } else {
            vec![0]
        });
    };
    let mut selected = Vec::new();
    let mut queued = Vec::new();
    let mut reissue = Vec::new();
    let mut mutating = 0;
    let mut seen = std::collections::HashSet::new();
    let cap = mutation_cap(policy);
    for (index, call) in calls.iter().enumerate() {
        if validation_errors[index].is_some()
            || matches!(
                crate::tools::tool_safety(&call.name),
                crate::tools::ToolSafety::ControlPlane
            )
        {
            continue;
        }
        if !seen.insert(crate::tools::duplicate_tool_call_key(call)) {
            continue;
        }
        if !shell_call_is_read_only(call) {
            if mutating >= cap {
                if is_queueable(call) {
                    queued.push(index);
                } else {
                    reissue.push(index);
                }
                continue;
            }
            mutating += 1;
        }
        selected.push(index);
    }
    if selected.is_empty() {
        return ScheduledCalls::selected_only(vec![first_valid]);
    }

    ScheduledCalls {
        selected,
        queued,
        reissue,
    }
}

const MAX_MALFORMED_TOOL_HISTORY_BYTES: usize = 4096;

/// Keep malformed provider output useful for diagnostics without replaying a
/// potentially megabyte-sized partial tool argument into every retry.
fn bounded_malformed_tool_history(content: &str) -> String {
    if content.len() <= MAX_MALFORMED_TOOL_HISTORY_BYTES {
        return content.to_owned();
    }

    let preview_limit = MAX_MALFORMED_TOOL_HISTORY_BYTES.saturating_sub(128);
    let mut preview_end = preview_limit.min(content.len());
    while preview_end > 0 && !content.is_char_boundary(preview_end) {
        preview_end -= 1;
    }
    let marker = format!(
        "\n[malformed tool response truncated by harness; {} bytes omitted]",
        content.len().saturating_sub(preview_end)
    );
    format!("{}{}", &content[..preview_end], marker)
}

fn incomplete_tool_result(metadata: &crate::network::events::ToolResultMetadata) -> bool {
    metadata.truncated
        || matches!(
            metadata.completeness,
            rustcode_core::ToolResultCompleteness::LineTruncated
                | rustcode_core::ToolResultCompleteness::ByteTruncated
        )
}

fn benign_shell_wrapper_failure(
    call: Option<&crate::tools::ToolCall>,
    metadata: &crate::network::events::ToolResultMetadata,
    _content: &str,
) -> bool {
    let Some(call) = call else {
        return false;
    };
    if call.name != "run_command" || metadata.success {
        return false;
    }
    let Some(command) = call
        .arguments
        .get("command")
        .and_then(|value| value.as_str())
    else {
        return false;
    };
    let command = command.trim();
    let stages = command.split('|').map(str::trim).collect::<Vec<_>>();
    let has_search_stage = stages.iter().any(|stage| {
        let executable = stage.split_whitespace().next().unwrap_or_default();
        matches!(executable, "grep" | "rg")
            || (executable == "git" && stage.split_whitespace().nth(1) == Some("grep"))
    });
    match metadata.exit_code {
        Some(1) => has_search_stage && !command.contains("&&") && !command.contains(';'),
        Some(141) => {
            stages.len() > 1
                && stages.iter().any(|stage| {
                    let executable = stage.split_whitespace().next().unwrap_or_default();
                    executable == "head"
                })
        }
        _ => false,
    }
}

fn content_bearing_inspection_status(
    call: Option<&crate::tools::ToolCall>,
    metadata: &crate::network::events::ToolResultMetadata,
    content: &str,
) -> Option<bool> {
    let call = call?;
    if !metadata.success || metadata.pending || content.trim().is_empty() {
        return None;
    }
    if call.name == "zoom_context" {
        return call
            .arguments
            .get("message")
            .and_then(serde_json::Value::as_u64)
            .map(|_| !incomplete_tool_result(metadata) && !metadata.payload_truncated);
    }
    let mail_read = matches!(
        call.name.rsplit("__").next().unwrap_or(&call.name),
        "list_emails" | "search_emails" | "read_email" | "list_attachments"
    );
    if metadata.inspection.is_none()
        && matches!(
            crate::tools::tool_safety(&call.name),
            crate::tools::ToolSafety::Unknown
        )
        && (mail_read || crate::tools::is_read_only_call(call))
    {
        return Some(!incomplete_tool_result(metadata) && !metadata.payload_truncated);
    }
    let inspection = metadata.inspection.as_ref()?;
    if !loop_detect::read_returns_content(&call.name, &call.arguments)
        || inspection.fingerprint.trim().is_empty()
        || inspection.requested_path.is_none()
        || inspection.returned_path.is_none()
    {
        return None;
    }
    Some(inspection.complete && !incomplete_tool_result(metadata))
}

fn bounded_repair_failure(content: &str) -> String {
    const MAX_FAILURE_CHARS: usize = 512;
    let first_line = content.lines().next().unwrap_or(content).trim();
    if first_line.len() <= MAX_FAILURE_CHARS {
        return first_line.to_string();
    }
    let mut end = MAX_FAILURE_CHARS;
    while end > 0 && !first_line.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &first_line[..end])
}

fn grounded_artifact_recovery_message(
    evidence: &GroundedArtifactEvidence,
    failure: &str,
    exhausted: bool,
) -> String {
    let failure = bounded_repair_failure(failure);
    let write_evidence = match (evidence.write_lines, evidence.write_bytes) {
        (Some(lines), Some(bytes)) => format!("{lines} lines / {bytes} bytes"),
        (Some(lines), None) => format!("{lines} lines"),
        (None, Some(bytes)) => format!("{bytes} bytes"),
        (None, None) => "known successful mutation".to_string(),
    };
    let read_evidence = evidence
        .read_range
        .map(|(start, end)| format!("complete read of lines {start}-{end}"))
        .unwrap_or_else(|| "complete read evidence".to_string());
    if exhausted {
        format!(
            "[Grounded artifact recovery exhausted: '{}' was successfully written ({write_evidence}); {read_evidence} confirmed the artifact needs repair; the last repair attempt made no change ({failure}). No safe targeted repair has succeeded. Do not reread the whole file or replay the successful write. Stop with an actionable incomplete/recoverable response.]",
            evidence.path
        )
    } else {
        format!(
            "[Grounded artifact recovery: '{}' was successfully written ({write_evidence}); {read_evidence} was returned and the artifact was reported malformed; the last repair attempt made no change ({failure}). Use that existing evidence to issue exactly one narrow replace_file_content for the malformed suffix. Do not reread the whole file or replay the successful write; if the exact replacement is not provable, report the blocker instead of guessing.]",
            evidence.path
        )
    }
}

fn same_recovery_path(left: &str, right: &str) -> bool {
    left == right || crate::tools::resolve_tool_path(left) == crate::tools::resolve_tool_path(right)
}

#[path = "tools_dispatch.rs"]
mod dispatch;
pub(crate) use dispatch::*;
#[cfg(test)]
#[path = "tools_tests.rs"]
mod tests;
