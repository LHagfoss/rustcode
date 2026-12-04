use crate::app::TokenUsage;
use crate::network::messages::RequestPrefixCache;
use crate::network::{ContextCheckpoint, events, lifecycle, loop_detect, verification};
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::time::{Duration, Instant};

pub struct TurnContext {
    pub budget: BudgetState,
    pub recovery: RecoveryState,
    pub progress: ProgressState,
    pub verification: VerificationState,
    pub compiler: CompilerState,
    pub response: ResponseState,
    pub metrics: MetricsState,
    pub performance: crate::benchmark::TurnPerformance,
    pub lifecycle: LifecycleState,
    pub(crate) shell_assessments: crate::tools::ShellAssessmentCache,
    pub(crate) request_prefix_cache: RequestPrefixCache,
}

pub struct BudgetState {
    pub tool_rounds: usize,
    /// Serialized for compatibility and explicit low-level budget utilities;
    /// the live turn runner normalizes it to `usize::MAX`.
    pub max_tool_rounds: usize,
    /// Serialized for compatibility and explicit low-level budget utilities;
    /// the live turn runner normalizes it to `usize::MAX`.
    pub max_total_tool_rounds: usize,
    /// Total rounds at which the current resumable segment began.
    pub segment_start_round: usize,
    pub segment_progress_checkpoint: usize,
    /// Number of segment boundaries crossed for this logical task.
    pub segment_count: usize,
    /// A productive segment may be continued by the queue orchestrator.
    pub continuation_pending: bool,
    pub tokens_used: u64,
    /// `tokens_used` when the current token window opened. A window that
    /// changed the workspace is renewed instead of stopping the turn; see
    /// `renew_token_window_if_productive`.
    pub token_window_start: u64,
    /// `ProgressState::workspace_change_events` when the window opened.
    pub token_window_change_checkpoint: usize,
    pub budget_stopped: Option<String>,
    pub round_budget_notice_sent: bool,
}

pub struct RecoveryState {
    pub oversized_batch_rejections: u8,
    pub loop_detector: loop_detect::LoopDetector,
    pub infrastructure_failures: loop_detect::InfrastructureFailureTracker,
    pub reasoning_loop_detector: loop_detect::ReasoningLoopDetector,
    pub loop_recovery_attempts: u8,
    pub reasoning_recovery_attempts: u8,
    pub reasoning_recovery_pending: bool,
    pub empty_response_recovery_attempts: u8,
    /// A provider/device failure after textual output gets one fresh,
    /// turn-scoped continuation. Keeping this separate from transport retries
    /// prevents a failed recovery from opening an unbounded loop.
    pub stream_recovery_attempts: u8,
    /// A provider output-token limit permits one continuation with the saved
    /// partial answer before the turn is marked incomplete.
    pub output_budget_recovery_attempts: u8,
    pub reasoning_loops_detected: usize,
    pub force_final: bool,
    pub completion_blocks: u8,
    pub finish_gate_retries: u32,
    pub consecutive_malformed_calls: usize,
    pub last_malformed_call: Option<String>,
    pub output_limit: OutputLimitRecovery,
}

