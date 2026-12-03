//! Orchestrator lease, turn timing, stall watchdog, question chains, steering, and wakeups.

use super::{
    AppState, AppStatus, DraftSubmitMode, OrchestratorLease, PendingQuestion, PendingSteer,
    STALL_WATCHDOG_TIMEOUT_SECS, StallRecovery, TurnOutcome, TurnTiming,
};

impl AppState {
    /// Claim the queue orchestrator for the current session.  The returned
    /// lease must be supplied when the task finishes; this makes release
    /// conditional on the task that originally claimed the slot.
    pub fn claim_orchestrator(&mut self) -> Option<OrchestratorLease> {
        if self.orchestrator_running {
            return None;
        }
        self.orchestrator_generation = self.orchestrator_generation.wrapping_add(1);
        let lease = OrchestratorLease {
            session_id: self.active_session_id.clone(),
            generation: self.orchestrator_generation,
        };
        self.orchestrator_owner = Some(lease.clone());
        self.orchestrator_running = true;
        Some(lease)
    }

    /// Release only the exact ownership claim that was acquired by a task.
    /// Returns false when a newer session or generation owns the slot.
    pub(crate) fn release_orchestrator(&mut self, lease: &OrchestratorLease) -> bool {
        if self.orchestrator_owner.as_ref() != Some(lease)
            || self.active_session_id != lease.session_id
        {
            return false;
        }
        self.orchestrator_owner = None;
        self.orchestrator_running = false;
        self.finish_unwound_turn(TurnOutcome::Failed);
        self.active_turn_id = None;
        self.provider_request_round = None;
        true
    }

    /// Invalidate the current owner before cancelling or switching sessions.
    /// A stale task may still unwind, but its release can no longer affect a
    /// later claim.
    pub fn invalidate_orchestrator(&mut self) {
        self.orchestrator_generation = self.orchestrator_generation.wrapping_add(1);
        self.orchestrator_owner = None;
        self.orchestrator_running = false;
        self.finish_unwound_turn(TurnOutcome::Cancelled);
        self.active_turn_id = None;
        self.provider_request_round = None;
    }

    pub fn fail_orchestrator(&mut self) {
        self.freeze_turn_timing(Some(TurnOutcome::Failed));
        self.invalidate_orchestrator();
    }

    /// Give the prompt being dequeued its own turn identity.
    pub(crate) fn begin_turn_identity(&mut self) -> String {
        self.current_user_wait_started_at = None;
        self.current_thought_started_at = None;
        self.current_thought_time_ms = 0;
        let turn_id = crate::controller::next_turn_id();
        self.active_turn_id = Some(turn_id.clone());
        let timing = TurnTiming {
            turn_id: turn_id.clone(),
            started_at: Some(chrono::Utc::now().to_rfc3339()),
            ended_at: None,
            elapsed_work_ms: None,
            outcome: None,
        };
        self.active_turn_timing = Some(timing.clone());
        self.history.set_turn(Some(timing));
        turn_id
    }

    /// Retire `turn_id` once its turn has ended. A stale orchestrator that is
    /// still unwinding cannot clear the identity of the turn that replaced it.
    pub(crate) fn end_turn_identity(&mut self, turn_id: &str) {
        if self.active_turn_id.as_deref() == Some(turn_id) {
            self.active_turn_id = None;
            self.provider_request_round = None;
        }
        if self
            .active_turn_timing
            .as_ref()
            .is_some_and(|turn| turn.turn_id == turn_id)
        {
            self.active_turn_timing = None;
            self.history.set_turn(None);
        }
    }

    pub(crate) fn resume_turn_identity(&mut self, timing: TurnTiming) -> String {
        let id = timing.turn_id.clone();
        self.active_turn_id = Some(id.clone());
        self.history.set_turn(Some(timing.clone()));
        self.active_turn_timing = Some(timing);
        id
    }

    pub(crate) fn measured_turn_timing(&self) -> Option<TurnTiming> {
        let mut timing = self.active_turn_timing.clone()?;
        if timing.outcome.is_none()
            && timing.started_at.is_some()
            && let Some(started) = self.current_turn_started_at
        {
            let elapsed = started.elapsed().saturating_sub(
                self.current_user_wait_started_at
                    .map_or(std::time::Duration::ZERO, |wait| wait.elapsed()),
            );
            timing.elapsed_work_ms = Some(elapsed.as_millis().min(u64::MAX as u128) as u64);
        }
        Some(timing)
    }

