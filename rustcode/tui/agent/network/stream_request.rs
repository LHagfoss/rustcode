use crate::app::{AppState, TokenUsage};
use futures_util::StreamExt;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::Mutex;
use tokio_util::io::StreamReader;

use super::lifecycle::{StreamFailure, StreamFailureKind, StreamTermination};
use super::retry;
use super::stream::{NativeToolCallCheckpoint, StreamBuffer};
use super::{align_alternating_messages, count_tokens, parse_sse_line};
use crate::network::CONTEXT_PREFLIGHT_STOP_PREFIX;

const RESPONSE_BODY_DECODE_ERROR: &str = "error decoding response body";

/// Tracks streamed tool-fence markers, including markers split across chunks.
#[cfg(test)]
#[derive(Default)]
struct ToolFenceCounter {
    seen: usize,
    tail: String,
}

#[cfg(test)]
impl ToolFenceCounter {
    const MARKER: &'static str = "```tool";

    fn push(&mut self, chunk: &str) -> usize {
        if chunk.is_empty() {
            return self.seen;
        }
        let mut window = std::mem::take(&mut self.tail);
        window.push_str(chunk);
        self.seen += window.matches(Self::MARKER).count();
        let carry = Self::MARKER.len() - 1;
        let mut kept: Vec<char> = window.chars().rev().take(carry).collect();
        kept.reverse();
        self.tail = kept.into_iter().collect();
        self.seen
    }
}

#[cfg(test)]
#[path = "stream_request_fence_counter_tests.rs"]
mod fence_counter_tests;

fn apply_profile_generation_options(
    payload: &mut serde_json::Value,
    profile: Option<&crate::config::ModelProfile>,
    thinking_mode: ThinkingMode,
) {
    let has_thinking_control = profile.is_some_and(|p| p.enable_thinking.is_some());
    let has_chat_template_controls =
        profile.is_some_and(|p| p.enable_thinking.is_some() || p.preserve_thinking.is_some());

    if thinking_mode == ThinkingMode::Disabled
        || profile.is_some_and(|p| p.enable_thinking == Some(false))
    {
        if has_thinking_control {
            payload["enable_thinking"] = serde_json::json!(false);
        }
        if has_chat_template_controls {
            payload["chat_template_kwargs"]["enable_thinking"] = serde_json::json!(false);
        }
        return;
    }
    if thinking_mode == ThinkingMode::BoundedRecovery {
        if has_thinking_control {
            payload["enable_thinking"] = serde_json::json!(false);
        }
        if has_chat_template_controls {
            payload["chat_template_kwargs"]["enable_thinking"] = serde_json::json!(false);
        }
        return;
    }
    if let Some(enable_thinking) = profile.and_then(|p| p.enable_thinking) {
        payload["enable_thinking"] = serde_json::json!(enable_thinking);
        if has_chat_template_controls {
            payload["chat_template_kwargs"]["enable_thinking"] = serde_json::json!(enable_thinking);
        }
    }
    if let Some(effort) = profile
        .filter(|p| p.supports_reasoning_effort_wire())
        .and_then(|p| p.reasoning_effort.as_ref())
    {
        payload["reasoning_effort"] = serde_json::json!(effort);
    }
    if let Some(thinking_budget) = profile
        .filter(|p| p.supports_thinking_budget_wire())
        .and_then(|p| p.thinking_budget)
    {
        payload["thinking_budget"] = serde_json::json!(thinking_budget);
    }
}

/// Attach auth headers to an outgoing provider request. `X-Api-Key` is
/// strictly opt-in (`send_x_api_key = true` on the profile): gateways such as
/// Splash reject any request carrying it alongside `Authorization`, even when
/// the key itself is valid.
pub(crate) fn apply_api_key_headers(
    req: reqwest::RequestBuilder,
    key: &str,
    send_x_api_key: bool,
) -> reqwest::RequestBuilder {
    let req = req.header("Authorization", format!("Bearer {key}"));
    if send_x_api_key {
        req.header("X-Api-Key", key)
    } else {
        req
    }
}

/// Send `frequency_penalty` only when the profile sets it. The historical
/// injected 0.3 default is rejected by backends such as Splash as an
/// unsupported output transformation.
pub(crate) fn apply_frequency_penalty(
    payload: &mut serde_json::Value,
    profile: Option<&crate::config::ModelProfile>,
    url: &str,
) {
    if !url.contains("generativelanguage.googleapis.com")
        && let Some(penalty) = profile.and_then(|p| p.frequency_penalty)
    {
        payload["frequency_penalty"] = serde_json::json!(penalty);
    }
}

