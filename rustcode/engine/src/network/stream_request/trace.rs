//! Sanitized, bounded provider stream traces for verbose network diagnostics.

use super::cache_usage_metrics;

pub(super) const MAX_PROVIDER_TRACE_EVENTS: usize = 256;
pub(super) const MAX_PROVIDER_TRACE_BYTES: usize = 64 * 1024;
const PROVIDER_TRACE_METADATA_RESERVE: usize = 4096;
const MAX_PROVIDER_TRACE_CHOICES_PER_EVENT: usize = 8;
const MAX_PROVIDER_TRACE_TOOL_CALLS_PER_CHOICE: usize = 64;

fn structural_string(value: Option<&str>) -> serde_json::Value {
    let Some(value) = value else {
        return serde_json::json!({"present": false});
    };
    // A short non-reversible fingerprint lets a bug report show whether two
    // deltas carried the same opaque ID/name without copying provider data.
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in value.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    serde_json::json!({
        "present": true,
        "bytes": value.len(),
        "fingerprint": format!("{hash:016x}"),
    })
}

fn safe_finish_reason(value: Option<&str>) -> Option<&'static str> {
    match value {
        None => None,
        Some("stop") => Some("stop"),
        Some("length") => Some("length"),
        Some("tool_calls") => Some("tool_calls"),
        Some("function_call") => Some("function_call"),
        Some("content_filter") => Some("content_filter"),
        Some(_) => Some("other"),
    }
}

