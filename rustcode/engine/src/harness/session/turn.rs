//! Turn execution, cancellation, and silence-timeout handling.

use super::helpers::{prepend_text, recorded_prompt_text, waited};
use super::{CANCEL_GRACE, ExternalSession, Output, OutputSender};
use crate::harness::{auto_compact, compact_noop, watchdog};
use agent_client_protocol::schema::v1::{ContentBlock, StopReason};
use std::sync::Arc;
use tokio::sync::Notify;

impl ExternalSession {
    /// Run one turn.
    ///
    /// Taken on the `Arc` so the turn can follow itself in the client's
    /// context gauge for as long as it runs (`follow_live_usage`).
    pub(crate) async fn prompt(
        self: &Arc<Self>,
        prompt: Vec<ContentBlock>,
    ) -> Result<StopReason, String> {
        self.prompt_with_question_policy(prompt, true).await
    }

    pub(crate) async fn prompt_follow_up(
        self: &Arc<Self>,
        prompt: Vec<ContentBlock>,
    ) -> Result<StopReason, String> {
        self.prompt_with_question_policy(prompt, false).await
    }

    async fn prompt_with_question_policy(
        self: &Arc<Self>,
        prompt: Vec<ContentBlock>,
        dismiss_questions: bool,
    ) -> Result<StopReason, String> {
        let held = Arc::clone(&self.turn).lock_owned().await;
        let compacting = compact_noop::is_compact_command(&prompt);
        if self.persist
            && !compacting
            && dismiss_questions
            && let Ok(store) = crate::harness::follow_up::Store::for_session(&self.id)
            && let Ok(records) = store.recovered()
        {
            for record in records {
                if let Ok(Some(record)) = store.dismiss_unanswered(&record.delivery_id)
                    && let Some(update) = record.update()
                {
                    let _ = self.out.send(Output::Update(update));
                }
            }
        }
        let result = self.prompt_holding_turn(prompt).await;
        if !compacting && matches!(result, Ok(StopReason::EndTurn)) && self.compacts_itself() {
            let session = Arc::clone(self);
            tokio::spawn(async move {
                let _held = held;
                if let Err(error) = session.prompt_holding_turn(auto_compact::prompt()).await {
                    crate::dbg_log!("auto-compaction of {} failed: {error}", session.id);
                }
            });
        }
        result
    }

    /// Whether the engine compacts the thread now that its turn ended, because
    /// no app is attached to do it.
    fn compacts_itself(&self) -> bool {
        if !self.persist {
            return false;
        }
        if crate::harness::follow_up::Store::for_session(&self.id)
            .ok()
            .and_then(|store| store.recovered().ok())
            .is_some_and(|records| {
                records.iter().any(|record| {
                    matches!(
                        record.phase,
                        crate::harness::follow_up::Phase::FollowUp
                            | crate::harness::follow_up::Phase::Unconfirmed
                    )
                })
            })
        {
            return false;
        }
        let Some(threshold) = auto_compact::threshold(&self.id) else {
            return false;
        };
        let used = self
            .transcript
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .usage
            .as_ref()
            .and_then(|usage| usage.get("used"))
            .and_then(serde_json::Value::as_u64)
            .unwrap_or(0);
        if used < threshold {
            return false;
        }
        let decision = auto_compact::decide(auto_compact::Facts {
            harness: &self.harness.id,
            used,
            threshold,
            app_attached: crate::acp::clients::app_hosts_orchestration(),
            switched_off: self.record().auto_compact_off,
            settled: crate::threads::status::lifecycle(&self.id)
                == crate::threads::inventory::Lifecycle::Settled,
            delegate: crate::orchestration::local_threads::is_delegate(&self.id),
            requested: crate::orchestration::local_compact::is_requested(&self.id),
        });
        auto_compact::log(
            &self.id,
            "engine",
            used,
            decision.err().unwrap_or("compacting"),
        );
        decision.is_ok()
    }