/// State for recovering from provider output-cap stops (#2118).
#[derive(Debug, Default, Clone)]
pub struct OutputLimitRecovery {
    /// Continuations of a cut-off answer since the last tool progress. Each
    /// one must add new output; the count bounds a run that keeps hitting the
    /// cap.
    pub continuations: u8,
    /// Retries after a cap stop that produced no text and no tool call.
    pub empty_retries: u8,
    /// Consecutive responses whose tool call was cut off by the cap.
    pub truncated_tool_calls: u8,
    /// Fingerprint of the last saved partial, so a continuation that only
    /// repeats it stops instead of looping.
    pub last_partial_fingerprint: Option<u64>,
    /// The next request recovers from a cap stop.
    pub pending: Option<OutputRecoveryRequest>,
    /// Wire cap of the most recent request (`None`: none was sent).
    pub last_request_limit: Option<u32>,
    /// Output tokens the provider reported for the most recent round.
    pub last_output_tokens: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OutputRecoveryRequest {
    pub reduce_reasoning: bool,
}

impl OutputLimitRecovery {
    /// A tool round made progress: earlier cap stops no longer count
    /// against the run.
    pub fn record_progress(&mut self) {
        self.continuations = 0;
        self.empty_retries = 0;
        self.last_partial_fingerprint = None;
    }
}

pub struct ProgressState {
    pub ledger: loop_detect::ProgressLedger,
    pub file_evidence: loop_detect::FileEvidenceLedger,
    /// Compact evidence for a successful file mutation that the model later
    /// reports as malformed. This lets a failed repair recover against the
    /// known artifact instead of opening another whole-file inspection loop.
    pub grounded_artifact: Option<GroundedArtifactEvidence>,
    /// Complete read-only source results that can support a final review.
    /// Inspection status is keyed by stable fingerprint so a complete reread
    /// supersedes an earlier truncated result for the same evidence.
    pub complete_inspection_results: usize,
    pub incomplete_inspection_results: usize,
    pub inspection_results: BTreeMap<String, bool>,
    pub made_edits: bool,
    pub failed_mutations: usize,
    pub consecutive_no_progress: usize,
    /// Consecutive rounds that were mostly no-information results with no
    /// workspace change, even if one result per round was fresh. Arms
    /// evidence recovery for sustained re-verification.
    pub consecutive_stale_rounds: usize,
    pub consecutive_failed_mutations: usize,
    /// Corroborated no-progress observations that arm evidence-based recovery
    /// (see `[loop_guard] evidence_recovery_streak`).
    pub evidence_recovery_streak: usize,
    /// Hatch to disable the evidence-recovery injection (`[loop_guard]`
    /// `evidence_recovery_enabled = false`). Loop warnings still apply.
    pub evidence_recovery_enabled: bool,
    pub last_reason: Option<loop_detect::ProgressReason>,
    pub changed_paths: BTreeSet<String>,
    /// Files a write tool created during this turn, keyed as in
    /// `changed_paths` with the resolved location. A created file that is
    /// gone again by the end of the turn is scratch work, not an edit (#1774).
    pub created_paths: BTreeMap<String, std::path::PathBuf>,
    /// A successful mutation that `changed_paths` does not fully describe
    /// (agents, moves, copies), so the turn's edits cannot be proven scratch.
    pub untracked_edits: bool,
    pub phase_checkpoint: Option<String>,
    /// Monotonic count of meaningful tool results. Segment boundaries use a
    /// checkpoint of this value so progress from an earlier segment cannot
    /// authorize an endless sequence of empty continuations.
    pub meaningful_events: usize,
    /// Monotonic count of results that changed the workspace. Only these
    /// renew the turn token window, so a read-only loop cannot.
    pub workspace_change_events: usize,
    /// Calls this turn whose `cwd` left the session workspace (#2565).
    pub(crate) outside_workspace: super::workspace_note::OutsideWorkspaceTally,
}

impl ProgressState {
    /// Whether the turn leaves an edit behind. A turn whose only edits were
    /// files it created and then removed has nothing left to verify.
    pub fn has_lasting_edits(&self) -> bool {
        if !self.made_edits {
            return false;
        }
        if self.untracked_edits || self.changed_paths.is_empty() {
            return true;
        }
        !self.changed_paths.iter().all(|path| {
            self.created_paths
                .get(path)
                .is_some_and(|resolved| !resolved.exists())
        })
    }