/// Convert one provider event into metadata suitable for a bug report. This
/// intentionally never copies content, prompts, headers, or argument values.
fn sanitized_provider_stream_event(
    line_bytes: usize,
    value: &serde_json::Value,
) -> serde_json::Value {
    let choices = value
        .get("choices")
        .and_then(|choices| choices.as_array())
        .map(|choices| {
            choices
                .iter()
                .take(MAX_PROVIDER_TRACE_CHOICES_PER_EVENT)
                .map(|choice| {
                    let delta = choice.get("delta");
                    let tool_calls = delta
                        .and_then(|delta| delta.get("tool_calls"))
                        .and_then(|tool_calls| tool_calls.as_array())
                        .map(|tool_calls| {
                            tool_calls
                                .iter()
                                .take(MAX_PROVIDER_TRACE_TOOL_CALLS_PER_CHOICE)
                                .map(|tool_call| {
                                    let function = tool_call.get("function");
                                    let arguments = function
                                        .and_then(|function| function.get("arguments"))
                                        .and_then(|arguments| arguments.as_str());
                                    serde_json::json!({
                                        "index": tool_call.get("index").and_then(|index| index.as_u64()),
                                        "id": structural_string(tool_call.get("id").and_then(|id| id.as_str())),
                                        "name": structural_string(function.and_then(|function| function.get("name")).and_then(|name| name.as_str())),
                                        "arguments_bytes": arguments.map_or(0, str::len),
                                    })
                                })
                                .collect::<Vec<_>>()
                        })
                        .unwrap_or_default();
                    serde_json::json!({
                        "finish_reason": safe_finish_reason(choice.get("finish_reason").and_then(|reason| reason.as_str())),
                        "content_bytes": delta
                            .and_then(|delta| delta.get("content").or_else(|| delta.get("text")))
                            .and_then(|content| content.as_str())
                            .map_or(0, str::len),
                        "reasoning_bytes": delta
                            .and_then(|delta| delta.get("reasoning").or_else(|| delta.get("reasoning_content")).or_else(|| delta.get("thought")).or_else(|| delta.get("thinking")))
                            .and_then(|reasoning| reasoning.as_str())
                            .map_or(0, str::len),
                        "tool_calls": tool_calls,
                    })
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let usage = value.get("usage").and_then(|usage| {
        let number = |name| usage.get(name).and_then(|value| value.as_u64());
        if number("prompt_tokens").is_some()
            || number("completion_tokens").is_some()
            || number("total_tokens").is_some()
        {
            Some(serde_json::json!({
                "prompt_tokens": number("prompt_tokens"),
                "completion_tokens": number("completion_tokens"),
                "total_tokens": number("total_tokens"),
                "cached_tokens": cache_usage_metrics(usage).0,
                "cache_write_tokens": cache_usage_metrics(usage).1,
                "cache_discount": cache_usage_metrics(usage).2,
            }))
        } else {
            None
        }
    });
    serde_json::json!({
        "bytes": line_bytes,
        "choices": choices,
        "usage": usage,
    })
}

pub(super) struct ProviderStreamTrace {
    enabled: bool,
    session_id: String,
    model: String,
    assistant_turn: usize,
    events: Vec<serde_json::Value>,
    event_bytes: usize,
    dropped_events: usize,
    finish_reason: Option<&'static str>,
    response_status: Option<u16>,
}

impl ProviderStreamTrace {
    pub(super) fn new(enabled: bool, session_id: &str, model: &str, assistant_turn: usize) -> Self {
        Self {
            enabled,
            session_id: session_id.chars().take(128).collect(),
            model: model.chars().take(128).collect(),
            assistant_turn,
            events: Vec::new(),
            event_bytes: 0,
            dropped_events: 0,
            finish_reason: None,
            response_status: None,
        }
    }

    pub(super) fn response_headers(&mut self, status: u16) {
        self.response_status = Some(status);
    }

    pub(super) fn record(&mut self, line_bytes: usize, value: &serde_json::Value) {
        if !self.enabled {
            return;
        }
        let mut event = sanitized_provider_stream_event(line_bytes, value);
        event["sequence"] = serde_json::json!(self.events.len() + self.dropped_events + 1);
        if self.events.len() >= MAX_PROVIDER_TRACE_EVENTS {
            self.dropped_events += 1;
            return;
        }
        let event_bytes = serde_json::to_vec(&event).map_or(0, |bytes| bytes.len());
        if self.event_bytes.saturating_add(event_bytes)
            > MAX_PROVIDER_TRACE_BYTES.saturating_sub(PROVIDER_TRACE_METADATA_RESERVE)
        {
            self.dropped_events += 1;
            return;
        }
        self.event_bytes = self.event_bytes.saturating_add(event_bytes);
        if let Some(reason) = event["choices"].as_array().and_then(|choices| {
            choices
                .iter()
                .find_map(|choice| choice["finish_reason"].as_str())
        }) {
            self.finish_reason = Some(match reason {
                "stop" => "stop",
                "length" => "length",
                "tool_calls" => "tool_calls",
                "function_call" => "function_call",
                "content_filter" => "content_filter",
                _ => "other",
            });
        }
        self.events.push(event);
    }

    pub(super) fn record_malformed(&mut self, line_bytes: usize) {
        if !self.enabled {
            return;
        }
        let mut event = sanitized_provider_stream_event(line_bytes, &serde_json::json!({}));
        event["sequence"] = serde_json::json!(self.events.len() + self.dropped_events + 1);
        event["malformed_json"] = serde_json::json!(true);
        let event_bytes = serde_json::to_vec(&event).map_or(0, |bytes| bytes.len());
        if self.events.len() >= MAX_PROVIDER_TRACE_EVENTS
            || self.event_bytes.saturating_add(event_bytes)
                > MAX_PROVIDER_TRACE_BYTES.saturating_sub(PROVIDER_TRACE_METADATA_RESERVE)
        {
            self.dropped_events += 1;
            return;
        }
        self.event_bytes = self.event_bytes.saturating_add(event_bytes);
        self.events.push(event);
    }

    #[cfg(test)]
    pub(super) fn summary(&self) -> serde_json::Value {
        serde_json::json!({
            "session_id": self.session_id,
            "model": self.model,
            "assistant_turn": self.assistant_turn,
            "response_status": self.response_status,
            "finish_reason": self.finish_reason,
            "events": self.events,
            "event_count": self.events.len(),
            "dropped_events": self.dropped_events,
            "trace_bytes": self.event_bytes,
        })
    }
}

impl Drop for ProviderStreamTrace {
    fn drop(&mut self) {
        if self.enabled {
            crate::logger::operational_event(
                "provider.stream_trace",
                serde_json::json!({
                    "session_id": self.session_id,
                    "model": self.model,
                    "assistant_turn": self.assistant_turn,
                    "response_status": self.response_status,
                    "finish_reason": self.finish_reason,
                    "events": self.events,
                    "event_count": self.events.len(),
                    "dropped_events": self.dropped_events,
                    "trace_bytes": self.event_bytes,
                    "max_events": MAX_PROVIDER_TRACE_EVENTS,
                    "max_bytes": MAX_PROVIDER_TRACE_BYTES,
                }),
            );
        }
    }
}