    /// Freeze measured work before the run clears its clocks. None means this
    /// logical turn is suspended for a harness/background continuation.
    pub(crate) fn freeze_turn_timing(
        &mut self,
        outcome: Option<TurnOutcome>,
    ) -> Option<TurnTiming> {
        let mut timing = self.measured_turn_timing()?;
        if timing.outcome.is_none() {
            timing.outcome = outcome;
            if outcome.is_some() {
                timing.ended_at = Some(chrono::Utc::now().to_rfc3339());
                crate::sessions::clear_segment_checkpoint(&self.active_session_id);
            }
            self.active_turn_timing = Some(timing.clone());
            self.history.set_turn(Some(timing.clone()));
        }
        self.history.update_turn(&timing);
        Some(timing)
    }

    fn finish_unwound_turn(&mut self, outcome: TurnOutcome) {
        if let Some(turn) = self.active_turn_timing.as_ref() {
            let id = turn.turn_id.clone();
            if turn.outcome.is_none() {
                self.freeze_turn_timing(Some(outcome));
                crate::sessions::save_session_history(&self.active_session_id, &self.history);
            }
            self.end_turn_identity(&id);
        }
    }

    /// Finish suspended logical work before cancellation/session reset drops
    /// its continuation context. Suspended work keeps its frozen measurement.
    pub(crate) fn finish_pending_turn_timing(&mut self, outcome: TurnOutcome) {
        self.freeze_turn_timing(Some(outcome));
        let suspended = self
            .background_turn_context
            .as_mut()
            .and_then(|context| context.lifecycle.turn_timing.as_mut())
            .filter(|turn| turn.outcome.is_none())
            .map(|turn| {
                turn.outcome = Some(outcome);
                turn.ended_at = Some(chrono::Utc::now().to_rfc3339());
                turn.clone()
            });
        if let Some(turn) = suspended {
            self.history.update_turn(&turn);
            crate::sessions::clear_segment_checkpoint(&self.active_session_id);
        }
    }

    pub(crate) fn begin_user_wait(&mut self, started: std::time::Instant) {
        self.current_user_wait_started_at = Some(started);
    }

    /// Take time spent waiting on the user (an open question or approval)
    /// out of the turn clock: the `Working` row and `Worked for` report how
    /// long the agent worked, not how long the user took to answer (#1891).
    pub(crate) fn exclude_user_wait(&mut self, wait: std::time::Duration) {
        self.current_user_wait_started_at = None;
        if let Some(started) = self.current_turn_started_at {
            self.current_turn_started_at = Some((started + wait).min(std::time::Instant::now()));
        }
    }

    pub fn enter_idle(&mut self) {
        self.status = AppStatus::Idle;
        self.idle_since = std::time::Instant::now();
        // Per-turn progress clocks describe the current turn only. Leaving
        // the previous turn's timestamps behind made a freshly queued prompt
        // look 5-minutes-stalled to the watchdog after any idle stretch, so
        // it injected a bogus recovery notice on the next submit.
        self.generation_start_time = None;
        self.current_turn_started_at = None;
        self.stream_tracker = None;
        self.turn_progress_at = None;
    }

    /// Whether a turn is running or waiting on the user. The one definition
    /// behind every frontend's "busy" state.
    pub fn has_active_turn(&self) -> bool {
        matches!(
            self.status,
            AppStatus::Streaming
                | AppStatus::Queued
                | AppStatus::AwaitingToolConfirmation
                | AppStatus::AwaitingQuestion
        ) || self.orchestrator_running
    }

    /// Record that the turn machinery just did something the stream clock
    /// does not see (see `turn_progress_at`).
    pub fn note_turn_progress(&mut self) {
        self.turn_progress_at = Some(std::time::Instant::now());
    }

    /// Start a chained question flow: the first question becomes active, the
    /// rest wait in the queue. Single-question callers pass an empty queue,
    /// which behaves exactly like the legacy flow.
    pub fn begin_question_chain(&mut self, mut questions: Vec<PendingQuestion>) {
        self.pending_question_done.clear();
        self.pending_question_queue.clear();
        self.pending_question = if questions.is_empty() {
            None
        } else {
            Some(questions.remove(0))
        };
        self.pending_question_queue = questions;
    }

    /// Drop the whole chain (cancel / session reset paths).
    pub(crate) fn clear_question_chain(&mut self) {
        self.pending_question = None;
        self.pending_question_queue.clear();
        self.pending_question_done.clear();
    }