    pub fn record_inspection_result(&mut self, fingerprint: &str, complete: bool) {
        if fingerprint.is_empty() {
            return;
        }
        if let Some(previous) = self
            .inspection_results
            .insert(fingerprint.to_owned(), complete)
        {
            if previous {
                self.complete_inspection_results =
                    self.complete_inspection_results.saturating_sub(1);
            } else {
                self.incomplete_inspection_results =
                    self.incomplete_inspection_results.saturating_sub(1);
            }
        }
        if complete {
            self.complete_inspection_results = self.complete_inspection_results.saturating_add(1);
        } else {
            self.incomplete_inspection_results =
                self.incomplete_inspection_results.saturating_add(1);
        }
    }
}

pub struct GroundedArtifactEvidence {
    pub path: String,
    pub write_lines: Option<usize>,
    pub write_bytes: Option<usize>,
    pub read_range: Option<(usize, usize)>,
    pub repair_attempts: usize,
}

pub struct VerificationState {
    pub blocks: u8,
    pub ledger: verification::VerificationLedger,
}

pub struct CompilerState {
    pub edit_root: Option<PathBuf>,
    pub dirty: bool,
    pub cache: Option<(PathBuf, Option<String>)>,
    pub consecutive_error_gates: usize,
    pub consecutive_diagnostics: usize,
    pub last_diagnostic_fingerprint: Option<String>,
}

pub struct ResponseState {
    pub last_token_usage: Option<TokenUsage>,
    /// Sum of provider usage across every request in this logical turn,
    /// including continuation requests.  The per-response value remains in
    /// `last_token_usage` for the footer and transcript attribution.
    pub turn_token_usage: Option<TokenUsage>,
    /// True when any request in this turn total was estimated locally.
    pub turn_token_usage_is_estimated: bool,
    pub last_stream_termination: Option<lifecycle::StreamTermination>,
    pub final_content: String,
    pub final_content_persisted: bool,
    pub streamed_call_ids: Vec<String>,
    /// The provider failure this turn wrote to history, as a reader sees it
    /// (`<profile> · <status>: <message>`). Clients show it in place of the
    /// generic `provider_error` stop notice (#2584).
    pub provider_error_notice: Option<String>,
}

pub struct MetricsState {
    pub tool_calls: usize,
    pub mutating_tool_calls: usize,
    pub malformed_calls: usize,
    pub no_progress_results: usize,
    /// Tool results produced by a cancelled turn. They were never evaluated
    /// for progress, so they are reported separately instead of leaking into
    /// `no_progress_results` as if the harness had judged them (#1592).
    pub cancelled_tool_calls: usize,
    pub failure_replans: usize,
    pub evidence_recoveries: usize,
    pub grounded_recoveries: usize,
    pub provider_errors: usize,
    pub provider_429s: usize,
}

pub struct LifecycleState {
    pub turn_timing: Option<crate::app::TurnTiming>,
    pub turn_machine: events::TurnMachine,
    pub task_completed: bool,
    pub turn_started_at: Instant,
    /// Time the logical turn spent in runs that ended before the harness
    /// resumed it. The wait between runs is not work and is not counted.
    pub prior_run_duration: Duration,
    pub user_wait_duration: Duration,
    pub stop_reason: Option<lifecycle::StopReason>,
}

/// Durable long-turn segment state. Only budget and progress counters cross
/// a restart: detectors rebuild from new observations and the transcript
/// keeps the completed-work evidence. Written when a turn ends with a pending
/// continuation or background turn, cleared otherwise.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct SegmentCheckpoint {
    pub schema_version: u32,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_timing: Option<crate::app::TurnTiming>,
    pub continuation_pending: bool,
    pub background_pending: bool,
    pub tool_rounds: usize,
    pub max_tool_rounds: usize,
    pub max_total_tool_rounds: usize,
    pub segment_start_round: usize,
    pub segment_progress_checkpoint: usize,
    pub segment_count: usize,
    /// Cumulative token safety budget used across resumed segments. Missing
    /// from older sidecars, which predate persisted turn token accounting.
    #[serde(default)]
    pub tokens_used: u64,
    /// Where the current token window began and the workspace-change count
    /// at that point. Older sidecars omit both and restore one window that
    /// started at zero.
    #[serde(default)]
    pub token_window_start: u64,
    #[serde(default)]
    pub token_window_change_checkpoint: usize,
    #[serde(default)]
    pub workspace_change_events: usize,
    pub meaningful_events: usize,
    pub made_edits: bool,
    pub failed_mutations: usize,
    pub changed_paths: Vec<String>,
    pub phase_checkpoint: Option<String>,
    /// Request usage accumulated before this productive turn was backgrounded.
    /// Older checkpoint files omit this field and restore with no usage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_token_usage: Option<TokenUsage>,
    /// Approximation provenance for `turn_token_usage`; absent in older sidecars.
    #[serde(default)]
    pub turn_token_usage_is_estimated: bool,
}

