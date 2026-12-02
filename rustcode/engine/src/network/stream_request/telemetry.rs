//! Request summaries, token usage estimation, and per-attempt provider telemetry.

use crate::app::TokenUsage;

use super::super::count_tokens;

/// Metadata-only summary of an outbound chat-completion request: round shape
/// and size, not content. This is what gets written to debug.log by default
/// in place of the full serialized payload (see `request_debug_log_line`).
#[cfg(test)]
pub(crate) fn request_log_summary(
    model: &str,
    message_count: usize,
    tool_count: usize,
    payload_bytes: usize,
) -> String {
    request_log_summary_with_protocol(
        model,
        message_count,
        tool_count,
        payload_bytes,
        "unspecified",
        "unspecified",
        tool_count,
        0,
        0,
    )
}

pub(crate) fn request_log_summary_with_protocol(
    model: &str,
    message_count: usize,
    tool_count: usize,
    payload_bytes: usize,
    tool_mode: &str,
    tool_protocol: &str,
    available_builtin_tools: usize,
    tool_schema_tokens: usize,
    textual_contract_tokens: usize,
) -> String {
    format!(
        "stream_request: sending model={model} tool_mode={tool_mode} tool_protocol={tool_protocol} messages={message_count} tools={tool_count} available_builtin_tools={available_builtin_tools} tool_schema_tokens={tool_schema_tokens} textual_contract_tokens={textual_contract_tokens} payload_bytes={payload_bytes}"
    )
}

pub(super) fn tool_schema_tokens_for_protocol(
    protocol: crate::config::ToolProtocol,
    schemas: &[serde_json::Value],
    textual_contract_tokens: usize,
) -> usize {
    if matches!(protocol, crate::config::ToolProtocol::ApiNative) {
        crate::network::compaction::estimate_tool_schema_tokens(schemas)
    } else {
        textual_contract_tokens
    }
}

/// Choose what to write to the debug log for an outbound request: the cheap
/// structured `summary` by default, or the full serialized `payload`
/// (pretty-printed, exactly as it goes over the wire) only when
/// `verbose` (`config.debug_verbose_network_logging`) is explicitly set.
/// Kept pure/separate from the call site so both paths are unit-testable
/// without an app state, a request, or a file write.
pub(crate) fn request_debug_log_line(
    verbose: bool,
    summary: &str,
    payload: &serde_json::Value,
) -> String {
    if verbose {
        format!(
            "stream_request: Request payload: {}",
            serde_json::to_string_pretty(payload).unwrap_or_default()
        )
    } else {
        summary.to_string()
    }
}

pub(crate) async fn estimate_token_usage(
    messages: &[serde_json::Value],
    reply: &str,
) -> Option<TokenUsage> {
    estimate_token_usage_with_tool_schemas(messages, reply, &[]).await
}

pub(crate) async fn estimate_token_usage_with_tool_schemas(
    messages: &[serde_json::Value],
    reply: &str,
    tool_schemas: &[serde_json::Value],
) -> Option<TokenUsage> {
    let mut prompt_text = String::new();
    for msg in messages {
        if let Some(content) = msg.get("content") {
            if let Some(s) = content.as_str() {
                prompt_text.push_str(s);
                prompt_text.push('\n');
            } else if content.is_array() {
                if let Some(arr) = content.as_array() {
                    for item in arr {
                        if let Some(text) = item.get("text").and_then(|t| t.as_str()) {
                            prompt_text.push_str(text);
                            prompt_text.push('\n');
                        }
                    }
                }
            } else {
                prompt_text.push_str(&content.to_string());
                prompt_text.push('\n');
            }
        }
        if let Some(tool_calls) = msg.get("tool_calls") {
            prompt_text.push_str(&tool_calls.to_string());
            prompt_text.push('\n');
        }
        if let Some(tool_call_id) = msg.get("tool_call_id").and_then(|id| id.as_str()) {
            prompt_text.push_str(tool_call_id);
            prompt_text.push('\n');
        }
    }
    let schema_tokens = crate::network::compaction::estimate_tool_schema_tokens(tool_schemas);
    let prompt = count_tokens(&prompt_text).saturating_add(schema_tokens as u32);
    // Count the reply on its own. Encoding `prompt + reply` to subtract the
    // prompt again was a second full-context BPE pass on every round, and the
    // concatenation never hit the token memo.
    let completion = if reply.is_empty() {
        0
    } else {
        count_tokens(reply)
    };
    Some(TokenUsage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt.saturating_add(completion),
        cached_tokens: None,
        ..Default::default()
    })
}

pub(super) fn prompt_estimation_delta_percent(estimated: u32, observed: u64) -> Option<i64> {
    (estimated > 0).then(|| {
        (((observed as i128 - i128::from(estimated)) * 100) / i128::from(estimated)) as i64
    })
}