    /// One turn, with the turn lock held by the caller.
    async fn prompt_holding_turn(
        self: &Arc<Self>,
        prompt: Vec<ContentBlock>,
    ) -> Result<StopReason, String> {
        // Seen by the idle reaper: no process goes while a turn runs.
        let _mark = self.idle.begin_turn();
        // Bounds the turn for a client that opens the thread mid-turn,
        // however this function returns.
        let _lease = crate::worktrees::lease::editing(&self.cwd)?;
        let recorded = recorded_prompt_text(&prompt);
        let _ = self.out.send(Output::TurnStarted(recorded.clone()));
        struct TurnBound(OutputSender);
        impl Drop for TurnBound {
            fn drop(&mut self) {
                let _ = self.0.send(Output::TurnEnded);
            }
        }
        let _bound = TurnBound(self.out.clone());
        let _status = crate::threads::status::turn(&self.id);
        if self.persist {
            crate::checkpoints::before_turn(&self.id, &self.cwd, &recorded, None).await;
        }
        let cancel = Arc::new(Notify::new());
        *self
            .cancel
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(Arc::clone(&cancel));
        if self.model_blocked() && !self.confirm_model(&cancel).await {
            *self.cancel.lock().unwrap_or_else(|e| e.into_inner()) = None;
            return Ok(StopReason::Cancelled);
        }
        let started_at = chrono::Utc::now();
        let started_instant = std::time::Instant::now();
        let (history_from, usage_revision) = {
            let transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            (transcript.history.len(), transcript.usage_revision)
        };
        // A harness that keeps its token counts in its own log says nothing
        // about them until the turn ends, so the gauge is fed from the log.
        // Dropped when this function returns, whichever way the turn leaves.
        let _poll = self.spawn_live_usage();
        let mut requested_service_tier = None;
        let mut result = self
            .run_turn(prompt, &recorded, &cancel, &mut requested_service_tier)
            .await;
        self.flush().await;
        if self.harness.id == "claude-code"
            && matches!(result, Ok(StopReason::Refusal))
            && !self.model_blocked()
        {
            let usage = self
                .transcript
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .usage_since(usage_revision);
            let model = usage
                .as_ref()
                .and_then(|usage| usage.get("_meta")?.get("_claude/model")?.as_str())
                .map(str::to_owned)
                .or_else(|| self.record().model)
                .unwrap_or_else(|| "Claude Code".into());
            self.block_model(format!("{model} declined this request."));
        }
        if self.model_blocked() {
            result = Ok(StopReason::Refusal);
        }
        let approval_cancel = self.model_blocked().then(|| Arc::new(Notify::new()));
        *self.cancel.lock().unwrap_or_else(|e| e.into_inner()) = approval_cancel.clone();
        let waiting_background =
            matches!(result, Ok(StopReason::EndTurn)) && self.progress.background_running();
        {
            let mut transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if self.harness.id == "antigravity" && !waiting_background {
                for update in transcript.interrupted_tool_updates() {
                    let _ = self.out.send(Output::Marker(update));
                }
            }
            if waiting_background {
                transcript.end_reply_keeping_pending();
            } else {
                let outcome = match &result {
                    Ok(StopReason::Cancelled) => rustcode_core::TurnOutcome::Cancelled,
                    Err(_) => rustcode_core::TurnOutcome::Failed,
                    Ok(_) => rustcode_core::TurnOutcome::Completed,
                };
                let timing = rustcode_core::TurnTiming {
                    turn_id: crate::controller::next_turn_id(),
                    started_at: Some(started_at.to_rfc3339()),
                    ended_at: Some(chrono::Utc::now().to_rfc3339()),
                    elapsed_work_ms: Some(
                        started_instant.elapsed().as_millis().min(u64::MAX as u128) as u64,
                    ),
                    outcome: Some(outcome),
                };
                transcript.end_reply_with_timing(history_from, timing);
            }
        }
        if self.harness.id == "antigravity" && !waiting_background {
            self.flush().await;
        }
        self.save_history();
        self.record_turn_in_data_store(
            started_at,
            history_from,
            usage_revision,
            requested_service_tier,
            &result,
        )
        .await;
        if let Some(approval_cancel) = approval_cancel {
            self.confirm_model(&approval_cancel).await;
            *self.cancel.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
        result
    }

    async fn run_turn(
        &self,
        prompt: Vec<ContentBlock>,
        recorded: &str,
        cancel: &Notify,
        requested_service_tier: &mut Option<String>,
    ) -> Result<StopReason, String> {
        let adapter = self.ensure_started_for_turn().await?;
        // The first prompt after a switch carries the conversation so far.
        let handoff = self.record().handoff_from.and_then(|from| {
            let transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            crate::harness::handoff::context_for(
                &transcript.history,
                &from,
                &self.harness.id,
                Some(&self.id),
            )
        });
        self.transcript
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push_user(recorded);
        self.save_history();
        let mut prompt = prompt;
        if !compact_noop::is_compact_command(&prompt)
            && let Some(context) = crate::worktrees::context(&self.id, &self.cwd).await
        {
            prepend_text(&mut prompt, context);
        }
        let handed = handoff.is_some();
        if let Some(context) = handoff {
            prepend_text(&mut prompt, context);
        }
        // Nothing a finished turn left running still counts against this one.
        self.progress.begin_turn();
        // A turn parked in a long build says nothing; its children's CPU does.
        let _children = adapter
            .pid()
            .map(|pid| crate::harness::child_activity::watch(pid, self.out.clone()));
        let silence = self.silence_timeout();
        adapter.apply_access(
            *self
                .full_access
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        );
        let turn = adapter.prompt(prompt, requested_service_tier);
        tokio::pin!(turn);
        let silent = async {
            match silence {
                Some(timeout) => self.progress.silence(timeout).await,
                None => std::future::pending().await,
            }
        };
        tokio::pin!(silent);
        // The turn is polled first, so its request is on the wire before a
        // cancel that is already waiting goes out.
        tokio::select! {
            biased;
            result = &mut turn => {
                if !adapter.is_alive() {
                    self.forget_adapter(&adapter).await;
                }
                if handed && result.is_ok() {
                    self.save_record(|record| record.handoff_from = None);
                }
                result
            }
            () = cancel.notified() => {
                let attempt = self
                    .stop_attempt
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .take();
                let asked = std::time::Instant::now();
                adapter.cancel();
                self.stop_event("stop.harness_cancel", attempt.as_deref(), None, None);
                let (result, outcome) = match tokio::time::timeout(CANCEL_GRACE, &mut turn).await {
                    // A harness that answers a cancel with an error has still
                    // stopped.
                    Ok(Ok(stop)) => (Ok(stop), "obeyed"),
                    Ok(Err(_)) => (Ok(StopReason::Cancelled), "errored"),
                    Err(_) => {
                        crate::dbg_log!(
                            "harness {} ignored cancel for {} s; killing it",
                            self.harness.id,
                            CANCEL_GRACE.as_secs()
                        );
                        adapter.kill();
                        self.forget_adapter(&adapter).await;
                        (Ok(StopReason::Cancelled), "killed")
                    }
                };
                if self.harness.id == "claude-code" {
                    if outcome != "killed" {
                        adapter.kill();
                        self.forget_adapter(&adapter).await;
                    }
                    self.finish_claude_activity();
                }
                self.stop_event(
                    "stop.harness_stopped",
                    attempt.as_deref(),
                    Some(outcome),
                    Some(asked.elapsed().as_millis() as u64),
                );
                result
            }
            () = &mut silent => {
                // Unreachable when the deadline is off: that future never resolves.
                let timeout = silence.unwrap_or(watchdog::DEFAULT_TIMEOUT);
                crate::logger::operational_event(
                    "harness.turn_silent",
                    serde_json::json!({
                        "session_id": self.id,
                        "harness": self.harness.id,
                        "native_session_id": self.record().native_session_id,
                        "timeout_ms": timeout.as_millis() as u64,
                    }),
                );
                crate::dbg_log!(
                    "harness {} sent nothing for {}; killing it",
                    self.harness.id,
                    waited(timeout)
                );
                // The same teardown a harness that ignores a cancel gets: the
                // process goes, and the next message starts a new one from the
                // recorded native session.
                adapter.kill();
                self.forget_adapter(&adapter).await;
                Err(format!(
                    "No output from {} for {}. Send a message to try again.",
                    self.harness.name,
                    waited(timeout)
                ))
            }
        }
    }
}