fn apply_profile_sampling_options(
    payload: &mut serde_json::Value,
    profile: Option<&crate::config::ModelProfile>,
) {
    let has_chat_template_controls =
        profile.is_some_and(|p| p.enable_thinking.is_some() || p.preserve_thinking.is_some());

    if let Some(temperature) = profile.and_then(|p| p.temperature) {
        payload["temperature"] = serde_json::json!(temperature);
    }
    if let Some(top_p) = profile.and_then(|p| p.top_p) {
        payload["top_p"] = serde_json::json!(top_p);
    }
    if let Some(top_k) = profile.and_then(|p| p.top_k) {
        payload["top_k"] = serde_json::json!(top_k);
    }
    if let Some(presence_penalty) = profile.and_then(|p| p.presence_penalty) {
        payload["presence_penalty"] = serde_json::json!(presence_penalty);
    }
    if let Some(force_sampling) = profile.and_then(|p| p.force_sampling) {
        payload["force_sampling"] = serde_json::json!(force_sampling);
    }
    if has_chat_template_controls
        && let Some(preserve_thinking) = profile.and_then(|p| p.preserve_thinking)
    {
        payload["chat_template_kwargs"]["preserve_thinking"] = serde_json::json!(preserve_thinking);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThinkingMode {
    Normal,
    BoundedRecovery,
    Disabled,
}

fn apply_api_native_tools(
    payload: &mut serde_json::Value,
    schema: Vec<serde_json::Value>,
    allow_tools: bool,
) {
    if allow_tools && !schema.is_empty() {
        payload["tools"] = serde_json::Value::Array(schema);
        payload["tool_choice"] = serde_json::json!("auto");
    }
}

/// Allow providers to return parallel native tool calls. RustCode's
/// scheduler remains the authoritative safety boundary: it executes every
/// valid read-only call, runs at most one workspace mutation per round
/// (more only for explicitly trusted batching profiles), and isolates
/// control-plane calls. Some gateways ignore this hint.
fn apply_provider_parallel_tool_call_policy(
    payload: &mut serde_json::Value,
    api_protocol: crate::config::ApiProtocol,
    allow_tools: bool,
) {
    if allow_tools
        && matches!(
            api_protocol,
            crate::config::ApiProtocol::ChatCompletions | crate::config::ApiProtocol::Responses
        )
        && payload
            .get("tools")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|tools| !tools.is_empty())
    {
        payload["parallel_tool_calls"] = serde_json::json!(true);
    }
}

fn is_parallel_tool_calls_rejection(status: u16, body: &str) -> bool {
    if !matches!(status, 400 | 422) {
        return false;
    }
    let body = body.to_ascii_lowercase();
    let mentions_field =
        body.contains("parallel_tool_calls") || body.contains("parallel tool calls");
    mentions_field
        && [
            "invalid",
            "unknown",
            "unsupported",
            "unrecognized",
            "unexpected",
            "not allowed",
            "not support",
        ]
        .iter()
        .any(|marker| body.contains(marker))
}

fn is_openrouter_endpoint(url: &str) -> bool {
    let authority = url
        .split_once("://")
        .map_or(url, |(_, rest)| rest)
        .split('/')
        .next()
        .unwrap_or_default();
    let host = authority
        .rsplit('@')
        .next()
        .unwrap_or(authority)
        .split(':')
        .next()
        .unwrap_or_default();
    host.eq_ignore_ascii_case("openrouter.ai") || host.ends_with(".openrouter.ai")
}

fn bounded_openrouter_session_id(session_id: Option<&str>) -> Option<String> {
    let session_id = session_id?.trim();
    (!session_id.is_empty()).then(|| session_id.chars().take(256).collect())
}

fn apply_openrouter_session_affinity(
    payload: &mut serde_json::Value,
    url: &str,
    session_id: Option<&str>,
) {
    if is_openrouter_endpoint(url)
        && let Some(session_id) = bounded_openrouter_session_id(session_id)
    {
        payload["session_id"] = serde_json::json!(session_id);
    }
}

fn cache_usage_metrics(usage: &serde_json::Value) -> (Option<u32>, Option<u32>, Option<f64>) {
    let input_details = usage
        .get("prompt_tokens_details")
        .or_else(|| usage.get("input_tokens_details"));
    let cached_tokens = input_details
        .and_then(|details| details.get("cached_tokens"))
        .and_then(serde_json::Value::as_u64)
        .or_else(|| {
            input_details
                .and_then(|details| details.get("cache_read_input_tokens"))
                .and_then(serde_json::Value::as_u64)
        })
        .or_else(|| {
            usage
                .get("cached_tokens")
                .and_then(serde_json::Value::as_u64)
        })
        .or_else(|| {
            usage
                .get("cache_read_input_tokens")
                .and_then(serde_json::Value::as_u64)
        })
        .map(|value| value as u32);
    let cache_write_tokens = input_details
        .and_then(|details| details.get("cache_write_tokens"))
        .and_then(serde_json::Value::as_u64)
        .or_else(|| {
            input_details
                .and_then(|details| details.get("cache_creation_input_tokens"))
                .and_then(serde_json::Value::as_u64)
        })
        .or_else(|| {
            usage
                .get("cache_write_tokens")
                .and_then(serde_json::Value::as_u64)
        })
        .or_else(|| {
            usage
                .get("cache_creation_input_tokens")
                .and_then(serde_json::Value::as_u64)
        })
        .map(|value| value as u32);
    let cache_discount = usage
        .get("cache_discount")
        .and_then(serde_json::Value::as_f64);
    (cached_tokens, cache_write_tokens, cache_discount)
}

fn provider_cache_observation(
    openrouter: bool,
    affinity_requested: bool,
    cached_tokens: Option<u32>,
    cache_write_tokens: Option<u32>,
) -> (&'static str, &'static str) {
    if openrouter && !affinity_requested {
        return ("not_requested", "openrouter_session_affinity_unavailable");
    }
    if cached_tokens.is_some_and(|tokens| tokens > 0) {
        return ("hit", "provider_reported_cached_tokens");
    }
    if cache_write_tokens.is_some_and(|tokens| tokens > 0) {
        return ("write", "provider_reported_cache_write_without_read");
    }
    if cached_tokens == Some(0) || cache_write_tokens == Some(0) {
        return ("miss", "provider_reported_zero_cache_tokens");
    }
    ("unknown", "provider_did_not_report_cache_tokens")
}

/// Convert the internal Chat Completions-shaped history into the stateless
/// input-item form accepted by the OpenAI Responses API.
fn responses_input_from_messages(messages: &[serde_json::Value]) -> Vec<serde_json::Value> {
    let mut input = Vec::new();
    let mut open_calls: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut buffered: Vec<serde_json::Value> = Vec::new();

    for message in messages {
        let role = message
            .get("role")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("user");

        if role == "tool" {
            if let Some(call_id) = message
                .get("tool_call_id")
                .and_then(serde_json::Value::as_str)
            {
                let output = response_message_text(message.get("content"));
                input.push(serde_json::json!({
                    "type": "function_call_output",
                    "call_id": call_id,
                    "output": output,
                }));
                open_calls.remove(call_id);
                if open_calls.is_empty() {
                    input.append(&mut buffered);
                }
            }
            continue;
        }

        if role == "assistant"
            && let Some(tool_calls) = message.get("tool_calls").and_then(|v| v.as_array())
        {
            let text = response_message_text(message.get("content"));
            if !text.is_empty() {
                input.push(serde_json::json!({
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text}],
                }));
            }

            for tool_call in tool_calls {
                let Some(function) = tool_call.get("function") else {
                    continue;
                };
                let Some(name) = function.get("name").and_then(|v| v.as_str()) else {
                    continue;
                };
                let call_id = tool_call
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("call_unknown");
                let arguments = function
                    .get("arguments")
                    .and_then(|v| v.as_str())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        function
                            .get("arguments")
                            .map_or_else(|| "{}".to_owned(), serde_json::Value::to_string)
                    });
                open_calls.insert(call_id.to_owned());
                input.push(serde_json::json!({
                    "type": "function_call",
                    "call_id": call_id,
                    "name": name,
                    "arguments": arguments,
                }));
            }

            continue;
        }

        let text = response_message_text(message.get("content"));
        let images = if role == "user" {
            responses_image_parts(message.get("content"))
        } else {
            Vec::new()
        };
        if !text.is_empty() || !images.is_empty() {
            let content_type = if role == "assistant" {
                "output_text"
            } else {
                "input_text"
            };
            let mut content = Vec::new();
            if !text.is_empty() {
                content.push(serde_json::json!({"type": content_type, "text": text}));
            }
            content.extend(images);
            let item = serde_json::json!({
                "role": role,
                "content": content,
            });
            if open_calls.is_empty() {
                input.push(item);
            } else {
                buffered.push(item);
            }
        }
    }
    input.append(&mut buffered);

    input
}