impl SegmentCheckpoint {
    pub const SCHEMA_VERSION: u32 = 1;
}

impl TurnContext {
    pub fn new() -> Self {
        Self::with_max_tool_rounds(crate::config::DEFAULT_MAX_TOOL_ROUNDS)
    }

    pub fn with_max_tool_rounds(max_tool_rounds: usize) -> Self {
        Self::with_budgets(
            max_tool_rounds,
            crate::config::DEFAULT_MAX_TOTAL_TOOL_ROUNDS,
        )
    }

    pub fn with_budgets(max_tool_rounds: usize, max_total_tool_rounds: usize) -> Self {
        Self {
            budget: BudgetState {
                tool_rounds: 0,
                max_tool_rounds: if max_tool_rounds == 0 {
                    usize::MAX
                } else {
                    max_tool_rounds
                },
                max_total_tool_rounds: if max_total_tool_rounds == 0 {
                    usize::MAX
                } else {
                    max_total_tool_rounds
                },
                segment_start_round: 0,
                segment_progress_checkpoint: 0,
                segment_count: 1,
                continuation_pending: false,
                tokens_used: 0,
                token_window_start: 0,
                token_window_change_checkpoint: 0,
                budget_stopped: None,
                round_budget_notice_sent: false,
            },
            recovery: RecoveryState {
                oversized_batch_rejections: 0,
                loop_detector: loop_detect::LoopDetector::new(6),
                infrastructure_failures: loop_detect::InfrastructureFailureTracker::default(),
                reasoning_loop_detector: loop_detect::ReasoningLoopDetector::default(),
                loop_recovery_attempts: 0,
                reasoning_recovery_attempts: 0,
                reasoning_recovery_pending: false,
                empty_response_recovery_attempts: 0,
                stream_recovery_attempts: 0,
                output_budget_recovery_attempts: 0,
                reasoning_loops_detected: 0,
                force_final: false,
                completion_blocks: 0,
                finish_gate_retries: 0,
                consecutive_malformed_calls: 0,
                last_malformed_call: None,
                output_limit: OutputLimitRecovery::default(),
            },
            progress: ProgressState {
                ledger: loop_detect::ProgressLedger::default(),
                file_evidence: loop_detect::FileEvidenceLedger::default(),
                grounded_artifact: None,
                complete_inspection_results: 0,
                incomplete_inspection_results: 0,
                inspection_results: BTreeMap::new(),
                made_edits: false,
                failed_mutations: 0,
                consecutive_no_progress: 0,
                consecutive_stale_rounds: 0,
                consecutive_failed_mutations: 0,
                evidence_recovery_streak: crate::config::DEFAULT_EVIDENCE_RECOVERY_STREAK,
                evidence_recovery_enabled: true,
                last_reason: None,
                changed_paths: BTreeSet::new(),
                created_paths: BTreeMap::new(),
                untracked_edits: false,
                phase_checkpoint: None,
                meaningful_events: 0,
                workspace_change_events: 0,
                outside_workspace: Default::default(),
            },
            verification: VerificationState {
                blocks: 0,
                ledger: verification::VerificationLedger::default(),
            },
            compiler: CompilerState {
                edit_root: None,
                dirty: true,
                cache: None,
                consecutive_error_gates: 0,
                consecutive_diagnostics: 0,
                last_diagnostic_fingerprint: None,
            },
            response: ResponseState {
                last_token_usage: None,
                turn_token_usage: None,
                turn_token_usage_is_estimated: false,
                last_stream_termination: None,
                final_content: String::new(),
                final_content_persisted: false,
                streamed_call_ids: Vec::new(),
                provider_error_notice: None,
            },
            performance: Default::default(),
            metrics: MetricsState {
                tool_calls: 0,
                mutating_tool_calls: 0,
                malformed_calls: 0,
                no_progress_results: 0,
                cancelled_tool_calls: 0,
                failure_replans: 0,
                evidence_recoveries: 0,
                grounded_recoveries: 0,
                provider_errors: 0,
                provider_429s: 0,
            },
            lifecycle: LifecycleState {
                turn_timing: None,
                turn_machine: events::TurnMachine::new(),
                task_completed: false,
                turn_started_at: Instant::now(),
                prior_run_duration: Duration::ZERO,
                user_wait_duration: Duration::ZERO,
                stop_reason: None,
            },
            shell_assessments: std::collections::HashMap::new(),
            request_prefix_cache: RequestPrefixCache::default(),
        }
    }

