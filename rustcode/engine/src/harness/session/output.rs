//! Background output pump, transcript persistence, and harness compaction capture.

use super::checkpoint;
use super::helpers::{compaction_error_kind, guard_refusal, without_harness_title};
use super::reaper::IdleState;
use super::{ClientSink, ExternalSession, Output, PermissionFuture};
use crate::harness::store::{self, HarnessRecord};
use crate::harness::transcript::Transcript;
use crate::harness::watchdog;
use agent_client_protocol::schema::v1::{SessionUpdate, ToolCallStatus};
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::mpsc;

/// Persist the recorded transcript and latest usage to disk and update the
/// harness record when `persist` is enabled. Shared by prompt turns and
/// autonomous woken turns.
pub(super) fn persist_transcript(
    id: &str,
    persist: bool,
    record_lock: &StdMutex<HarnessRecord>,
    transcript_lock: &StdMutex<Transcript>,
) {
    let (history, usage) = {
        let transcript = transcript_lock
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        (transcript.history.clone(), transcript.usage.clone())
    };
    let usage_changed = usage.is_some()
        && usage
            != record_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .usage;
    if usage_changed {
        let saved = {
            let mut record = record_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            record.usage = usage;
            record.updated_at = chrono::Utc::now().to_rfc3339();
            record.clone()
        };
        if persist {
            store::save(id, &saved);
        }
    }
    if !persist || history.is_empty() {
        return;
    }
    crate::sessions::save_session_history(id, &history);
    // Written now rather than queued, so `session/list` right after the
    // turn already shows it.
    crate::sessions::flush_history();
    crate::sessions::save_session_title_if_absent(id, &history);
    if let Some(title) = crate::sessions::load_session_title(id) {
        let saved = {
            let mut record = record_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            record.title = Some(title);
            record.updated_at = chrono::Utc::now().to_rfc3339();
            record.clone()
        };
        store::save(id, &saved);
    }
}

/// Count one output of the harness toward the turn's silence deadline
/// (`watchdog`): its updates, including a thought or a usage report, are
/// output.
fn note_output(progress: &watchdog::Progress, output: &Output) {
    match output {
        Output::Update(update) | Output::Marker(update) => progress.observe(update),
        Output::Activity(activity) => progress.activity(activity),
        Output::Heartbeat => progress.touch(),
        // The guard a permission request takes counts it; a flush and a
        // turn's bounds are the engine's own, not the harness speaking.
        Output::Permission { .. }
        | Output::ChildActivity(_)
        | Output::Flush(_)
        | Output::TurnStarted(_)
        | Output::TurnEnded => {}
    }
}

async fn forward_permission(
    mut reply: tokio::sync::oneshot::Sender<
        agent_client_protocol::schema::v1::RequestPermissionResponse,
    >,
    asked: PermissionFuture,
    cancel: Option<tokio_util::sync::CancellationToken>,
) {
    let cancelled = async move {
        match cancel {
            Some(cancel) => cancel.cancelled().await,
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        biased;
        answer = asked => { let _ = reply.send(answer); }
        () = cancelled => {},
        () = reply.closed() => {},
    }
}

#[cfg(test)]
mod permission_tests {
    use super::*;
    use agent_client_protocol::schema::v1::{
        RequestPermissionOutcome, RequestPermissionResponse, SelectedPermissionOutcome,
    };

    #[tokio::test]
    async fn a_ready_answer_wins_over_permission_cancellation() {
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let (reply, answer) = tokio::sync::oneshot::channel();
        let asked: PermissionFuture = Box::pin(async {
            RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
                SelectedPermissionOutcome::new("accepted"),
            ))
        });
        forward_permission(reply, asked, Some(cancel)).await;
        assert!(matches!(answer.await.unwrap().outcome,
            RequestPermissionOutcome::Selected(selected) if selected.option_id.0.as_ref() == "accepted"));
    }

    #[tokio::test]
    async fn cancellation_releases_a_permission_without_an_answer() {
        let cancel = tokio_util::sync::CancellationToken::new();
        cancel.cancel();
        let (reply, answer) = tokio::sync::oneshot::channel();
        let asked: PermissionFuture = Box::pin(std::future::pending());
        forward_permission(reply, asked, Some(cancel)).await;
        assert!(answer.await.is_err());
    }
}