/// The most of a provider's own error text a row keeps (`response_summary_json`
/// is clipped to this before it reaches the store).
pub(super) const MAX_ATTEMPT_ERROR_BYTES: usize = 512;

/// What every attempt of one provider request shares.
pub(super) struct ProviderAttemptContext {
    pub(super) thread_id: String,
    pub(super) turn_id: Option<String>,
    pub(super) round: Option<i64>,
    pub(super) provider: Option<String>,
    pub(super) model: String,
    pub(super) endpoint_host: Option<String>,
    pub(super) endpoint_path: Option<String>,
    pub(super) capture_payloads: bool,
    /// The request body as it is sent, kept only when payload capture is on:
    /// otherwise a turn must not hold a second copy of it.
    pub(super) payload: Option<serde_json::Value>,
}

/// One built-in provider HTTP attempt.
///
/// Created right before a send, updated as the attempt progresses, and
/// recorded by its `Drop`: a success, a retry, a provider error and a
/// cancellation therefore write exactly one row each, and no exit can skip
/// the write. The retry paths end the attempt before backing off, so the
/// recorded latency is the attempt's own and not the wait after it.
pub(super) struct ProviderAttempt {
    row: crate::data_store::ProviderRequestRow,
    cancel_token: tokio_util::sync::CancellationToken,
    started: std::time::Instant,
    capture_payloads: bool,
    payload: Option<serde_json::Value>,
    finish_reason: Option<String>,
    error_message: Option<String>,
    /// Set when the attempt reached a clean end, so an interrupted one is
    /// classified by what was left behind instead of looking successful.
    reported_completion: bool,
}

impl ProviderAttempt {
    pub(super) fn start(
        context: &ProviderAttemptContext,
        attempt: usize,
        request_bytes: usize,
        cancel_token: &tokio_util::sync::CancellationToken,
    ) -> Self {
        Self {
            row: crate::data_store::ProviderRequestRow {
                thread_id: context.thread_id.clone(),
                turn_id: context.turn_id.clone(),
                round: context.round,
                provider: context.provider.clone(),
                model: Some(context.model.clone()),
                endpoint_host: context.endpoint_host.clone(),
                endpoint_path: context.endpoint_path.clone(),
                method: Some("POST".to_owned()),
                attempt: i64::try_from(attempt).ok(),
                started_at: now_rfc3339(),
                request_bytes: i64::try_from(request_bytes).ok(),
                ..Default::default()
            },
            cancel_token: cancel_token.clone(),
            started: std::time::Instant::now(),
            capture_payloads: context.capture_payloads,
            payload: context.payload.clone(),
            finish_reason: None,
            error_message: None,
            reported_completion: false,
        }
    }

    /// The response headers arrived, so the attempt is a response.
    pub(super) fn headers(&mut self, status: u16) {
        self.row.headers_at = Some(now_rfc3339());
        self.row.status_code = Some(i64::from(status));
    }

    /// How much of the stream was read so far. Called as the stream is read
    /// so a timeout or a cancellation still reports its progress.
    pub(super) fn progress(&mut self, events: usize, bytes: usize) {
        self.row.stream_event_count = i64::try_from(events).ok();
        self.row.response_bytes = i64::try_from(bytes).ok();
    }

    pub(super) fn usage(&mut self, input: u64, output: u64, cached: Option<u64>) {
        self.row.input_tokens = i64::try_from(input).ok();
        self.row.output_tokens = i64::try_from(output).ok();
        self.row.cached_tokens = cached.and_then(|cached| i64::try_from(cached).ok());
    }

    /// The exit that knows why: `timeout`, `connect`, `stream`.
    ///
    /// The kind is a fixed label, never the provider's text.
    pub(super) fn fail(&mut self, kind: &str) {
        if self.row.error_kind.is_none() {
            self.row.error_kind = Some(kind.to_owned());
        }
    }

    pub(super) fn provider_message(&mut self, message: &str) {
        let lower = message.to_ascii_lowercase();
        let kind =
            if lower.contains("insufficient_balance") || lower.contains("insufficient balance") {
                Some("insufficient_balance")
            } else if lower.contains("rate_limit")
                || lower.contains("rate limit")
                || self.row.status_code == Some(429)
            {
                Some("rate_limit")
            } else {
                None
            };
        if let Some(kind) = kind {
            self.fail(kind);
        }
        self.error_message = Some(message.to_owned());
    }

    /// The stream reached its end, so the attempt itself succeeded.
    pub(super) fn completed(&mut self, finish_reason: Option<String>) {
        self.reported_completion = true;
        self.finish_reason = finish_reason;
        self.row.error_kind = None;
    }

