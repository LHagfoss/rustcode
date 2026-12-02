//! Request generation, sampling, output-budget, cache, and endpoint helpers.

use super::ThinkingMode;

pub(super) fn apply_profile_generation_options(
    payload: &mut serde_json::Value,
    profile: Option<&crate::config::ModelProfile>,
    thinking_mode: ThinkingMode,
) {
    // `chat_template_kwargs` is an oMLX/Qwen extension, not part of the
    // OpenAI-compatible request contract. Profiles that do not explicitly
    // configure thinking must leave both thinking controls untouched so
    // providers such as Groq do not reject an otherwise ordinary request.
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
        // Recovery exists to escape a planning/no-progress loop. Giving the
        // model another reasoning budget here recreates the exact condition
        // that triggered recovery, especially on local models whose entire
        // 1024-token response can be consumed by <think> output. Keep tools
        // enabled, but make this one action-oriented retry non-thinking.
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
    if let Some(p) = profile.filter(|p| p.supports_reasoning_effort_wire())
        && let Some(effort) = p.reasoning_effort.as_deref()
    {
        payload["reasoning_effort"] =
            serde_json::json!(request_reasoning_effort(p, effort, thinking_mode));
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

pub(super) fn apply_profile_sampling_options(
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

/// The effort to send for `effort`, lowered for a retry whose previous
/// attempt spent the whole output cap reasoning. Uses `low` when the profile
/// lists it (or lists nothing), otherwise the cheapest listed effort that
/// still reasons.
pub(super) fn request_reasoning_effort<'a>(
    profile: &'a crate::config::ModelProfile,
    effort: &'a str,
    thinking_mode: ThinkingMode,
) -> &'a str {
    if !matches!(
        thinking_mode,
        ThinkingMode::OutputRecovery {
            reduce_reasoning: true
        }
    ) || matches!(effort, "none" | "off" | "minimal" | "low")
    {
        return effort;
    }
    let listed = profile.reasoning_efforts.as_deref().unwrap_or_default();
    if listed.is_empty() || listed.iter().any(|e| e == "low") {
        return "low";
    }
    listed
        .iter()
        .map(String::as_str)
        .find(|e| !matches!(*e, "none" | "off"))
        .unwrap_or(effort)
}

/// Keep a wire `thinking_budget` below the request's output cap so the
/// provider cannot spend the whole cap reasoning and return no answer.
pub(super) fn bound_wire_thinking_budget(
    payload: &mut serde_json::Value,
    output_token_limit: Option<u32>,
) {
    let (Some(limit), Some(budget)) = (
        output_token_limit,
        payload
            .get("thinking_budget")
            .and_then(serde_json::Value::as_u64),
    ) else {
        return;
    };
    if budget >= u64::from(limit) {
        let answer_room = (limit / 4).max(1);
        payload["thinking_budget"] = serde_json::json!(limit.saturating_sub(answer_room).max(1));
    }
}

pub(super) fn apply_api_native_tools(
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
pub(super) fn apply_provider_parallel_tool_call_policy(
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

pub(super) fn is_parallel_tool_calls_rejection(status: u16, body: &str) -> bool {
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

pub(super) fn is_openrouter_endpoint(url: &str) -> bool {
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

pub(super) fn bounded_openrouter_session_id(session_id: Option<&str>) -> Option<String> {
    let session_id = session_id?.trim();
    (!session_id.is_empty()).then(|| session_id.chars().take(256).collect())
}

pub(super) fn apply_openrouter_session_affinity(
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

pub(super) fn cache_usage_metrics(
    usage: &serde_json::Value,
) -> (Option<u32>, Option<u32>, Option<f64>) {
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

pub(super) fn provider_cache_observation(
    openrouter: bool,
    affinity_requested: bool,
    cached_tokens: Option<u32>,
    cache_write_tokens: Option<u32>,
) -> (&'static str, &'static str) {
    // Session affinity is an OpenRouter request option. Other providers cache
    // on their own, so what they report is the observation.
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

pub(super) const RECOVERY_MAX_TOKENS: u32 = 1024;

pub(super) fn clamp_request_max_tokens(max_tokens: u32, thinking_mode: ThinkingMode) -> u32 {
    if thinking_mode == ThinkingMode::BoundedRecovery {
        max_tokens.min(RECOVERY_MAX_TOKENS)
    } else {
        max_tokens
    }
}

/// The wire output cap for one request, before the context-capacity clamp.
pub(super) fn request_output_token_limit(
    profile: Option<&crate::config::ModelProfile>,
    allow_tools: bool,
    thinking_mode: ThinkingMode,
    fallback_max_tokens: u32,
) -> Option<u32> {
    let bounded_recovery = thinking_mode == ThinkingMode::BoundedRecovery;
    match profile {
        Some(p) if matches!(thinking_mode, ThinkingMode::OutputRecovery { .. }) => {
            p.output_recovery_token_limit(allow_tools)
        }
        // The recovery clamp assumes reasoning can be switched off for the
        // retry. Where it cannot (hidden Responses reasoning, or a profile
        // without an `enable_thinking` control), the clamp would starve the
        // answer.
        Some(p) if p.reasoning_shares_output_cap() || p.enable_thinking.is_none() => {
            p.output_token_limit(allow_tools, bounded_recovery)
        }
        Some(p) => p
            .output_token_limit(allow_tools, bounded_recovery)
            .map(|limit| clamp_request_max_tokens(limit, thinking_mode)),
        None => (allow_tools || bounded_recovery).then_some(fallback_max_tokens),
    }
}

pub(super) fn apply_output_token_limit(
    payload: &mut serde_json::Value,
    field: crate::config::OutputTokenField,
    limit: Option<u32>,
) {
    if let Some(limit) = limit {
        payload[field.wire_name()] = serde_json::json!(limit);
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct BoundedReasoningChunk {
    pub(super) text: String,
    pub(super) estimated_tokens: u32,
    pub(super) budget_exhausted: bool,
}

fn estimated_reasoning_tokens(text: &str) -> u32 {
    if text.is_empty() {
        0
    } else {
        ((text.len() as f64 * crate::app::TOKENS_PER_CHAR_APPROX).ceil() as u32).max(1)
    }
}

/// Client-side cap on streamed reasoning for `profile`. A derived budget of
/// zero means the profile did not request thinking, not that the provider may
/// not think: a provider that reasons by default would otherwise be cut at its
/// first reasoning delta, every round, before it produced any answer.
pub(super) fn client_thinking_budget(profile: &crate::config::ModelProfile) -> Option<u32> {
    profile
        .client_reasoning_budget
        .or_else(|| Some(profile.context_budget().thinking_budget).filter(|budget| *budget > 0))
}

pub(super) fn bound_reasoning_chunk(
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

pub(super) fn request_workspace_root(state: &crate::app::AppState) -> Option<std::path::PathBuf> {
    state.effective_workspace_root()
}

pub(super) fn resolve_endpoint_url(
    profile: Option<&crate::config::ModelProfile>,
    url: &str,
    responses_api: bool,
) -> String {
    profile
        .map(crate::config::ModelProfile::endpoint_url)
        .unwrap_or_else(|| {
            let trimmed = url.trim_end_matches('/');
            if responses_api {
                if trimmed.ends_with("/responses") {
                    trimmed.to_string()
                } else if let Some(base) = trimmed.strip_suffix("/chat/completions") {
                    format!("{base}/responses")
                } else if let Some(base) = trimmed.strip_suffix("/chats/completion") {
                    format!("{base}/responses")
                } else {
                    format!("{trimmed}/responses")
                }
            } else if trimmed.ends_with("/chat/completions")
                || trimmed.ends_with("/chats/completion")
            {
                trimmed.to_string()
            } else {
                format!("{trimmed}/chat/completions")
            }
        })
}