    /// Remove both persisted round ceilings from a live logical turn. The
    /// configuration fields remain readable for compatibility, but live
    /// turns are bounded by cancellation, token safety, and loop guards.
    pub(crate) fn remove_round_limits(&mut self) {
        self.budget.max_tool_rounds = usize::MAX;
        self.budget.max_total_tool_rounds = usize::MAX;
        self.budget.round_budget_notice_sent = false;
    }

    /// Apply the user's `[loop_guard]` budgets to a fresh turn context.
    /// Rebuilding the repetition detector is lossless here because no tool
    /// calls have been observed yet.
    pub fn apply_loop_guard(&mut self, guard: &crate::config::LoopGuardConfig) {
        self.recovery.loop_detector = loop_detect::LoopDetector::new(guard.effective_loop_abort());
        let streak = guard.effective_recovery_streak();
        self.progress.evidence_recovery_streak = streak;
        self.progress.ledger.set_recovery_streak(streak);
        self.progress.evidence_recovery_enabled = guard.evidence_recovery_enabled;
    }

    pub(crate) fn segment_rounds(&self) -> usize {
        self.budget
            .tool_rounds
            .saturating_sub(self.budget.segment_start_round)
    }

    pub(crate) fn has_progress_in_current_segment(&self) -> bool {
        self.progress.meaningful_events > self.budget.segment_progress_checkpoint
    }

    /// Snapshot the restart-durable segment state for the session sidecar.
    pub(crate) fn segment_checkpoint(
        &self,
        session_id: &str,
        continuation_pending: bool,
        background_pending: bool,
    ) -> SegmentCheckpoint {
        SegmentCheckpoint {
            schema_version: SegmentCheckpoint::SCHEMA_VERSION,
            session_id: session_id.to_string(),
            turn_timing: self.lifecycle.turn_timing.clone(),
            continuation_pending,
            background_pending,
            tool_rounds: self.budget.tool_rounds,
            max_tool_rounds: self.budget.max_tool_rounds,
            max_total_tool_rounds: self.budget.max_total_tool_rounds,
            segment_start_round: self.budget.segment_start_round,
            segment_progress_checkpoint: self.budget.segment_progress_checkpoint,
            segment_count: self.budget.segment_count,
            tokens_used: self.budget.tokens_used,
            token_window_start: self.budget.token_window_start,
            token_window_change_checkpoint: self.budget.token_window_change_checkpoint,
            workspace_change_events: self.progress.workspace_change_events,
            meaningful_events: self.progress.meaningful_events,
            made_edits: self.progress.made_edits,
            failed_mutations: self.progress.failed_mutations,
            changed_paths: self.progress.changed_paths.iter().cloned().collect(),
            phase_checkpoint: self.progress.phase_checkpoint.clone(),
            turn_token_usage: self.response.turn_token_usage.clone(),
            turn_token_usage_is_estimated: self.response.turn_token_usage_is_estimated,
        }
    }