pub(super) struct OutputPump {
    pub(super) session: std::sync::Weak<ExternalSession>,
    pub(super) thread_id: String,
    pub(super) harness_id: String,
    pub(super) guard_cwd: PathBuf,
    pub(super) persist: bool,
    pub(super) sink: Arc<dyn ClientSink>,
    pub(super) transcript: Arc<StdMutex<Transcript>>,
    pub(super) record_shared: Arc<StdMutex<HarnessRecord>>,
    pub(super) progress: Arc<watchdog::Progress>,
    pub(super) idle: Arc<IdleState>,
    pub(super) outputs: mpsc::UnboundedReceiver<Output>,
}

pub(super) fn spawn_output_pump(pump: OutputPump) {
    let OutputPump {
        session,
        thread_id,
        harness_id,
        guard_cwd,
        persist,
        sink,
        transcript,
        record_shared,
        progress,
        idle,
        mut outputs,
    } = pump;
    tokio::spawn(async move {
        let mut notice = super::model_notice::Detector::default();
        let mut in_prompt_turn = false;
        let mut last_activity_running = false;
        let mut woken_turn: Option<(
            crate::threads::status::TurnGuard,
            chrono::DateTime<chrono::Utc>,
            std::time::Instant,
        )> = None;
        let mut checkpoints = checkpoint::Checkpoints::default();
        let mut compactions = crate::harness::compaction::ToolNotices::default();
        while let Some(output) = outputs.recv().await {
            // Anything the thread does renews the idle timer: an update,
            // a question, a heartbeat (`reap_once`).
            idle.touch();
            note_output(&progress, &output);
            match output {
                Output::Update(update) => {
                    if harness_id == "claude-code"
                        && let Some(message) = notice.observe(&update)
                        && let Some(session) = session.upgrade()
                    {
                        session.block_model(message);
                        session.cancel();
                    }
                    // A refusal by the harness's own permission layer
                    // is marked on its row instead of passing as a
                    // plain failure (`harness::denial`).
                    let mut update = crate::harness::denial::mark(update, &thread_id, &harness_id);
                    let (row, forward) = {
                        let mut transcript =
                            transcript.lock().unwrap_or_else(|error| error.into_inner());
                        let row = ExternalSession::harness_compaction(
                            &update,
                            &thread_id,
                            &harness_id,
                            transcript.turn_is_compact_command(),
                        )
                        .or_else(|| {
                            let used = transcript
                                .usage
                                .as_ref()
                                .and_then(|usage| usage.get("used")?.as_i64());
                            (harness_id == "antigravity").then_some(())?;
                            crate::harness::compaction::card_row(
                                &update,
                                &thread_id,
                                &harness_id,
                                used,
                            )
                        });
                        let forward =
                            harness_id != "claude-code" || compactions.normalize(&mut update);
                        if forward {
                            transcript.observe(&update);
                            if persist
                                && (transcript.is_live() || woken_turn.is_some())
                                && checkpoints.due(&update, std::time::Instant::now())
                            {
                                checkpoint::save(&thread_id, &transcript);
                            }
                        }
                        (row, forward)
                    };
                    if let Some(row) = row {
                        crate::data_store::record_compaction(&row);
                    }
                    if !forward {
                        continue;
                    }
                    if persist && let SessionUpdate::Plan(plan) = &mut update {
                        match crate::orchestration::thread_todos::record_external_plan(
                            &thread_id, plan,
                        ) {
                            Ok(shown) => *plan = shown,
                            Err(error) => {
                                crate::dbg_log!(
                                    "could not save harness plan for {thread_id}: {error}"
                                );
                            }
                        }
                    }
                    if let Some(update) = without_harness_title(update) {
                        sink.update(update);
                    }
                }
                Output::Marker(update) => sink.update(update),
                Output::Permission {
                    request,
                    reply,
                    cancellation,
                } => {
                    let cancel = if let Some(cancellation) = cancellation {
                        if cancellation.registered.send(()).is_err() {
                            continue;
                        }
                        Some(cancellation.cancel)
                    } else {
                        None
                    };
                    // A command the project's policy refuses is
                    // answered here, without asking the user.
                    if let Some(refused) =
                        guard_refusal(&request, &guard_cwd, &thread_id, &harness_id)
                    {
                        let _ = reply.send(refused);
                        continue;
                    }
                    let waiting = progress.waiting();
                    let asked = sink.request_permission(request);
                    let answered = Arc::clone(&idle);
                    tokio::spawn(async move {
                        forward_permission(reply, asked, cancel).await;
                        // The user answered: the thread is in use again.
                        answered.touch();
                        drop(waiting);
                    });
                }
                Output::Flush(reply) => {
                    let _ = reply.send(());
                }
                Output::Activity(activity) => {
                    let running = activity.state == "running";
                    let waiting = activity.state == "waiting";
                    last_activity_running = running;
                    if running {
                        if !in_prompt_turn && woken_turn.is_none() {
                            woken_turn = Some((
                                crate::threads::status::turn(&thread_id),
                                chrono::Utc::now(),
                                std::time::Instant::now(),
                            ));
                            let history = transcript
                                .lock()
                                .unwrap_or_else(|error| error.into_inner())
                                .history
                                .len();
                            sink.turn_started(history, String::new());
                        }
                        sink.activity(activity);
                    } else {
                        if let Some((guard, woken_started_at, woken_started)) = woken_turn.take() {
                            {
                                let mut transcript =
                                    transcript.lock().unwrap_or_else(|error| error.into_inner());
                                if waiting {
                                    transcript.end_reply_keeping_pending();
                                } else {
                                    let timing = rustcode_core::TurnTiming {
                                        turn_id: crate::controller::next_turn_id(),
                                        started_at: Some(woken_started_at.to_rfc3339()),
                                        ended_at: Some(chrono::Utc::now().to_rfc3339()),
                                        elapsed_work_ms: Some(
                                            woken_started
                                                .elapsed()
                                                .as_millis()
                                                .min(u64::MAX as u128)
                                                as u64,
                                        ),
                                        outcome: Some(rustcode_core::TurnOutcome::Completed),
                                    };
                                    transcript.end_reply_with_timing(0, timing);
                                }
                            }
                            persist_transcript(&thread_id, persist, &record_shared, &transcript);
                            sink.turn_ended();
                            drop(guard);
                        }
                        sink.activity(activity);
                    }
                }
                Output::ChildActivity(activity) => sink.child_activity(activity),
                Output::Heartbeat => {}
                Output::TurnStarted(prompt) => {
                    if let Some((guard, _, _)) = woken_turn.take() {
                        transcript
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .end_reply_keeping_pending();
                        persist_transcript(&thread_id, persist, &record_shared, &transcript);
                        sink.turn_ended();
                        drop(guard);
                    }
                    notice = Default::default();
                    in_prompt_turn = true;
                    // Counted here, after every update before it.
                    let history = transcript
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .history
                        .len();
                    sink.turn_started(history, prompt);
                }
                Output::TurnEnded => {
                    in_prompt_turn = false;
                    checkpoints.reset();
                    sink.turn_ended();
                    if last_activity_running && woken_turn.is_none() {
                        woken_turn = Some((
                            crate::threads::status::turn(&thread_id),
                            chrono::Utc::now(),
                            std::time::Instant::now(),
                        ));
                        let history = transcript
                            .lock()
                            .unwrap_or_else(|error| error.into_inner())
                            .history
                            .len();
                        sink.turn_started(history, String::new());
                    }
                }
            }
        }
        if let Some((guard, _, _)) = woken_turn.take() {
            sink.turn_ended();
            drop(guard);
        }
    });
}