    /// Total questions in the active chain (answered + active + queued).
    pub fn question_chain_len(&self) -> usize {
        self.pending_question_done.len()
            + usize::from(self.pending_question.is_some())
            + self.pending_question_queue.len()
    }

    /// 1-based position of the active question within its chain.
    pub fn question_chain_position(&self) -> usize {
        self.pending_question_done.len() + usize::from(self.pending_question.is_some())
    }

    /// Chain questions with a recorded answer (accepted via Enter).
    pub fn question_chain_answered(&self) -> usize {
        self.pending_question_done
            .iter()
            .filter(|question| question.is_answered())
            .count()
            + usize::from(
                self.pending_question
                    .as_ref()
                    .is_some_and(PendingQuestion::is_answered),
            )
    }

    /// Record `answer` for the active question and advance to the next queued
    /// one. Returns true when another question became active.
    pub(crate) fn advance_question_chain(&mut self, answer: String) -> bool {
        if let Some(mut current) = self.pending_question.take() {
            current.answer = Some(answer);
            current.custom_input = None;
            current.custom_cursor = 0;
            self.pending_question_done.push(current);
        }
        if self.pending_question_queue.is_empty() {
            false
        } else {
            self.pending_question = Some(self.pending_question_queue.remove(0));
            true
        }
    }

    /// Move focus between chain questions without answering (Tab /
    /// Shift+Tab). Highlight, ticks, and recorded answers travel with each
    /// question, so coming back restores exactly what the user left.
    pub fn focus_question(&mut self, delta: isize) {
        let Some(active) = self.pending_question.take() else {
            return;
        };
        let mut ordered = std::mem::take(&mut self.pending_question_done);
        let active_pos = ordered.len();
        ordered.push(active);
        ordered.extend(std::mem::take(&mut self.pending_question_queue));
        if ordered.len() < 2 {
            // Single question: restore untouched.
            let mut iter = ordered.into_iter();
            self.pending_question = iter.next();
            self.pending_question_queue = iter.collect();
            return;
        }
        let next = (active_pos as isize + delta).rem_euclid(ordered.len() as isize) as usize;
        let mut iter = ordered.into_iter();
        self.pending_question_done = iter.by_ref().take(next).collect();
        self.pending_question = iter.next();
        self.pending_question_queue = iter.collect();
    }

    /// Drain the whole chain for submission, recording `current_answer` for
    /// the active question first. Returns `(header, question, answer)` triples
    /// in original order; unanswered questions yield an empty answer.
    pub(crate) fn take_question_chain_answers(
        &mut self,
        current_answer: Option<String>,
    ) -> Vec<(String, String, String)> {
        if let (Some(answer), Some(active)) = (current_answer, self.pending_question.as_mut()) {
            active.answer = Some(answer);
        }
        let mut ordered = std::mem::take(&mut self.pending_question_done);
        if let Some(active) = self.pending_question.take() {
            ordered.push(active);
        }
        ordered.extend(std::mem::take(&mut self.pending_question_queue));
        ordered
            .into_iter()
            .map(|question| {
                (
                    question.header.clone(),
                    question.question.clone(),
                    question.answer.clone().unwrap_or_default(),
                )
            })
            .collect()
    }