    /// Hydrate a fresh context from a checkpoint. Detectors restart empty and
    /// rebuild from new observations; budgets and progress resume where the
    /// previous process left off. Returns false when the checkpoint is for
    /// another session or an unknown schema.
    pub(crate) fn restore_segment(
        &mut self,
        checkpoint: &SegmentCheckpoint,
        session_id: &str,
    ) -> bool {
        if checkpoint.schema_version != SegmentCheckpoint::SCHEMA_VERSION
            || checkpoint.session_id != session_id
        {
            return false;
        }
        self.budget.tool_rounds = checkpoint.tool_rounds;
        self.lifecycle.turn_timing = checkpoint.turn_timing.clone();
        self.lifecycle.prior_run_duration = checkpoint
            .turn_timing
            .as_ref()
            .and_then(|turn| turn.elapsed_work_ms)
            .map(std::time::Duration::from_millis)
            .unwrap_or_default();
        self.budget.max_tool_rounds = checkpoint.max_tool_rounds;
        self.budget.max_total_tool_rounds = checkpoint.max_total_tool_rounds;
        self.budget.segment_start_round = checkpoint.segment_start_round;
        self.budget.segment_progress_checkpoint = checkpoint
            .segment_progress_checkpoint
            .min(checkpoint.meaningful_events);
        self.budget.segment_count = checkpoint.segment_count.max(1);
        self.budget.tokens_used = checkpoint.tokens_used;
        self.budget.token_window_start = checkpoint.token_window_start.min(checkpoint.tokens_used);
        self.budget.token_window_change_checkpoint = checkpoint
            .token_window_change_checkpoint
            .min(checkpoint.workspace_change_events);
        self.progress.workspace_change_events = checkpoint.workspace_change_events;
        self.budget.continuation_pending = checkpoint.continuation_pending;
        self.progress.meaningful_events = checkpoint.meaningful_events;
        self.progress.made_edits = checkpoint.made_edits;
        self.progress.failed_mutations = checkpoint.failed_mutations;
        self.progress.changed_paths = checkpoint.changed_paths.iter().cloned().collect();
        self.progress.phase_checkpoint = checkpoint.phase_checkpoint.clone();
        self.response.turn_token_usage = checkpoint.turn_token_usage.clone();
        self.response.turn_token_usage_is_estimated = checkpoint.turn_token_usage_is_estimated;
        true
    }

    pub(crate) fn begin_next_segment(&mut self) {
        self.budget.segment_start_round = self.budget.tool_rounds;
        self.budget.segment_progress_checkpoint = self.progress.meaningful_events;
        self.budget.segment_count = self.budget.segment_count.saturating_add(1);
        self.budget.continuation_pending = false;
        self.budget.round_budget_notice_sent = false;
        self.lifecycle.stop_reason = None;
    }

    /// Add one provider response to the logical turn total. Provider usage is
    /// reported per request, so overwriting this value would undercount turns
    /// that execute tools or use response continuations.
    pub(crate) fn record_token_usage(&mut self, usage: Option<&TokenUsage>) {
        let Some(usage) = usage else {
            return;
        };
        let total = self
            .response
            .turn_token_usage
            .get_or_insert_with(TokenUsage::default);
        total.prompt_tokens = total.prompt_tokens.saturating_add(usage.prompt_tokens);
        total.completion_tokens = total
            .completion_tokens
            .saturating_add(usage.completion_tokens);
        total.total_tokens = total.total_tokens.saturating_add(usage.total_tokens);
        total.cached_tokens = total
            .cached_tokens
            .zip(usage.cached_tokens)
            .map(|(a, b)| a.saturating_add(b))
            .or(total.cached_tokens)
            .or(usage.cached_tokens);
        total.cache_write_tokens = total
            .cache_write_tokens
            .zip(usage.cache_write_tokens)
            .map(|(a, b)| a.saturating_add(b))
            .or(total.cache_write_tokens)
            .or(usage.cache_write_tokens);
        total.cache_discount = usage.cache_discount.or(total.cache_discount);
    }

