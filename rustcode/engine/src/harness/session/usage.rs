//! Live context-usage polling and per-turn data-store recording.

use super::helpers::account_config_dir;
use super::{ExternalSession, LIVE_USAGE_INTERVAL, Output};
use crate::harness::store::HarnessRecord;
use agent_client_protocol::schema::v1::{SessionUpdate, StopReason, UsageUpdate};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// The context window a thread's last `usage_update` reported, if any.
fn live_window(record: &HarnessRecord) -> Option<u64> {
    record
        .usage
        .as_ref()
        .and_then(|usage| usage.get("size"))
        .and_then(serde_json::Value::as_u64)
        .filter(|size| *size > 0)
}

/// A turn's poll of its harness's own log (`follow_live_usage`), stopped by
/// dropping it: when the turn returns, when it is cancelled, or on an unwind.
pub(super) struct LivePoll(Arc<AtomicBool>);

impl LivePoll {
    /// The flag the poll reads, for a test that drives a turn's end.
    #[cfg(test)]
    pub(super) fn handle(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.0)
    }
}

impl Drop for LivePoll {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

/// The `usage_update` a poll of a running turn publishes: the context its
/// latest request took and the window the thread last reported. No token
/// totals ride in `_meta`: the turn's row is still what the harness's log says
/// when the turn ends (`record_turn_in_data_store`), never a poll of it.
pub(super) fn live_usage_update(used: u64, size: u64) -> SessionUpdate {
    let mut meta = serde_json::Map::new();
    meta.insert(
        "rustcode".to_owned(),
        serde_json::json!({
            "kind": "usage",
            "version": crate::acp::usage::USAGE_META_VERSION,
            "estimated": false,
        }),
    );
    SessionUpdate::UsageUpdate(UsageUpdate::new(used, size).meta(meta))
}

impl ExternalSession {
    /// Follow a running turn in the client's context gauge.
    ///
    /// A harness whose token counts live only in its own log
    /// (`harness_usage::log_based`) reports nothing over ACP until the turn
    /// ends, so the context ring would sit on the previous turn's numbers for
    /// the whole turn. The log is polled instead; dropping the `LivePoll`
    /// stops it.
    pub(super) fn spawn_live_usage(self: &Arc<Self>) -> LivePoll {
        let running = Arc::new(AtomicBool::new(false));
        let poll = LivePoll(Arc::clone(&running));
        if !crate::harness_usage::log_based(&self.harness.id) {
            return poll;
        }
        running.store(true, Ordering::Release);
        let session = Arc::clone(self);
        tokio::spawn(async move { session.follow_live_usage(&running).await });
        poll
    }

    /// Poll the harness's own log for as long as the turn runs, and publish
    /// what the latest request took when it changes.
    async fn follow_live_usage(self: Arc<Self>, running: &AtomicBool) {
        let harness = self.harness.id.clone();
        // The log lies in the account's own config directory when the thread
        // runs on a named login.
        let account_dir = account_config_dir(&self.record(), &harness);
        let cwd = self.cwd.clone();
        let mut stamp: Option<crate::harness_usage::LogStamp> = None;
        let mut published: Option<u64> = None;
        while running.load(Ordering::Acquire) && !self.closed.load(Ordering::Acquire) {
            tokio::time::sleep(LIVE_USAGE_INTERVAL).await;
            if !running.load(Ordering::Acquire) || self.closed.load(Ordering::Acquire) {
                break;
            }
            let record = self.record();
            let Some(native) = record.native_session_id.clone() else {
                continue;
            };
            // Without a window there is nothing to draw a gauge against: the
            // size is what the harness sent with its last turn-end usage.
            let Some(size) = live_window(&record) else {
                continue;
            };
            let (harness, cwd, account_dir) = (harness.clone(), cwd.clone(), account_dir.clone());
            let read = tokio::task::spawn_blocking(move || {
                let paths = crate::harness_usage::session_logs(
                    &harness,
                    Some(&native),
                    Some(cwd.as_path()),
                    account_dir.as_deref(),
                );
                crate::harness_usage::poll_logs(&harness, &paths, stamp)
            })
            .await
            .unwrap_or_default();
            stamp = read.stamp;
            let Some(used) = read.used.filter(|used| *used > 0) else {
                continue;
            };
            if published == Some(used) {
                continue;
            }
            published = Some(used);
            let _ = self.out.send(Output::Update(live_usage_update(used, size)));
        }
    }