    /// Detect a dead turn: status says work is in flight but nothing can make
    /// progress — no background tasks, no running tools, no question or
    /// approval waiting on the user, and both the stream (if any) and the
    /// turn's own progress clock silent past the watchdog timeout. Also catches a stuck
    /// orchestrator flag wedging a non-empty queue (the loop only spawns
    /// while the flag is clear), and a queue orphaned with no owner at all
    /// (invalidated while prompts remained, or a spawn that never happened):
    /// the prompts are preserved and the spawn loop restarts them. Returns
    /// recovery instructions; the caller logs the event and resets state.
    pub fn check_stall_watchdog(
        &self,
        background_active: bool,
        now: std::time::Instant,
    ) -> Option<StallRecovery> {
        if !matches!(self.status, AppStatus::Streaming | AppStatus::Queued) {
            return None;
        }
        if background_active || !self.running_tools.is_empty() {
            return None;
        }
        // Waiting for the user is not a stall, however long they take.
        if self.pending_question.is_some() || self.pending_tool_confirmation.is_some() {
            return None;
        }
        let timeout = std::time::Duration::from_secs(STALL_WATCHDOG_TIMEOUT_SECS);
        // A tool that just finished or an answer that just arrived proves the
        // turn is alive even though the turn start and the last stream are
        // both older than the timeout (#1885).
        if self
            .turn_progress_at
            .is_some_and(|at| now.saturating_duration_since(at) < timeout)
        {
            return None;
        }
        let generation_stale = self
            .generation_start_time
            .is_some_and(|started| now.saturating_duration_since(started) >= timeout);
        let stream_stale = match &self.stream_tracker {
            None => true,
            Some(tracker) => now.saturating_duration_since(tracker.last_update) >= timeout,
        };
        if !self.pending_queue.is_empty() {
            if self.orchestrator_running && generation_stale && stream_stale {
                return Some(StallRecovery {
                    reset_orchestrator: true,
                    queue_preserved: true,
                });
            }
            if !self.orchestrator_running && generation_stale && stream_stale {
                // Orphaned queue: no loop owns the spawn slot, so nothing will
                // ever drain these prompts. Reset the (already clear) flag and
                // let the spawn loop restart them; never silently drop them.
                // Both clocks must be stale: a recent stream update means an
                // active long-running turn still owns the queue boundary.
                return Some(StallRecovery {
                    reset_orchestrator: false,
                    queue_preserved: true,
                });
            }
            return None;
        }
        if generation_stale && stream_stale {
            return Some(StallRecovery {
                reset_orchestrator: self.orchestrator_running,
                queue_preserved: false,
            });
        }
        None
    }

    pub fn should_start_idle_summary(
        &self,
        now: std::time::Instant,
        background_tasks_active: bool,
        idle_after: std::time::Duration,
    ) -> bool {
        self.status == AppStatus::Idle
            && !self.orchestrator_running
            && self.pending_queue.is_empty()
            && !self.summary_in_flight
            && !background_tasks_active
            && !self.modal_open()
            && self.input_buffer.trim().is_empty()
            && self.last_turn_had_model_final_response
            && self.summary_history_len() >= 2
            && self.last_summary_history_len != Some(self.summary_history_len())
            && now.duration_since(self.idle_since) >= idle_after
    }

    fn summary_history_len(&self) -> usize {
        self.history
            .iter()
            .filter(|message| message.role != "system" && !message.conversation_recap)
            .count()
    }

    pub fn claim_summary(&mut self) -> bool {
        if self.summary_in_flight {
            return false;
        }
        self.summary_in_flight = true;
        true
    }

    pub(crate) fn finish_summary(&mut self) {
        self.summary_in_flight = false;
        self.last_summary_history_len = Some(self.summary_history_len());
        self.enter_idle();
    }

    /// Pull the most recently queued prompt back into the input box so the
    /// user can edit or drop it. Internal wakeup entries are left untouched.
    /// Returns true when a prompt was pulled.
    pub fn pop_queued_prompt(&mut self) -> bool {
        let changed = self.composer().pop_queued_prompt();
        if changed {
            self.request_redraw();
        }
        changed
    }

    /// Whether the current streaming turn is the regular interactive turn
    /// explicitly marked as accepting steering, with no blocking interaction
    /// awaiting the user's decision.
    pub fn can_accept_steer(&self) -> bool {
        self.active_turn_steerable_session.as_deref() == Some(self.active_session_id.as_str())
            && self.status == AppStatus::Streaming
            && self.pending_tool_confirmation.is_none()
            && self.pending_question.is_none()
            && self.pending_question_queue.is_empty()
    }

    /// Queue one distinct steer for the active session. Whitespace-only text
    /// is ignored; valid text is preserved byte-for-byte.
    pub(crate) fn queue_steer(&mut self, text: String) -> bool {
        if text.trim().is_empty() || !self.can_accept_steer() {
            return false;
        }
        self.pending_steers.push(PendingSteer {
            session_id: self.active_session_id.clone(),
            text,
            origin: None,
        });
        true
    }

    /// Atomically remove the complete steer batch for `session_id` so callers
    /// can append it to history under the same state lock.
    pub(crate) fn take_steer_records_for_history(&mut self, session_id: &str) -> Vec<PendingSteer> {
        if self.active_turn_steerable_session.as_deref() != Some(session_id)
            || self
                .pending_steers
                .iter()
                .any(|steer| steer.session_id != session_id)
        {
            return Vec::new();
        }
        self.pending_steers.drain(..).collect()
    }