impl ExternalSession {
    /// A compaction an ACP harness reported. Claude Code's adapter presents one as
    /// the synthetic tool call `Compact conversation` (`_meta.claudeCode.toolName
    /// = "compact"`), with the trigger, tokens and duration in `rawOutput` on its
    /// terminal update. RustCode does not advertise the newer `compaction_update`
    /// capability, so this is the shape a Claude Code thread sends. `None` for any
    /// other update, and for a compaction still running: only the terminal state
    /// is a row.
    ///
    /// `compact_command` is whether the turn is the user's `/compact`: a report
    /// that carries no trigger (a failed one never does) is then `manual`
    /// rather than Claude's automatic pass.
    pub(super) fn harness_compaction(
        update: &SessionUpdate,
        thread_id: &str,
        harness: &str,
        compact_command: bool,
    ) -> Option<crate::data_store::CompactionRow> {
        let (id, status, facts, meta, title, content) = match update {
            SessionUpdate::ToolCall(call) => (
                call.tool_call_id.0.as_ref(),
                Some(call.status),
                call.raw_output.as_ref(),
                call.meta.as_ref(),
                Some(call.title.as_str()),
                Some(call.content.as_slice()),
            ),
            SessionUpdate::ToolCallUpdate(update) => (
                update.tool_call_id.0.as_ref(),
                update.fields.status,
                update.fields.raw_output.as_ref(),
                update.meta.as_ref(),
                update.fields.title.as_deref(),
                update.fields.content.as_deref(),
            ),
            _ => return None,
        };
        // The newer adapter marks the call with
        // `_meta.jetbrains.air.contextCompaction` and sends its facts (trigger,
        // tokens, duration) there, in an update of their own after the
        // `completed` status, with no status or title.
        let air = crate::harness::compaction::air_metadata(meta);
        let air_facts =
            air.filter(|facts| facts.get("trigger").is_some() || facts.get("preTokens").is_some());
        let completed = matches!(
            status,
            Some(ToolCallStatus::Completed | ToolCallStatus::Failed)
        );
        if (!completed && air_facts.is_none())
            || !crate::harness::compaction::is_compaction_tool(meta, title)
        {
            return None;
        }
        let facts = air_facts.or(facts);
        let number = |name: &str| {
            facts
                .and_then(|facts| facts.get(name))
                .and_then(serde_json::Value::as_i64)
        };
        let trigger = match facts
            .and_then(|facts| facts.get("trigger"))
            .and_then(serde_json::Value::as_str)
        {
            Some("manual") => "manual",
            Some("idle") => "cache_expiry",
            None if compact_command => "manual",
            // Claude Code's own automatic compaction.
            _ => "harness_auto",
        };
        let failed = status == Some(ToolCallStatus::Failed);
        // The adapter puts the error in the facts and, once, in the content
        // as `Compaction failed: <error>`.
        let error = failed
            .then(|| compaction_error_kind(crate::harness::compaction::tool_error(facts, content)));
        Some(crate::data_store::CompactionRow {
            thread_id: thread_id.to_owned(),
            turn_id: None,
            harness: Some(harness.to_owned()),
            model: None,
            at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            duration_ms: number("durationMs"),
            trigger: trigger.to_owned(),
            mode: Some("harness_summary".to_owned()),
            tokens_before: number("preTokens"),
            tokens_after: number("postTokens"),
            messages_before: None,
            messages_after: None,
            idle_secs_before: None,
            count: None,
            success: !failed,
            error_kind: error,
            external_id: Some(id.to_owned()),
            source: Some(harness.to_owned()),
        })
    }
}