    /// One row per turn in `data.sqlite` (`crate::data_store`): what the
    /// session spent, its outcome and its tool calls. Metadata only; a failure
    /// is logged there and never fails the turn.
    ///
    /// The harness reports cumulative session usage, so the row keeps the
    /// growth over the last total the same session series reported. When the
    /// `usage_update` carries no token totals (the context gauge is not one),
    /// the harness's own log is read for them, off the async runtime.
    pub(super) async fn record_turn_in_data_store(
        &self,
        started_at: chrono::DateTime<chrono::Utc>,
        history_from: usize,
        usage_revision: u64,
        requested_service_tier: Option<String>,
        result: &Result<StopReason, String>,
    ) {
        if !self.persist {
            return;
        }
        let (usage, tool_calls) = {
            let transcript = self
                .transcript
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let usage = transcript.usage_since(usage_revision);
            let calls = transcript
                .history
                .get(history_from.min(transcript.history.len())..)
                .unwrap_or_default()
                .iter()
                .enumerate()
                .filter_map(|(offset, message)| {
                    let metrics = transcript.tool_metrics.get(&(history_from + offset));
                    let native = transcript.tool_names.get(&(history_from + offset));
                    let recorded = message.tool_result.as_ref()?;
                    if recorded.pending {
                        return None;
                    }
                    Some(crate::data_store::ToolCallRow {
                        tool_name: recorded.tool_name.clone(),
                        success: Some(recorded.success),
                        exit_code: recorded.exit_code.map(i64::from),
                        at: (!message.timestamp.is_empty()).then(|| message.timestamp.clone()),
                        started_at: metrics.map(|(at, _)| at.clone()),
                        duration_ms: metrics.map(|(_, duration)| *duration),
                        output_bytes: Some(message.content.len() as i64),
                        truncated: Some(recorded.truncated || recorded.payload_truncated),
                        mcp_server: None,
                        harness_tool: native.cloned(),
                        command_name: recorded
                            .command
                            .as_deref()
                            .and_then(crate::command_guard::command_name),
                        error_kind: recorded.error_kind.clone(),
                    })
                })
                .collect::<Vec<_>>();
            (usage, calls)
        };
        let record = self.record();
        // The totals below are one harness session's, so the series they belong
        // to is that session (and the account it ran as): a restart, a switch
        // or another account starts a series whose totals are not comparable
        // with the previous one's.
        let series = record
            .native_session_id
            .as_deref()
            .filter(|native| !native.trim().is_empty())
            .map(|native| match record.account.as_deref() {
                Some(account) => format!("{account}@{native}"),
                None => native.to_owned(),
            });
        let cost_observation = usage
            .as_ref()
            .and_then(crate::data_store::CostObservation::from_usage);
        let mut cumulative = crate::data_store::SessionUsage {
            tokens: usage
                .as_ref()
                .and_then(crate::data_store::totals)
                .unwrap_or_default(),
            cost_usd: cost_observation.as_ref().and_then(|o| o.usd()),
            at: None,
        };
        let mut actual_model = None;
        let mut before_prompt = None;
        if cumulative.tokens.is_empty() || crate::harness_usage::log_based(&self.harness.id) {
            let harness = self.harness.id.clone();
            let native = record.native_session_id.clone();
            let cwd = self.cwd.clone();
            let account_dir = account_config_dir(&record, &harness);
            let scanned = tokio::task::spawn_blocking(move || {
                let paths = crate::harness_usage::session_logs(
                    &harness,
                    native.as_deref(),
                    Some(cwd.as_path()),
                    account_dir.as_deref(),
                );
                let model = crate::harness_usage::turn_model(&harness, &paths, started_at);
                if harness == "claude-code" && !paths.is_empty() {
                    let (total, before) =
                        crate::harness_usage::claude_usage_at_prompt(&paths, Some(started_at));
                    return (model, Some(total), before);
                }
                let usage = crate::harness_usage::session_usage(
                    &harness,
                    native.as_deref(),
                    Some(cwd.as_path()),
                    account_dir.as_deref(),
                );
                (model, usage, None)
            })
            .await
            .ok();
            if let Some((model, logged, before)) = scanned {
                actual_model = model;
                if let Some(logged) = logged {
                    if cumulative.tokens.is_empty() {
                        before_prompt = before;
                        cumulative.tokens = logged.tokens;
                    }
                    if cumulative.cost_usd.is_none() {
                        cumulative.cost_usd = logged.cost_usd;
                    }
                    cumulative.at = logged.at;
                }
            }
        }
        let finished_at = chrono::Utc::now();
        let duration_ms = (finished_at - started_at).num_milliseconds().max(0);
        let split = super::turn_timing::turn_split(duration_ms, &tool_calls);
        let context_tokens = usage
            .as_ref()
            .and_then(|usage| usage.get("used"))
            .and_then(serde_json::Value::as_u64)
            .map(|used| used as i64);
        let context_window = usage
            .as_ref()
            .and_then(|usage| usage.get("size"))
            .and_then(serde_json::Value::as_u64)
            .filter(|size| *size > 0)
            .or_else(|| live_window(&record))
            .map(|size| size as i64);
        let stop_reason = match result {
            Ok(StopReason::EndTurn) => "end_turn",
            Ok(StopReason::Cancelled) => "cancelled",
            Ok(StopReason::MaxTokens) => "max_tokens",
            Ok(StopReason::MaxTurnRequests) => "max_turn_requests",
            Ok(StopReason::Refusal) => "refused",
            Ok(_) => "completed",
            Err(_) => "failed",
        };
        crate::data_store::record_cumulative_turn(
            &crate::data_store::TurnRow {
                thread_id: self.id.clone(),
                started_at: started_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
                finished_at: Some(finished_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)),
                harness: Some(self.harness.id.clone()),
                model: actual_model.or_else(|| {
                    record
                        .model
                        .as_deref()
                        .map(|model| crate::harness_usage::selected_model(&self.harness.id, model))
                }),
                requested_model: record.model.clone(),
                requested_service_tier,
                input_tokens: None,
                output_tokens: None,
                cached_tokens: None,
                cache_write_tokens: None,
                cost_observation,
                token_readings: crate::data_store::TokenReadings::from_usage(usage.as_ref()),
                status: match result {
                    Ok(StopReason::EndTurn) => "completed".to_owned(),
                    Ok(StopReason::Cancelled) => "cancelled".to_owned(),
                    Ok(StopReason::MaxTokens) => "max_tokens".to_owned(),
                    Ok(StopReason::MaxTurnRequests) => "max_turn_requests".to_owned(),
                    Ok(StopReason::Refusal) => "refused".to_owned(),
                    Ok(_) => "completed".to_owned(),
                    Err(_) => "failed".to_owned(),
                },
                duration_ms: Some(duration_ms),
                time_to_first_token_ms: None,
                model_time_ms: split.map(|(model, _)| model),
                tool_time_ms: split.map(|(_, tool)| tool),
                context_tokens,
                context_window,
                stop_reason: Some(stop_reason.to_owned()),
                effort: record.effort.clone(),
                account: record.account.clone(),
                error_kind: result
                    .as_ref()
                    .err()
                    .map(|error| crate::data_store::turn_failure_kind(error)),
                tool_calls,
                ..Default::default()
            },
            cumulative,
            series.as_deref(),
            before_prompt,
        );
    }
}