    #[cfg(test)]
    pub(crate) fn take_steers_for_history(&mut self, session_id: &str) -> Vec<String> {
        self.take_steer_records_for_history(session_id)
            .into_iter()
            .map(|steer| steer.text)
            .collect()
    }

    /// Move this session's still-pending steers ahead of existing follow-ups.
    /// Finalization may already have cleared the active marker; the active
    /// session and every captured item must still match before promotion.
    pub(crate) fn promote_pending_steers_to_queue(&mut self, session_id: &str) {
        if self.active_session_id != session_id
            || self.pending_steers.is_empty()
            || self
                .pending_steers
                .iter()
                .any(|steer| steer.session_id != session_id)
        {
            return;
        }
        let prompts = self
            .pending_steers
            .drain(..)
            .map(|steer| steer.text)
            .collect::<Vec<_>>();
        let promoted_count = prompts.len();
        let insertion_position = self
            .promoted_steer_prefix_count
            .min(self.pending_queue.len());
        self.pending_queue
            .splice(insertion_position..insertion_position, prompts);
        self.promoted_steer_prefix_count = self
            .promoted_steer_prefix_count
            .saturating_add(promoted_count);
        if self.active_turn_steerable_session.as_deref() == Some(session_id) {
            self.active_turn_steerable_session = None;
        }
    }

    /// Drop steering state when the active session is replaced.
    pub(crate) fn clear_session_steering(&mut self) {
        self.pending_steers.clear();
        self.promoted_steer_prefix_count = 0;
        self.active_turn_steerable_session = None;
        self.draft_submit_mode = DraftSubmitMode::Steer;
    }

    /// Mark a popped FIFO head as a promoted steer when it belongs to the
    /// tracked queue prefix.
    pub(crate) fn take_promoted_steer_prefix_prompt(&mut self) -> bool {
        if self.promoted_steer_prefix_count == 0 {
            return false;
        }
        self.promoted_steer_prefix_count -= 1;
        true
    }

    /// Keep the promoted-steer prefix count aligned when an item is removed
    /// from the pending queue for editing or cancellation.
    pub(crate) fn note_pending_prompt_removed(&mut self, position: usize) {
        if position < self.promoted_steer_prefix_count {
            self.promoted_steer_prefix_count -= 1;
        }
    }

    /// Remove one controller-addressed user prompt only when its identity still
    /// matches the snapshot the frontend acted on. This prevents a stale row
    /// from removing a newer duplicate after the queue changes.
    pub(crate) fn remove_pending_user_prompt(
        &mut self,
        mode: DraftSubmitMode,
        position: usize,
        expected_text: &str,
    ) -> Option<String> {
        match mode {
            DraftSubmitMode::Steer => {
                let prompt = self.pending_steers.get(position)?;
                if prompt.session_id != self.active_session_id || prompt.text != expected_text {
                    return None;
                }
                Some(self.pending_steers.remove(position).text)
            }
            DraftSubmitMode::Queue => {
                let prompt = self.pending_queue.get(position)?;
                if prompt.starts_with("__task_wakeup__:") || prompt != expected_text {
                    return None;
                }
                let prompt = self.pending_queue.remove(position);
                self.note_pending_prompt_removed(position);
                Some(prompt)
            }
        }
    }

    /// Remove background wakeups whose results are already part of the history
    /// snapshot being sent to the model. User prompts remain queued in order.
    pub(crate) fn consume_observed_background_wakeups(&mut self) -> usize {
        let before = self.pending_queue.len();
        self.pending_queue
            .retain(|item| !item.starts_with("__task_wakeup__:"));
        before.saturating_sub(self.pending_queue.len())
    }

    /// Remove background wakeups the request being composed already answers:
    /// results in history and results `manage_task` `wait` returned. A wakeup
    /// whose result is still withheld stays queued, otherwise that result
    /// would reach neither the model nor the transcript.
    pub(crate) fn consume_answered_background_wakeups(&mut self) -> usize {
        crate::prune_delivered_background_outputs(self);
        let withheld = self
            .pending_background_outputs
            .iter()
            .map(|pending| format!("__task_wakeup__:{}", pending.task_id))
            .collect::<Vec<_>>();
        let before = self.pending_queue.len();
        self.pending_queue
            .retain(|item| !item.starts_with("__task_wakeup__:") || withheld.contains(item));
        before.saturating_sub(self.pending_queue.len())
    }
}