    /// The short kind of the attempt: what its exit said, else cancelled, a
    /// non-2xx status, a stream that stopped early, or a send that never
    /// reached the provider. `None` is a row that ended cleanly.
    pub(super) fn derived_error_kind(&self) -> Option<String> {
        if self.reported_completion {
            return None;
        }
        if let Some(kind) = &self.row.error_kind {
            return Some(kind.clone());
        }
        if self.cancel_token.is_cancelled() {
            return Some("cancelled".to_owned());
        }
        match self.row.status_code {
            Some(code) if !(200..300).contains(&code) => Some(format!("http_{code}")),
            Some(_) => Some("stream".to_owned()),
            None => Some("connect".to_owned()),
        }
    }
}

impl Drop for ProviderAttempt {
    fn drop(&mut self) {
        let finished_at = now_rfc3339();
        let latency_ms = i64::try_from(self.started.elapsed().as_millis()).unwrap_or(i64::MAX);
        let error_kind = self.derived_error_kind();
        let mut row = std::mem::take(&mut self.row);
        row.finished_at = Some(finished_at);
        row.latency_ms = Some(latency_ms);
        row.error_kind = error_kind;
        if self.capture_payloads {
            if let Some(payload) = self.payload.as_ref() {
                let (prepared, clipped) = crate::data_store::redact::prepare_payload(
                    payload,
                    crate::data_store::MAX_PROVIDER_PAYLOAD_BYTES,
                );
                row.request_payload_json = Some(prepared);
                row.payload_truncated |= clipped;
            }
            let (summary, clipped) = attempt_summary_json(
                &row,
                self.finish_reason.take(),
                self.error_message.as_deref(),
            );
            row.response_summary_json = Some(summary);
            row.payload_truncated |= clipped;
        }
        record_provider_attempt(row);
    }
}

/// Records one attempt off the turn's thread: opening the store, migrating it
/// and inserting must not stall a stream. Outside a runtime (a unit test or a
/// one-shot CLI path) it writes in place.
fn record_provider_attempt(row: crate::data_store::ProviderRequestRow) {
    let Some(path) = crate::data_store::data_path() else {
        return;
    };
    let write = move || {
        if let Err(error) = crate::data_store::record_provider_request_at(&path, &row) {
            crate::dbg_log!(
                "data store: provider request of {} not recorded: {error}",
                row.thread_id
            );
        }
    };
    match tokio::runtime::Handle::try_current() {
        Ok(handle) => {
            let _ = handle.spawn_blocking(write);
        }
        Err(_) => write(),
    }
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// The host and path of an endpoint, with the query and fragment dropped: a
/// gateway key or a signed URL can carry a credential there.
pub(super) fn endpoint_parts(url: &str) -> (Option<String>, Option<String>) {
    match reqwest::Url::parse(url) {
        Ok(parsed) => (
            parsed.host_str().map(str::to_owned),
            Some(parsed.path().to_owned()),
        ),
        Err(_) => (None, None),
    }
}

/// The provider a row names: the stored credential's provider
/// (`openai`, `claude`, `github-copilot`), else the profile's engine, else the
/// profile's own name.
pub(super) fn provider_label(profile: Option<&crate::config::ModelProfile>) -> Option<String> {
    let profile = profile?;
    profile
        .credential
        .as_ref()
        .map(|credential| credential.provider.clone())
        .or_else(|| {
            profile
                .engine
                .clone()
                .filter(|engine| !engine.trim().is_empty())
        })
        .or_else(|| Some(profile.name.clone()).filter(|name| !name.trim().is_empty()))
}

/// A small summary of what an attempt's response was: its status, the finish
/// reason of a stream that ended, how many events it carried, and — clipped
/// and with any bearer token removed — the provider's own error message.
///
/// Never the body: a successful SSE stream is megabytes of model output, and
/// an error body can echo the request. The second value says the error text
/// was clipped.
pub(super) fn attempt_summary_json(
    row: &crate::data_store::ProviderRequestRow,
    finish_reason: Option<String>,
    error_message: Option<&str>,
) -> (String, bool) {
    let mut summary = serde_json::Map::new();
    if let Some(code) = row.status_code {
        summary.insert("status".to_owned(), serde_json::json!(code));
    }
    if let Some(reason) = finish_reason.filter(|reason| !reason.trim().is_empty()) {
        summary.insert("finish_reason".to_owned(), serde_json::json!(reason));
    }
    if let Some(events) = row.stream_event_count {
        summary.insert("events".to_owned(), serde_json::json!(events));
    }
    let mut clipped = false;
    if let Some(message) = error_message.map(str::trim).filter(|text| !text.is_empty()) {
        let redacted = crate::data_store::redact::redact_bearer(message);
        let end = redacted.floor_char_boundary(redacted.len().min(MAX_ATTEMPT_ERROR_BYTES));
        clipped = end < redacted.len();
        summary.insert("error".to_owned(), serde_json::json!(&redacted[..end]));
    }
    (serde_json::Value::Object(summary).to_string(), clipped)
}