/// The image parts of a multi-part message, in the Responses dialect. Taking
/// only the text of a message used to drop every attached image before the
/// request was written, so a vision model was asked about a picture it never
/// received.
fn responses_image_parts(content: Option<&serde_json::Value>) -> Vec<serde_json::Value> {
    content
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|part| {
            let kind = part.get("type").and_then(serde_json::Value::as_str)?;
            if !matches!(kind, "image_url" | "input_image") {
                return None;
            }
            let url = part
                .pointer("/image_url/url")
                .or_else(|| part.get("image_url"))
                .and_then(serde_json::Value::as_str)?;
            Some(serde_json::json!({"type": "input_image", "image_url": url}))
        })
        .collect()
}

/// ChatGPT plan requests reject Responses system-message items. Developer
/// messages carry the same local instructions while preserving their position
/// and content in the complete stateless history.
fn chatgpt_plan_input_from_messages(messages: &[serde_json::Value]) -> Vec<serde_json::Value> {
    responses_input_from_messages(messages)
        .into_iter()
        .map(|mut item| {
            if item.get("role").and_then(serde_json::Value::as_str) == Some("system") {
                item["role"] = serde_json::json!("developer");
            }
            item
        })
        .collect()
}

fn chatgpt_plan_additional_tools(schemas: &[serde_json::Value]) -> Option<serde_json::Value> {
    let tools = responses_tool_schemas(schemas);
    (!tools.is_empty()).then(|| {
        serde_json::json!({
            "type": "additional_tools",
            "role": "developer",
            "tools": tools,
        })
    })
}