    /// Snapshot short-lived progress for the next request-local context tail.
    /// This is deliberately derived from turn state rather than persisted in
    /// history, so it cannot alter replay or compaction semantics.
    pub(crate) fn context_checkpoint(&self) -> ContextCheckpoint {
        let (edit_status, next_action) = if self.progress.made_edits {
            (
                "edits made; verification pending",
                "verify the changed files and run focused checks",
            )
        } else if self.progress.failed_mutations > 0 {
            (
                "no edits applied; the last mutation failed",
                "re-read the target and resolve the failed mutation",
            )
        } else {
            // Per turn: earlier turns' edits are in history, and a request
            // such as "stop the server" needs no edit at all.
            (
                "no edits this turn",
                "do what the request asks; change files only if it needs a change",
            )
        };

        ContextCheckpoint {
            objective: self.progress.phase_checkpoint.clone(),
            edit_status,
            next_action,
        }
    }

    pub fn benchmark_summary(&self) -> serde_json::Value {
        serde_json::json!({
            "performance": self.performance,
            "tool_rounds": self.budget.tool_rounds, "tool_calls": self.metrics.tool_calls,
            "segment_rounds": self.segment_rounds(),
            "segment_count": self.budget.segment_count,
            "effective_segment_limit": (self.budget.max_tool_rounds != usize::MAX)
                .then_some(self.budget.max_tool_rounds),
            "effective_total_round_limit": (self.budget.max_total_tool_rounds != usize::MAX)
                .then_some(self.budget.max_total_tool_rounds),
            "continuation_pending": self.budget.continuation_pending,
            "tokens_used": self.budget.tokens_used, "malformed_calls": self.metrics.malformed_calls,
            "no_progress_results": self.metrics.no_progress_results,
            "cancelled_tool_calls": self.metrics.cancelled_tool_calls,
            "failure_replans": self.metrics.failure_replans,
            "evidence_recoveries": self.metrics.evidence_recoveries,
            "grounded_recoveries": self.metrics.grounded_recoveries,
            "progress_no_information_streak": self.progress.ledger.no_progress_streak(),
            "reasoning_loops_detected": self.recovery.reasoning_loops_detected,
            "infrastructure_failure_streak": self.recovery.infrastructure_failures.streak(),
            "reasoning_recovery_attempts": self.recovery.reasoning_recovery_attempts,
            "output_budget_recovery_attempts": self.recovery.output_budget_recovery_attempts,
            "empty_response_recovery_attempts": self.recovery.empty_response_recovery_attempts,
            "last_stream_termination": self
                .response
                .last_stream_termination
                .map(|termination| termination.to_string()),
            "last_progress_reason": self.progress.last_reason.map(|reason| reason.label()),
            "compiler_diagnostic_streak": self.compiler.consecutive_diagnostics,
            "provider_errors": self.metrics.provider_errors, "provider_429s": self.metrics.provider_429s,
            "prefix_cache": self.request_prefix_cache.last_decision().label(),
            "prefix_context_updates": self.request_prefix_cache.context_updates(),
            "changed_paths": self.progress.changed_paths.iter().collect::<Vec<_>>(),
            "phase_checkpoint": self.progress.phase_checkpoint,
            "stop_reason": self.lifecycle.stop_reason.as_ref().map(ToString::to_string),
        })
    }
}

impl Default for TurnContext {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_checkpoint_round_trips_budgets_and_rejects_foreign_sessions() {
        let mut ctx = TurnContext::with_budgets(40, 200);
        ctx.budget.tool_rounds = 40;
        ctx.budget.tokens_used = 123_456;
        ctx.budget.token_window_start = 100_000;
        ctx.budget.token_window_change_checkpoint = 3;
        ctx.progress.workspace_change_events = 5;
        ctx.budget.segment_count = 2;
        ctx.progress.meaningful_events = 7;
        ctx.progress.made_edits = true;
        ctx.progress.changed_paths.insert("src/a.rs".to_string());
        ctx.progress.phase_checkpoint = Some("phase".to_string());
        ctx.response.turn_token_usage = Some(TokenUsage {
            prompt_tokens: 120,
            completion_tokens: 30,
            total_tokens: 150,
            ..Default::default()
        });
        ctx.response.turn_token_usage_is_estimated = true;

        let checkpoint = ctx.segment_checkpoint("session-1", true, false);
        // Sidecar must survive JSON serialization.
        let reparsed: SegmentCheckpoint =
            serde_json::from_str(&serde_json::to_string(&checkpoint).unwrap()).unwrap();
        assert_eq!(reparsed, checkpoint);

        let mut restored = TurnContext::with_budgets(40, 200);
        assert!(restored.restore_segment(&reparsed, "session-1"));
        assert_eq!(restored.budget.tool_rounds, 40);
        assert_eq!(restored.budget.tokens_used, 123_456);
        assert_eq!(restored.budget.token_window_start, 100_000);
        assert_eq!(restored.budget.token_window_change_checkpoint, 3);
        assert_eq!(restored.progress.workspace_change_events, 5);
        assert_eq!(restored.budget.segment_count, 2);
        assert!(restored.budget.continuation_pending);
        assert!(restored.has_progress_in_current_segment());
        assert!(restored.progress.made_edits);
        assert!(restored.progress.changed_paths.contains("src/a.rs"));
        assert_eq!(
            restored.response.turn_token_usage,
            ctx.response.turn_token_usage
        );
        assert!(restored.response.turn_token_usage_is_estimated);

        let mut foreign = TurnContext::with_budgets(40, 200);
        assert!(!foreign.restore_segment(&reparsed, "session-2"));
        assert_eq!(foreign.budget.tool_rounds, 0);
    }

    #[test]
    fn older_segment_checkpoint_defaults_usage_provenance_to_provider_reported() {
        let mut ctx = TurnContext::new();
        ctx.response.turn_token_usage = Some(TokenUsage {
            prompt_tokens: 120,
            completion_tokens: 30,
            total_tokens: 150,
            ..Default::default()
        });
        let mut json =
            serde_json::to_value(ctx.segment_checkpoint("session-1", true, false)).unwrap();
        json.as_object_mut()
            .unwrap()
            .remove("turn_token_usage_is_estimated");
        json.as_object_mut().unwrap().remove("tokens_used");

        let reparsed: SegmentCheckpoint = serde_json::from_value(json).unwrap();
        assert!(!reparsed.turn_token_usage_is_estimated);
        assert_eq!(reparsed.turn_token_usage, ctx.response.turn_token_usage);
        assert_eq!(reparsed.tokens_used, 0);
        let mut restored = TurnContext::new();
        assert!(restored.restore_segment(&reparsed, "session-1"));
        assert_eq!(restored.budget.tokens_used, 0);
        assert_eq!(
            restored.response.turn_token_usage,
            ctx.response.turn_token_usage
        );
        assert!(!restored.response.turn_token_usage_is_estimated);
    }

    #[test]
    fn turn_usage_accumulates_requests_without_changing_last_response_usage() {
        let mut context = TurnContext::new();
        let first = TokenUsage {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            cached_tokens: Some(80),
            cache_write_tokens: Some(4),
            cache_discount: Some(0.5),
            reasoning_tokens: Some(10),
        };
        let second = TokenUsage {
            prompt_tokens: 60,
            completion_tokens: 10,
            total_tokens: 70,
            cached_tokens: None,
            cache_write_tokens: None,
            cache_discount: None,
            reasoning_tokens: None,
        };

        context.record_token_usage(Some(&first));
        context.record_token_usage(Some(&second));

        assert_eq!(
            context
                .response
                .turn_token_usage
                .as_ref()
                .unwrap()
                .prompt_tokens,
            160
        );
        assert_eq!(
            context
                .response
                .turn_token_usage
                .as_ref()
                .unwrap()
                .completion_tokens,
            30
        );
        assert_eq!(
            context
                .response
                .turn_token_usage
                .as_ref()
                .unwrap()
                .total_tokens,
            190
        );
        assert_eq!(
            context
                .response
                .turn_token_usage
                .as_ref()
                .unwrap()
                .cached_tokens,
            Some(80)
        );
        assert_eq!(
            context
                .response
                .turn_token_usage
                .as_ref()
                .unwrap()
                .cache_write_tokens,
            Some(4)
        );
        assert_eq!(
            context
                .response
                .turn_token_usage
                .as_ref()
                .unwrap()
                .cache_discount,
            Some(0.5)
        );
    }
}