fn response_message_text(content: Option<&serde_json::Value>) -> String {
    let Some(content) = content else {
        return String::new();
    };
    if let Some(text) = content.as_str() {
        return text.to_owned();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|item| {
            item.get("text")
                .and_then(|text| text.as_str())
                .or_else(|| item.get("content").and_then(|text| text.as_str()))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn responses_tool_schemas(schemas: &[serde_json::Value]) -> Vec<serde_json::Value> {
    schemas
        .iter()
        .filter_map(|schema| {
            let function = schema.get("function")?;
            let name = function.get("name")?.as_str()?;
            let mut response_schema = serde_json::json!({
                "type": "function",
                "name": name,
                "description": function.get("description").cloned().unwrap_or(serde_json::Value::Null),
                "parameters": function.get("parameters").cloned().unwrap_or_else(|| serde_json::json!({
                    "type": "object",
                    "properties": {},
                })),
            });
            if let Some(strict) = function.get("strict") {
                response_schema["strict"] = strict.clone();
            }
            Some(response_schema)
        })
        .collect()
}

fn apply_responses_generation_options(
    payload: &mut serde_json::Value,
    profile: Option<&crate::config::ModelProfile>,
    thinking_mode: ThinkingMode,
) {
    if thinking_mode != ThinkingMode::Normal {
        return;
    }
    if let Some(effort) = profile
        .filter(|p| p.supports_reasoning_effort_wire())
        .and_then(|p| p.reasoning_effort.as_ref())
    {
        payload["reasoning"] = serde_json::json!({"effort": effort});
    }
}

fn apply_responses_sampling_options(
    payload: &mut serde_json::Value,
    profile: Option<&crate::config::ModelProfile>,
) {
    if let Some(temperature) = profile.and_then(|p| p.temperature) {
        payload["temperature"] = serde_json::json!(temperature);
    }
    if let Some(top_p) = profile.and_then(|p| p.top_p) {
        payload["top_p"] = serde_json::json!(top_p);
    }
}

fn is_chatgpt_credential(profile: Option<&crate::config::ModelProfile>) -> bool {
    profile
        .and_then(|profile| profile.credential.as_ref())
        .is_some_and(crate::provider_auth::CredentialRef::is_chatgpt)
}

fn chatgpt_endpoint_is_supported(profile: &crate::config::ModelProfile) -> bool {
    profile.resolved_api_protocol() == crate::config::ApiProtocol::Responses
        && profile.endpoint_url() == "https://api.openai.com/v1/responses"
}

pub(crate) fn select_request_profile(
    profiles: &[crate::config::ModelProfile],
    selected_name: &str,
    url: &str,
    model: &str,
) -> Result<Option<crate::config::ModelProfile>, String> {
    let matches = profiles
        .iter()
        .filter(|profile| profile.matches_request(url, model))
        .collect::<Vec<_>>();
    if let Some(selected) = matches.iter().find(|profile| profile.name == selected_name) {
        return Ok(Some((*selected).clone()));
    }
    if matches.len() > 1 && matches.iter().any(|profile| profile.credential.is_some()) {
        return Err(format!(
            "multiple credential-bearing model profiles match {model} at {url}; select the intended profile with /model <profile> before sending"
        ));
    }
    Ok(matches.first().map(|profile| (*profile).clone()))
}

/// Fingerprint and size of each leading unit of a request, in the order a
/// provider reads them for prefix caching: the tool schemas, then every input
/// item or message.
fn request_prefix_units(payload: &serde_json::Value) -> Vec<(u64, usize, String)> {
    use std::hash::{Hash, Hasher};
    let unit = |kind: String, value: &serde_json::Value| {
        let text = value.to_string();
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        text.hash(&mut hasher);
        (hasher.finish(), text.len(), kind)
    };
    let mut units = Vec::new();
    if let Some(tools) = payload.get("tools") {
        units.push(unit("tools".to_owned(), tools));
    }
    let items = payload
        .get("input")
        .or_else(|| payload.get("messages"))
        .and_then(serde_json::Value::as_array);
    for item in items.into_iter().flatten() {
        let kind = item
            .get("type")
            .or_else(|| item.get("role"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("item");
        units.push(unit(kind.to_owned(), item));
    }
    units
}

/// Compare a request with the previous one sent for the same session and
/// report how far they agree from the start. A provider can only serve the
/// shared part from its prompt cache, so `shared_bytes` against the cached
/// tokens it reports shows whether a miss comes from the request changing or
/// from the provider. Only sizes, kinds and positions are recorded.
fn request_prefix_report(session_id: &str, payload: &serde_json::Value) -> serde_json::Value {
    static PREVIOUS: std::sync::LazyLock<
        std::sync::Mutex<std::collections::HashMap<String, Vec<(u64, usize, String)>>>,
    > = std::sync::LazyLock::new(Default::default);
    const TRACKED_SESSIONS: usize = 16;

    let units = request_prefix_units(payload);
    let mut tracked = PREVIOUS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if tracked.len() >= TRACKED_SESSIONS && !tracked.contains_key(session_id) {
        tracked.clear();
    }
    let previous = tracked.insert(session_id.to_owned(), units.clone());
    drop(tracked);
    request_prefix_comparison(previous.as_deref(), &units)
}

fn request_prefix_comparison(
    previous: Option<&[(u64, usize, String)]>,
    units: &[(u64, usize, String)],
) -> serde_json::Value {
    let bytes = |units: &[(u64, usize, String)]| units.iter().map(|unit| unit.1).sum::<usize>();
    let Some(previous) = previous else {
        return serde_json::json!({"units": units.len(), "bytes": bytes(units), "previous_units": null});
    };
    let shared = previous
        .iter()
        .zip(units)
        .take_while(|(before, now)| before.0 == now.0)
        .count();
    serde_json::json!({
        "units": units.len(),
        "bytes": bytes(units),
        "previous_units": previous.len(),
        "previous_bytes": bytes(previous),
        "shared_units": shared,
        "shared_bytes": bytes(&units[..shared]),
        "first_changed": previous.get(shared).map(|before| serde_json::json!({
            "index": shared,
            "previous_kind": before.2,
            "previous_bytes": before.1,
            "kind": units.get(shared).map(|now| now.2.as_str()),
            "bytes": units.get(shared).map(|now| now.1),
        })),
    })
}

fn chatgpt_stream_payload(
    model: &str,
    messages: &[serde_json::Value],
    native_tool_schemas: &[serde_json::Value],
    profile: Option<&crate::config::ModelProfile>,
    thinking_mode: ThinkingMode,
) -> serde_json::Value {
    let mut input = chatgpt_plan_input_from_messages(messages);
    if let Some(tools) = chatgpt_plan_additional_tools(native_tool_schemas) {
        let insert_at = input
            .iter()
            .take_while(|item| {
                item.get("role").and_then(serde_json::Value::as_str) == Some("developer")
            })
            .count();
        input.insert(insert_at, tools);
    }
    let mut payload = serde_json::json!({
        "model": model,
        "stream": true,
        "store": false,
        "input": input,
    });
    apply_responses_generation_options(&mut payload, profile, thinking_mode);
    payload
}

fn responses_usage(value: &serde_json::Value) -> Option<serde_json::Value> {
    let usage = value
        .get("response")
        .and_then(|response| response.get("usage"))?;
    let prompt = usage.get("input_tokens").and_then(|v| v.as_u64())?;
    let completion = usage.get("output_tokens").and_then(|v| v.as_u64())?;
    let total = usage
        .get("total_tokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(prompt.saturating_add(completion));
    let mut normalized = serde_json::json!({
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": total,
    });
    let (cached, cache_write, cache_discount) = cache_usage_metrics(usage);
    if cached.is_some() || cache_write.is_some() {
        normalized["prompt_tokens_details"] = serde_json::json!({
            "cached_tokens": cached,
            "cache_write_tokens": cache_write,
        });
    }
    if let Some(cache_discount) = cache_discount {
        normalized["cache_discount"] = serde_json::json!(cache_discount);
    }
    if let Some(reasoning) = usage
        .get("output_tokens_details")
        .and_then(|details| details.get("reasoning_tokens"))
        .and_then(|v| v.as_u64())
    {
        normalized["completion_tokens_details"] =
            serde_json::json!({"reasoning_tokens": reasoning});
    }
    Some(normalized)
}

/// Normalize Responses stream events to the small internal shape consumed by
/// the existing stream/tool/reasoning state machine.
fn normalize_responses_event(
    value: &serde_json::Value,
    response_call_ids: &mut HashMap<String, String>,
    response_argument_deltas: &mut HashSet<usize>,
) -> Option<serde_json::Value> {
    let event_type = value.get("type").and_then(|v| v.as_str())?;
    let delta = value.get("delta").and_then(|v| v.as_str());
    match event_type {
        "response.output_text.delta" => {
            delta.map(|delta| serde_json::json!({"choices": [{"delta": {"content": delta}}]}))
        }
        "response.reasoning_text.delta" | "response.reasoning_summary_text.delta" => {
            delta.map(|delta| serde_json::json!({"choices": [{"delta": {"reasoning": delta}}]}))
        }
        "response.output_item.added" => {
            let item = value.get("item")?;
            if item.get("type").and_then(|v| v.as_str()) != Some("function_call") {
                return None;
            }
            let item_id = item.get("id").and_then(|v| v.as_str()).unwrap_or_default();
            let call_id = item
                .get("call_id")
                .and_then(|v| v.as_str())
                .unwrap_or(item_id);
            if !item_id.is_empty() {
                response_call_ids.insert(item_id.to_owned(), call_id.to_owned());
            }
            let index = value
                .get("output_index")
                .and_then(|v| v.as_u64())
                .unwrap_or_default();
            let name = item
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            Some(serde_json::json!({
                "choices": [{"delta": {"tool_calls": [{
                    "index": index,
                    "id": call_id,
                    "function": {"name": name, "arguments": ""}
                }]}}]
            }))
        }
        "response.function_call_arguments.delta" => {
            let index = value
                .get("output_index")
                .and_then(|v| v.as_u64())
                .unwrap_or_default() as usize;
            response_argument_deltas.insert(index);
            let item_id = value
                .get("item_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let call_id = response_call_ids
                .get(item_id)
                .map(String::as_str)
                .unwrap_or(item_id);
            delta.map(|delta| {
                serde_json::json!({"choices": [{"delta": {"tool_calls": [{
                    "index": index,
                    "id": call_id,
                    "function": {"arguments": delta}
                }]}}]})
            })
        }
        "response.function_call_arguments.done" => {
            let index = value
                .get("output_index")
                .and_then(|v| v.as_u64())
                .unwrap_or_default() as usize;
            if response_argument_deltas.contains(&index) {
                return None;
            }
            let item_id = value
                .get("item_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let call_id = response_call_ids
                .get(item_id)
                .map(String::as_str)
                .unwrap_or(item_id);
            let arguments = value
                .get("arguments")
                .and_then(|v| v.as_str())
                .unwrap_or("{}");
            Some(serde_json::json!({"choices": [{"delta": {"tool_calls": [{
                "index": index,
                "id": call_id,
                "function": {"arguments": arguments}
            }]}}]}))
        }
        "response.completed" => Some(serde_json::json!({
            "choices": [{"delta": {}, "finish_reason": "stop"}],
            "usage": responses_usage(value),
        })),
        "response.incomplete" => {
            let reason = value
                .get("response")
                .and_then(|response| response.get("incomplete_details"))
                .and_then(|details| details.get("reason"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown");
            if reason == "max_output_tokens" {
                let mut event = serde_json::json!({
                    "choices": [{"delta": {}, "finish_reason": "length"}],
                });
                if let Some(usage) = responses_usage(value) {
                    event["usage"] = usage;
                }
                Some(event)
            } else {
                Some(serde_json::json!({
                    "error": {
                        "code": "response_incomplete",
                        "message": format!("Responses API did not complete the response (reason: {reason})"),
                    }
                }))
            }
        }
        "response.failed" => {
            let error = value
                .get("response")
                .and_then(|response| response.get("error"))
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            Some(serde_json::json!({
                "error": {
                    "code": error.get("code").cloned().unwrap_or(serde_json::Value::Null),
                    "message": error.get("message").and_then(serde_json::Value::as_str).unwrap_or("Responses API request failed"),
                    "param": error.get("param").cloned().unwrap_or(serde_json::Value::Null),
                    "status_code": error.get("status_code").cloned().unwrap_or(serde_json::Value::Null),
                }
            }))
        }
        "error" => {
            let error = value
                .get("error")
                .filter(|error| error.is_object())
                .unwrap_or(value);
            Some(serde_json::json!({
                "error": {
                    "code": error.get("code").cloned().unwrap_or(serde_json::Value::Null),
                    "message": error.get("message").and_then(serde_json::Value::as_str).unwrap_or("Responses API request failed"),
                    "param": error.get("param").cloned().unwrap_or(serde_json::Value::Null),
                    "status_code": error.get("status_code").cloned().unwrap_or(serde_json::Value::Null),
                }
            }))
        }
        _ => None,
    }
}

const RECOVERY_MAX_TOKENS: u32 = 1024;
/// Hard limit on one streamed tool call's JSON arguments. The write_to_file
/// spec states it, so the model sees it before generating a large file.
pub(crate) const MAX_NATIVE_TOOL_ARGUMENT_BYTES: usize = 40 * 1024;
const MAX_INVALID_ARGUMENT_PREVIEW_BYTES: usize = 1024;
const MAX_PROVIDER_TRACE_EVENTS: usize = 256;
const MAX_PROVIDER_TRACE_BYTES: usize = 64 * 1024;
const PROVIDER_TRACE_METADATA_RESERVE: usize = 4096;
const MAX_PROVIDER_TRACE_CHOICES_PER_EVENT: usize = 8;
const MAX_PROVIDER_TRACE_TOOL_CALLS_PER_CHOICE: usize = 64;
const MAX_NATIVE_CHECKPOINT_CALLS: usize = 64;
const MAX_NATIVE_CHECKPOINT_TEXT_BYTES: usize = 256;

fn structural_string(value: Option<&str>) -> serde_json::Value {
    let Some(value) = value else {
        return serde_json::json!({"present": false});
    };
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

struct ProviderStreamTrace {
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
    fn new(enabled: bool, session_id: &str, model: &str, assistant_turn: usize) -> Self {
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

    fn response_headers(&mut self, status: u16) {
        self.response_status = Some(status);
    }

    fn record(&mut self, line_bytes: usize, value: &serde_json::Value) {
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

    fn record_malformed(&mut self, line_bytes: usize) {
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
    fn summary(&self) -> serde_json::Value {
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

#[derive(Debug, Default)]
struct ToolAccumulatorSet {
    calls: Vec<ToolAccumulator>,
    by_index: HashMap<usize, usize>,
    by_id: HashMap<String, usize>,
}

#[derive(Debug)]
struct ToolAccumulator {
    index: Option<usize>,
    id: String,
    name: String,
    arguments: String,
    argument_bytes: usize,
    arguments_overflowed: bool,
}

impl ToolAccumulator {
    fn new() -> Self {
        Self {
            index: None,
            id: String::new(),
            name: String::new(),
            arguments: String::new(),
            argument_bytes: 0,
            arguments_overflowed: false,
        }
    }
}

impl ToolAccumulatorSet {
    /// Resolve a streamed tool call without treating a missing index as index
    /// zero. Providers commonly omit `index` while still sending stable IDs.
    /// If neither identity is present, each delta gets a new accumulator: this
    /// deliberately fails closed instead of guessing that unrelated fragments
    /// belong to one JSON document.
    fn resolve(&mut self, index: Option<usize>, id: Option<&str>) -> usize {
        let call_index = index
            .and_then(|index| self.by_index.get(&index).copied())
            .or_else(|| id.and_then(|id| self.by_id.get(id).copied()))
            .unwrap_or_else(|| {
                let index = self.calls.len();
                self.calls.push(ToolAccumulator::new());
                index
            });

        if let Some(index) = index {
            self.by_index.insert(index, call_index);
        }
        if let Some(id) = id.filter(|id| !id.is_empty()) {
            self.by_id.insert(id.to_owned(), call_index);
        }
        call_index
    }

    fn add_delta(&mut self, tc: &serde_json::Value) -> usize {
        let index = tc
            .get("index")
            .and_then(|index| index.as_u64())
            .map(|index| index as usize);
        let id = tc.get("id").and_then(|id| id.as_str());
        let call_index = self.resolve(index, id);
        let acc = &mut self.calls[call_index];
        if let Some(index) = index {
            acc.index = Some(index);
        }
        if acc.id.is_empty() {
            if let Some(id) = id.filter(|id| !id.is_empty()) {
                acc.id = id.to_owned();
            }
        }
        if acc.name.is_empty() {
            if let Some(name) = tc
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(|name| name.as_str())
            {
                acc.name = name.to_owned();
            }
        }
        if let Some(arguments) = tc
            .get("function")
            .and_then(|function| function.get("arguments"))
            .and_then(|arguments| arguments.as_str())
        {
            acc.argument_bytes = acc.argument_bytes.saturating_add(arguments.len());
            if append_bounded_native_arguments(&mut acc.arguments, arguments) {
                acc.arguments_overflowed = true;
            }
        }
        call_index
    }

    fn checkpoints(&self) -> Vec<NativeToolCallCheckpoint> {
        self.calls
            .iter()
            .take(MAX_NATIVE_CHECKPOINT_CALLS)
            .filter(|call| {
                !call.id.is_empty() || !call.name.is_empty() || !call.arguments.is_empty()
            })
            .map(|call| {
                let (parsed_complete, mut diagnostic) =
                    match serde_json::from_str::<serde_json::Value>(&call.arguments) {
                        Ok(value) if value.is_object() => (true, String::new()),
                        Ok(_) => (false, "tool arguments must be a JSON object".to_owned()),
                        Err(error) => (false, bounded_checkpoint_text(&error.to_string())),
                    };
                let arguments_complete = if call.arguments_overflowed {
                    if diagnostic.is_empty() {
                        diagnostic = "tool arguments exceeded the local streaming limit".to_owned();
                    }
                    false
                } else {
                    parsed_complete
                };
                NativeToolCallCheckpoint {
                    index: call.index,
                    call_id: (!call.id.is_empty()).then(|| bounded_checkpoint_text(&call.id)),
                    tool_name: bounded_checkpoint_text(&call.name),
                    argument_bytes: call.argument_bytes,
                    arguments_complete,
                    arguments_overflowed: call.arguments_overflowed,
                    argument_fingerprint: argument_fingerprint(&call.arguments),
                    diagnostic,
                }
            })
            .collect()
    }
}

fn bounded_checkpoint_text(value: &str) -> String {
    let end = value.floor_char_boundary(MAX_NATIVE_CHECKPOINT_TEXT_BYTES.min(value.len()));
    let mut bounded = value[..end]
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect::<String>();
    if end < value.len() {
        bounded.push('…');
    }
    bounded
}

fn argument_fingerprint(value: &str) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in value.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn clamp_request_max_tokens(max_tokens: u32, thinking_mode: ThinkingMode) -> u32 {
    if thinking_mode == ThinkingMode::BoundedRecovery {
        max_tokens.min(RECOVERY_MAX_TOKENS)
    } else {
        max_tokens
    }
}

fn apply_output_token_limit(
    payload: &mut serde_json::Value,
    field: crate::config::OutputTokenField,
    limit: Option<u32>,
) {
    if let Some(limit) = limit {
        payload[field.wire_name()] = serde_json::json!(limit);
    }
}

#[derive(Debug, PartialEq, Eq)]
struct BoundedReasoningChunk {
    text: String,
    estimated_tokens: u32,
    budget_exhausted: bool,
}

fn estimated_reasoning_tokens(text: &str) -> u32 {
    if text.is_empty() {
        0
    } else {
        ((text.len() as f64 * crate::app::TOKENS_PER_CHAR_APPROX).ceil() as u32).max(1)
    }
}

fn bound_reasoning_chunk(
    text: &str,
    used_tokens: u32,
    budget: Option<u32>,
) -> BoundedReasoningChunk {
    let Some(budget) = budget else {
        return BoundedReasoningChunk {
            text: text.to_string(),
            estimated_tokens: estimated_reasoning_tokens(text),
            budget_exhausted: false,
        };
    };
    let remaining = budget.saturating_sub(used_tokens);
    let full_estimate = estimated_reasoning_tokens(text);
    if full_estimate <= remaining {
        return BoundedReasoningChunk {
            text: text.to_string(),
            estimated_tokens: full_estimate,
            budget_exhausted: false,
        };
    }

    let max_bytes = ((remaining as f64) / crate::app::TOKENS_PER_CHAR_APPROX) as usize;
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let bounded = &text[..end];
    BoundedReasoningChunk {
        text: bounded.to_string(),
        estimated_tokens: estimated_reasoning_tokens(bounded).min(remaining),
        budget_exhausted: true,
    }
}

fn request_workspace_root(state: &crate::app::AppState) -> Option<std::path::PathBuf> {
    state.effective_workspace_root()
}

#[cfg(test)]
#[path = "stream_request_tests.rs"]
mod tests;

#[derive(Debug)]
enum SseReadError {
    Timeout {
        kind: StreamFailureKind,
        partial_event_bytes: usize,
    },
    Io(String),
}

impl SseReadError {
    fn kind(&self) -> StreamFailureKind {
        match self {
            Self::Timeout { kind, .. } => *kind,
            Self::Io(error)
                if error.to_ascii_lowercase().contains("timed out")
                    || error.to_ascii_lowercase().contains("timeout") =>
            {
                StreamFailureKind::StreamIdleTimeout
            }
            Self::Io(error) if error.contains("invalid UTF-8") => StreamFailureKind::MalformedSse,
            Self::Io(error) if error.contains(RESPONSE_BODY_DECODE_ERROR) => {
                StreamFailureKind::ResponseBodyDecode
            }
            Self::Io(_) => StreamFailureKind::ProviderError,
        }
    }

    fn partial_event_bytes(&self) -> usize {
        match self {
            Self::Timeout {
                partial_event_bytes,
                ..
            } => *partial_event_bytes,
            Self::Io(_) => 0,
        }
    }
}

impl std::fmt::Display for SseReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Timeout {
                kind,
                partial_event_bytes,
            } => write!(
                f,
                "SSE stream {kind} after {partial_event_bytes} partial event bytes"
            ),
            Self::Io(error) => write!(f, "SSE stream read failed: {error}"),
        }
    }
}

#[cfg(test)]
#[path = "stream_request_sse_read_error_tests.rs"]
mod sse_read_error_tests;

/// Backwards-compatible helper used by focused parser tests.  The streaming
/// request uses [`read_sse_line_with_state`] so the first meaningful event has
/// its own deadline.
#[cfg(test)]
async fn read_sse_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    line_buf: &mut String,
) -> Result<usize, SseReadError> {
    read_sse_line_with_state(reader, line_buf, false, retry::STREAM_IDLE_TIMEOUT).await
}

async fn read_sse_line_with_state<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    line_buf: &mut String,
    waiting_for_first_event: bool,
    timeout: std::time::Duration,
) -> Result<usize, SseReadError> {
    let mut bytes = Vec::new();

    loop {
        let (chunk_len, line_complete) = {
            let chunk = match tokio::time::timeout(timeout, reader.fill_buf()).await {
                Ok(Ok(chunk)) => chunk,
                Ok(Err(error)) => return Err(SseReadError::Io(error.to_string())),
                Err(_) => {
                    return Err(SseReadError::Timeout {
                        kind: if waiting_for_first_event {
                            StreamFailureKind::FirstEventTimeout
                        } else {
                            StreamFailureKind::StreamIdleTimeout
                        },
                        partial_event_bytes: bytes.len(),
                    });
                }
            };

            if chunk.is_empty() {
                if bytes.is_empty() {
                    return Ok(0);
                }
                break;
            }

            let chunk_len = chunk
                .iter()
                .position(|&byte| byte == b'\n')
                .map_or(chunk.len(), |newline| newline + 1);
            bytes.extend_from_slice(&chunk[..chunk_len]);
            (chunk_len, chunk[chunk_len - 1] == b'\n')
        };
        reader.consume(chunk_len);

        if line_complete {
            break;
        }
    }

    let line = std::str::from_utf8(&bytes).map_err(|error| {
        SseReadError::Io(format!("SSE stream contained invalid UTF-8: {error}"))
    })?;
    line_buf.push_str(line);
    Ok(bytes.len())
}

/// Absolute read deadline for the SSE stream loop.
///
/// While no meaningful event arrived, the first-event budget
/// (`FIRST_EVENT_TIMEOUT` since headers) applies; afterwards the idle budget
/// (`STREAM_IDLE_TIMEOUT` since the last meaningful event) applies. Only
/// meaningful events move the progress markers — keep-alive blank/comment
/// lines and partial line bytes must not extend these budgets, otherwise a
/// provider or proxy emitting periodic blank lines could stall the stream
/// forever without any timeout firing.
#[cfg(test)]
fn sse_progress_deadline(
    first_event_deadline: tokio::time::Instant,
    last_progress: tokio::time::Instant,
    events_received: usize,
) -> tokio::time::Instant {
    sse_progress_deadline_with_timeouts(
        first_event_deadline,
        last_progress,
        events_received,
        retry::STREAM_IDLE_TIMEOUT,
    )
}

fn sse_progress_deadline_with_timeouts(
    first_event_deadline: tokio::time::Instant,
    last_progress: tokio::time::Instant,
    events_received: usize,
    stream_idle_timeout: std::time::Duration,
) -> tokio::time::Instant {
    if events_received == 0 {
        first_event_deadline.min(last_progress + stream_idle_timeout)
    } else {
        last_progress + stream_idle_timeout
    }
}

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

fn tool_schema_tokens_for_protocol(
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

fn invalid_argument_marker(raw: &str, kind: &str, error: impl Into<String>) -> serde_json::Value {
    let preview_end = raw.floor_char_boundary(raw.len().min(MAX_INVALID_ARGUMENT_PREVIEW_BYTES));
    serde_json::json!({
        "_invalid_arguments": {
            "kind": kind,
            "original_bytes": raw.len(),
            "preview": &raw[..preview_end],
            "truncated": raw.len() > preview_end,
            "execution": "rejected",
        },
        "_parse_error": error.into(),
        "_recovery": "No tool was executed. Emit one complete JSON object with the full arguments; do not rely on the preview.",
    })
}

fn append_bounded_native_arguments(target: &mut String, chunk: &str) -> bool {
    let remaining = MAX_NATIVE_TOOL_ARGUMENT_BYTES.saturating_sub(target.len());
    let keep = chunk.floor_char_boundary(chunk.len().min(remaining));
    target.push_str(&chunk[..keep]);
    keep < chunk.len()
}

/// Preserve bounded malformed-argument metadata for validation and model
/// feedback. Raw provider output is never replayed wholesale into history.
pub(crate) fn parse_native_tool_arguments(raw: &str) -> serde_json::Value {
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(value) if value.is_object() => value,
        Ok(_) => {
            invalid_argument_marker(raw, "invalid_shape", "tool arguments must be a JSON object")
        }
        Err(error) => invalid_argument_marker(
            raw,
            if error.is_eof() {
                "incomplete_syntax"
            } else {
                "invalid_syntax"
            },
            error.to_string(),
        ),
    }
}

/// Speculatively parse partial JSON argument fragments emitted chunk-by-chunk
/// by the model over SSE, allowing the TUI to project tool names and targets in real time.
pub(crate) fn parse_speculative_arguments(raw: &str) -> serde_json::Value {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return serde_json::json!({});
    }

    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
        if value.is_object() {
            return value;
        }
    }

    let mut repaired = trimmed.to_string();
    let mut in_quote = false;
    let mut escaped = false;
    for ch in repaired.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if ch == '"' {
            in_quote = !in_quote;
        }
    }
    if in_quote {
        repaired.push('"');
    }
    let open_braces = repaired.chars().filter(|&c| c == '{').count();
    let close_braces = repaired.chars().filter(|&c| c == '}').count();
    for _ in close_braces..open_braces {
        repaired.push('}');
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&repaired) {
        if value.is_object() {
            return value;
        }
    }

    let mut map = serde_json::Map::new();
    let keys = [
        "TargetFile",
        "AbsolutePath",
        "path",
        "DirectoryPath",
        "SearchPath",
        "CommandLine",
        "command",
        "pattern",
        "Query",
        "query",
        "name",
        "src",
        "dest",
    ];
    for key in keys {
        let pattern = format!(r#""{}"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"#, key);
        if let Ok(re) = regex::Regex::new(&pattern) {
            if let Some(caps) = re.captures(trimmed) {
                if let Some(m) = caps.get(1) {
                    map.insert(
                        key.to_string(),
                        serde_json::Value::String(m.as_str().replace(r#"\""#, "\"")),
                    );
                }
            }
        }
    }
    serde_json::Value::Object(map)
}

/// Speculatively extract tool name and arguments from an in-flight text-fenced tool call (```tool ...).
pub(crate) fn parse_speculative_text_tool_call(
    content: &str,
) -> Option<(String, serde_json::Value)> {
    let pos = content
        .rfind("```tool\n")
        .or_else(|| content.rfind("```tool\r\n"))?;
    let tail = &content[pos + 7..];
    if tail.contains("\n```") {
        return None;
    }
    let parsed = parse_speculative_arguments(tail);
    let name = parsed.get("name").and_then(|n| n.as_str())?.to_string();
    let args = parsed
        .get("arguments")
        .cloned()
        .unwrap_or(serde_json::json!({}));
    Some((name, args))
}

/// Speculatively extract a native [TOOL_CALLS]name[ARGS]{...} call. Native
/// tool output is streamed as plain text, so the name must become visible
/// before the argument object is complete.
pub(crate) fn parse_speculative_native_tool_call(
    content: &str,
) -> Option<(String, serde_json::Value)> {
    let marker = "[TOOL_CALLS]";
    let pos = content.rfind(marker)?;
    let tail = content[pos + marker.len()..].trim_start();
    let name_end = tail
        .char_indices()
        .find_map(|(index, character)| {
            (!character.is_ascii_alphanumeric() && character != '_' && character != '-')
                .then_some(index)
        })
        .unwrap_or(tail.len());
    if name_end == 0 {
        return None;
    }

    let name = tail[..name_end].to_owned();
    let arguments = tail[name_end..]
        .find('{')
        .map(|start| parse_speculative_arguments(&tail[name_end + start..]))
        .unwrap_or_else(|| serde_json::json!({}));
    Some((name, arguments))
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
    let full = prompt_text + reply + "\n";
    let total = count_tokens(&full).saturating_add(schema_tokens as u32);
    Some(TokenUsage {
        prompt_tokens: prompt,
        completion_tokens: total.saturating_sub(prompt),
        total_tokens: total,
        cached_tokens: None,
        ..Default::default()
    })
}

fn prompt_estimation_delta_percent(estimated: u32, observed: u64) -> Option<i64> {
    (estimated > 0).then(|| {
        (((observed as i128 - i128::from(estimated)) * 100) / i128::from(estimated)) as i64
    })
}

#[allow(clippy::too_many_arguments)]
pub async fn stream_request(
    client: &reqwest::Client,
    state: Arc<Mutex<AppState>>,
    cancel_token: tokio_util::sync::CancellationToken,
    url: &str,
    model: &str,
    messages: Vec<serde_json::Value>,
    buffer: Arc<Mutex<StreamBuffer>>,
    quiet: bool,
    allow_tools: bool,
    thinking_mode: ThinkingMode,
    schema_policy: crate::tools::ToolSchemaPolicy,
    expected_session_id: Option<&str>,
    tool_output_limit_override: Option<u32>,
) -> Result<Option<String>, StreamFailure> {
    stream_request_with_timeouts(
        client,
        state,
        cancel_token,
        url,
        model,
        messages,
        buffer,
        quiet,
        allow_tools,
        thinking_mode,
        schema_policy,
        expected_session_id,
        tool_output_limit_override,
        retry::FIRST_EVENT_TIMEOUT,
        retry::STREAM_IDLE_TIMEOUT,
    )
    .await
}

fn resolve_request_session_id(
    expected_session_id: Option<&str>,
    active_session_id: &str,
) -> String {
    expected_session_id
        .filter(|session_id| !session_id.is_empty())
        .unwrap_or(active_session_id)
        .to_owned()
}

#[allow(clippy::too_many_arguments)]
/// Keep the newest subscription quota windows for `/usage` and mirror the
/// short window into the footer quota indicator.
async fn record_provider_rate_limits(
    state: &Arc<Mutex<AppState>>,
    limits: crate::provider_auth::ProviderRateLimits,
) {
    let mut state = state.lock().await;
    if let Some(primary) = &limits.primary {
        state.model_quota_remaining = Some((100.0 - primary.used_percent) as f32);
    }
    state.provider_rate_limits = Some(limits);
    state.request_redraw();
}

#[path = "stream_request_execute.rs"]
mod execute;
use execute::*;
#[cfg(test)]
#[path = "stream_request_request_prefix_tests.rs"]
mod request_prefix_tests;
