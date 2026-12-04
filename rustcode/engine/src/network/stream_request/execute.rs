//! Core provider HTTP send, retry, and SSE stream consumption loop.

use crate::app::TokenUsage;
use crate::network::CONTEXT_PREFLIGHT_STOP_PREFIX;
use futures_util::StreamExt;
use std::collections::{HashMap, HashSet};
use tokio::io::BufReader;
use tokio_util::io::StreamReader;

use super::super::lifecycle::{StreamFailureKind, StreamTermination};
use super::super::{align_alternating_messages, count_tokens, parse_sse_line};
use super::*;

pub(super) fn resolve_request_session_id(
    expected_session_id: Option<&str>,
    active_session_id: &str,
) -> String {
    expected_session_id
        .filter(|session_id| !session_id.is_empty())
        .unwrap_or(active_session_id)
        .to_owned()
}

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

#[allow(clippy::too_many_arguments)]
pub(super) async fn stream_request_with_timeouts(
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
    first_event_timeout: std::time::Duration,
    stream_idle_timeout: std::time::Duration,
    selected_profile: Option<&str>,
    subagent: bool,
) -> Result<Option<String>, StreamFailure> {
    let request_started = std::time::Instant::now();
    let (profile, profile_error, active_session_id, fast_mode) = {
        let app = state.lock().await;
        let selected_name = selected_profile.unwrap_or(app.config.default.big());
        let (profile, error) =
            match select_request_profile(&app.config.models, selected_name, url, model) {
                Ok(profile) => (profile, None),
                Err(error) => (None, Some(error)),
            };
        (profile, error, app.active_session_id.clone(), app.fast_mode)
    };
    if let Some(detail) = profile_error {
        return Err(StreamFailure {
            kind: StreamFailureKind::ProviderError,
            status: None,
            detail: Some(detail),
            bytes_received: 0,
            events_received: 0,
            partial_event_bytes: 0,
        });
    }
    let request_session_id = resolve_request_session_id(expected_session_id, &active_session_id);
    macro_rules! request_event {
        ($event:expr, $fields:expr $(,)?) => {{
            let mut fields = $fields;
            if let Some(object) = fields.as_object_mut() {
                object.insert(
                    "session_id".to_owned(),
                    serde_json::Value::String(request_session_id.clone()),
                );
            }
            crate::logger::operational_event($event, fields);
        }};
    }
    let api_protocol = profile
        .as_ref()
        .map(crate::config::ModelProfile::resolved_api_protocol)
        .unwrap_or_else(|| {
            url.trim_end_matches('/')
                .ends_with("/responses")
                .then_some(crate::config::ApiProtocol::Responses)
                .unwrap_or_default()
        });
    let responses_api = matches!(api_protocol, crate::config::ApiProtocol::Responses);
    let messages_api = matches!(api_protocol, crate::config::ApiProtocol::AnthropicMessages);
    let copilot = profile
        .as_ref()
        .and_then(|profile| profile.credential.as_ref())
        .is_some_and(crate::provider_auth::CredentialRef::is_copilot);
    let chatgpt_plan = is_chatgpt_credential(profile.as_ref());

    if chatgpt_plan && !profile.as_ref().is_some_and(chatgpt_endpoint_is_supported) {
        return Err(StreamFailure {
            kind: StreamFailureKind::ProviderError,
            status: None,
            detail: Some(
                "ChatGPT plan credentials require the public https://api.openai.com/v1/responses endpoint and the Responses protocol; request stopped before sending credentials.".to_owned(),
            ),
            bytes_received: 0,
            events_received: 0,
            partial_event_bytes: 0,
        });
    }
    let aligned_messages = if messages_api {
        messages
    } else {
        align_alternating_messages(messages)
    };
    let message_count = aligned_messages.len();
    let (tool_protocol, agent_mode, workspace_root) = {
        let s = state.lock().await;
        (
            s.active_tool_protocol(),
            s.agent_mode,
            request_workspace_root(&s),
        )
    };
    if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative)
        && let Err(diagnostic) =
            crate::network::history::validate_native_tool_messages(&aligned_messages)
    {
        request_event!(
            "turn.native_history_validation_failed",
            serde_json::json!({
                "request_boundary": "stream_request",
                "message_count": message_count,
                "diagnostic": diagnostic,
            }),
        );
        return Err(StreamFailure {
            kind: StreamFailureKind::ProviderError,
            status: None,
            detail: Some(format!(
                "Native tool history is incomplete after provider message alignment: {diagnostic}. The request was stopped locally; review the recent tool activity before retrying."
            )),
            bytes_received: 0,
            events_received: 0,
            partial_event_bytes: 0,
        });
    }
    let mut max_tokens = profile
        .as_ref()
        .map(|p| p.completion_token_limit(allow_tools))
        .unwrap_or_else(|| {
            crate::config::ModelProfile {
                name: model.to_string(),
                url: url.to_string(),
                model: model.to_string(),
                context_window: Some(crate::config::DEFAULT_CONTEXT_WINDOW),
                engine: None,
                api_key: None,
                env_key: None,
                tool_protocol: None,
                enable_thinking: None,
                reasoning_effort: None,
                thinking_budget: None,
                temperature: None,
                top_p: None,
                top_k: None,
                presence_penalty: None,
                frequency_penalty: None,
                force_sampling: None,
                preserve_thinking: None,
                max_tokens: None,
                supports_vision: None,
                ..Default::default()
            }
            .context_budget()
            .completion_reserve
        });
    max_tokens = clamp_request_max_tokens(max_tokens, thinking_mode);
    let output_token_field = profile
        .as_ref()
        .map(crate::config::ModelProfile::resolved_output_token_field)
        .unwrap_or(crate::config::OutputTokenField::MaxTokens);
    let mut output_token_limit =
        request_output_token_limit(profile.as_ref(), allow_tools, thinking_mode, max_tokens);
    if allow_tools && thinking_mode == ThinkingMode::Normal {
        if let Some(override_limit) = tool_output_limit_override {
            let verified_ceiling = profile
                .as_ref()
                .map(|p| p.tool_output_ceiling())
                .unwrap_or(crate::config::DEFAULT_TOOL_ROUND_MAX_TOKENS);
            output_token_limit = Some(override_limit.min(verified_ceiling).max(1));
        }
    }
    // Recovery is action-oriented and therefore deliberately has no reasoning
    // budget. Normal configured thinking remains unchanged.
    let thinking_budget = if matches!(
        thinking_mode,
        ThinkingMode::BoundedRecovery | ThinkingMode::Disabled
    ) {
        None
    } else {
        profile.as_ref().and_then(client_thinking_budget)
    };

    let text_surface = if !allow_tools {
        crate::tools::ToolSurface::default()
    } else if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) {
        crate::tools::ToolSurface {
            agent: crate::tools::agent_tool_count(schema_policy, agent_mode),
            ..Default::default()
        }
    } else {
        crate::tools::textual_tool_surface(schema_policy, agent_mode)
    };
    let (native_tool_schemas, mcp_selection, tool_surface) =
        if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) && allow_tools {
            let (schemas, selection) = crate::network::prepare_native_tool_schemas(
                &state,
                schema_policy,
                &aligned_messages,
                workspace_root.as_deref(),
            )
            .await;
            let surface = crate::tools::ToolSurface {
                builtin: selection.builtin_available,
                mcp: selection.available,
                agent: text_surface.agent,
                outside_table: text_surface.outside_table,
            };
            (schemas, selection, surface)
        } else {
            (
                Vec::new(),
                crate::tools::McpSchemaSelectionStats::default(),
                text_surface,
            )
        };

    // Estimate the actual continuation prompt before serializing the payload
    // so an adaptive ceiling cannot ask the provider for output that cannot
    // fit inside the profile's effective context window.
    let estimated_prompt_tokens =
        estimate_token_usage_with_tool_schemas(&aligned_messages, "", &native_tool_schemas)
            .await
            .map(|u| u.prompt_tokens)
            .unwrap_or(0);
    let context_output_capacity = profile.as_ref().map(|p| {
        p.context_budget()
            .hard_effective_limit
            .saturating_sub(estimated_prompt_tokens)
    });
    let provider_overhead_margin = profile
        .as_ref()
        .map(|p| p.context_budget().provider_overhead_margin)
        .unwrap_or_default();
    let accounted_prompt_tokens = estimated_prompt_tokens.saturating_add(provider_overhead_margin);
    if let Some(profile) = profile.as_ref() {
        let budget = profile.context_budget();
        if estimated_prompt_tokens.saturating_add(budget.completion_reserve)
            > budget.hard_effective_limit
        {
            request_event!(
                "context.preflight_rejected",
                serde_json::json!({
                    "model": model,
                    "estimated_prompt_tokens": estimated_prompt_tokens,
                    "completion_reserve": budget.completion_reserve,
                    "hard_effective_limit": budget.hard_effective_limit,
                    "reason": "final_projection_over_budget",
                }),
            );
            return Err(StreamFailure {
                kind: StreamFailureKind::ProviderError,
                status: None,
                detail: Some(format!(
                    "{CONTEXT_PREFLIGHT_STOP_PREFIX}final provider projection exceeds the configured context budget"
                )),
                bytes_received: 0,
                events_received: 0,
                partial_event_bytes: 0,
            });
        }
    }
    if let Some(capacity) = context_output_capacity {
        output_token_limit = output_token_limit.map(|limit| limit.min(capacity.max(1)));
    }
    {
        let mut buffer = buffer.lock().await;
        buffer.output_token_limit = output_token_limit;
    }
    let textual_contract_tokens =
        if allow_tools && !matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) {
            aligned_messages
                .iter()
                .filter_map(|message| {
                    (message.get("role").and_then(serde_json::Value::as_str) == Some("system"))
                        .then(|| message.get("content").and_then(serde_json::Value::as_str))
                        .flatten()
                })
                .filter_map(|content| content.find("# Tool Format").map(|start| &content[start..]))
                .map(count_tokens)
                .sum::<u32>() as usize
        } else {
            0
        };
    let mut payload = if chatgpt_plan {
        chatgpt_stream_payload(
            model,
            &aligned_messages,
            &native_tool_schemas,
            profile.as_ref(),
            thinking_mode,
        )
    } else if messages_api {
        crate::network::anthropic_messages::request_payload(
            model,
            &aligned_messages,
            &native_tool_schemas,
            output_token_limit.unwrap_or(max_tokens),
            true,
        )
        .map_err(|error| StreamFailure {
            kind: StreamFailureKind::ProviderError,
            status: None,
            detail: Some(format!("Messages history could not be serialized: {error}")),
            bytes_received: 0,
            events_received: 0,
            partial_event_bytes: 0,
        })?
    } else if responses_api {
        let mut payload = serde_json::json!({
            "model": model,
            "stream": true,
            "input": responses_input_from_messages(&aligned_messages),
        });
        if let Some(limit) = output_token_limit {
            payload["max_output_tokens"] = serde_json::json!(limit);
        }
        apply_responses_generation_options(&mut payload, profile.as_ref(), thinking_mode);
        apply_responses_sampling_options(&mut payload, profile.as_ref());
        if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative)
            && allow_tools
            && !native_tool_schemas.is_empty()
        {
            payload["tools"] =
                serde_json::Value::Array(responses_tool_schemas(&native_tool_schemas));
            payload["tool_choice"] = serde_json::json!("auto");
        }
        payload
    } else {
        let mut payload = serde_json::json!({
            "model": model,
            "stream": true,
            "stream_options": {
                "include_usage": true
            },
        });
        payload["messages"] = serde_json::Value::Array(aligned_messages);

        apply_output_token_limit(&mut payload, output_token_field, output_token_limit);

        apply_profile_generation_options(&mut payload, profile.as_ref(), thinking_mode);
        bound_wire_thinking_budget(&mut payload, output_token_limit);
        apply_profile_sampling_options(&mut payload, profile.as_ref());

        // Only send `frequency_penalty` when the profile sets it: backends
        // such as Splash reject the historical injected 0.3 default as an
        // unsupported output transformation.
        apply_frequency_penalty(&mut payload, profile.as_ref(), url);
        if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) {
            // A recovery turn may legitimately be the final answer for a
            // read-only task. Keep tools available, but do not require a tool call
            // after the recovery prompt explicitly asks for prose when no action
            // remains.
            apply_api_native_tools(&mut payload, native_tool_schemas.clone(), allow_tools);
        }
        payload
    };

    if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) {
        // A recovery turn may legitimately be the final answer for a
        // read-only task. Keep tools available, but do not require a tool call
        // after the recovery prompt explicitly asks for prose when no action
        // remains.
        if !responses_api && !messages_api {
            apply_api_native_tools(&mut payload, native_tool_schemas.clone(), allow_tools);
        }
        request_event!(
            "mcp.native_schema_selection",
            serde_json::json!({
                "available": mcp_selection.available,
                "selected": mcp_selection.selected,
                "requested": mcp_selection.requested,
                "relevant": mcp_selection.relevant,
                "previously_used": mcp_selection.previously_used,
                "admitted_by": mcp_selection.admitted_by,
                "fallback": mcp_selection.fallback,
                "omitted": mcp_selection.omitted,
                "omitted_names": mcp_selection.omitted_names,
                "reserved_servers": mcp_selection.reserved_servers,
                "rejected_reservations": mcp_selection.rejected_reservations,
                "selected_names": mcp_selection.selected_names,
                "max": crate::tools::MAX_MCP_NATIVE_SCHEMAS,
                "mcp_schema_bytes": mcp_selection.mcp_schema_bytes,
                "mcp_schema_budget_bytes": mcp_selection.mcp_schema_budget_bytes,
                "schema_budget_exhausted": mcp_selection.schema_budget_exhausted,
                "allow_tools": allow_tools,
                "phase": format!("{:?}", mcp_selection.phase),
                "builtin_available": mcp_selection.builtin_available,
                "builtin_selected": mcp_selection.builtin_selected,
                "withheld_builtin_names": mcp_selection.withheld_builtin_names,
            }),
        );
    }

    if !chatgpt_plan {
        apply_provider_parallel_tool_call_policy(&mut payload, api_protocol, allow_tools);
    }
    apply_openrouter_session_affinity(&mut payload, url, expected_session_id);
    if chatgpt_plan {
        payload["prompt_cache_key"] = serde_json::json!(request_session_id);
    }
    // Quiet requests are side requests unless a subagent makes them.
    apply_fast_service_tier(&mut payload, chatgpt_plan, fast_mode, !quiet || subagent);
    let requested_service_tier = payload.get("service_tier").cloned();

    // Count the schemas selected for the request, not one payload field: a
    // ChatGPT-plan request carries them in an input item, and reading
    // `tools` reported zero for every such request.
    let tool_count = if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) {
        if allow_tools {
            native_tool_schemas.len()
        } else {
            0
        }
    } else if allow_tools {
        tool_surface.total()
    } else {
        0
    };
    let tool_mode = if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) {
        "native"
    } else {
        "textual"
    };
    let tool_protocol_name = match tool_protocol {
        crate::config::ToolProtocol::Json => "json",
        crate::config::ToolProtocol::Native => "native",
        crate::config::ToolProtocol::ApiNative => "api_native",
    };
    buffer.lock().await.performance.schema_us = crate::benchmark::elapsed_us(request_started);
    let serialization_started = std::time::Instant::now();
    let payload_bytes = serde_json::to_vec(&payload).map_err(|error| StreamFailure {
        kind: StreamFailureKind::ProviderError,
        status: None,
        detail: Some(format!("failed to serialize request payload: {error}")),
        bytes_received: 0,
        events_received: 0,
        partial_event_bytes: 0,
    })?;
    buffer.lock().await.performance.serialization_us =
        crate::benchmark::elapsed_us(serialization_started);
    let payload_byte_count = payload_bytes.len();
    let (verbose_network_logging, capture_provider_payloads, attempt_turn_id, attempt_round) = {
        let app = state.lock().await;
        (
            app.config.debug_verbose_network_logging,
            app.config.capture_provider_payloads,
            app.active_turn_id.clone(),
            app.provider_request_round,
        )
    };
    crate::dbg_log_for_session!(
        request_session_id,
        "{}",
        request_debug_log_line(
            verbose_network_logging,
            &request_log_summary_with_protocol(
                model,
                message_count,
                tool_count,
                payload_byte_count,
                tool_mode,
                tool_protocol_name,
                tool_surface.builtin,
                tool_schema_tokens_for_protocol(
                    tool_protocol,
                    &native_tool_schemas,
                    textual_contract_tokens,
                ),
                textual_contract_tokens,
            ),
            &payload,
        )
    );

    let parallel_tool_calls_fallback_payload_bytes = payload
        .get("parallel_tool_calls")
        .is_some()
        .then(|| {
            let mut fallback_payload = payload.clone();
            fallback_payload
                .as_object_mut()
                .expect("request payload is an object")
                .remove("parallel_tool_calls");
            serde_json::to_vec(&fallback_payload).ok()
        })
        .flatten();
    let copilot_headers = copilot.then(|| {
        crate::provider_auth::github_copilot::request_headers(&payload, expected_session_id)
    });
    let request_start_time = std::time::Instant::now();
    // The side of a prompt-cache miss cannot be told from token counts alone:
    // record how much of this request repeats the previous one's leading items.
    request_event!(
        "provider.request_prefix",
        request_prefix_report(&request_session_id, &payload),
    );

    // Captured only on request: a turn must not hold a second copy of a
    // multi-megabyte payload that nobody asked to keep.
    let captured_request_payload = capture_provider_payloads.then(|| payload.clone());
    drop(payload);
    let tool_schema_tokens = tool_schema_tokens_for_protocol(
        tool_protocol,
        &native_tool_schemas,
        textual_contract_tokens,
    );

    if let Some((configured, provider)) = profile
        .as_ref()
        .and_then(crate::config::ModelProfile::context_window_mismatch)
    {
        request_event!(
            "context.window_mismatch",
            serde_json::json!({
                "model": model,
                "configured_context_window": configured,
                "provider_context_window": provider,
                "effective_context_window": provider,
                "action": "clamped_to_provider",
            }),
        );
    }

    request_event!(
        "context.request_composition",
        serde_json::json!({
            "model": model,
            "tool_mode": tool_mode,
            "tool_protocol": tool_protocol_name,
            "messages": message_count,
            "tools": tool_count,
            "available_builtin_tools": tool_surface.builtin,
            "available_mcp_tools": tool_surface.mcp,
            "available_agent_tools": tool_surface.agent,
            "builtin_schema_bytes": mcp_selection.builtin_schema_bytes,
            "mcp_schema_bytes": mcp_selection.mcp_schema_bytes,
            "mcp_schema_budget_bytes": mcp_selection.mcp_schema_budget_bytes,
            "schema_budget_exhausted": mcp_selection.schema_budget_exhausted,
            "payload_bytes": payload_byte_count,
            "tool_schema_tokens": tool_schema_tokens,
            "textual_contract_tokens": textual_contract_tokens,
            "estimated_prompt_tokens": estimated_prompt_tokens,
            "accounted_prompt_tokens": accounted_prompt_tokens,
            "total_estimated_prompt_tokens": accounted_prompt_tokens,
            "provider_overhead_margin": provider_overhead_margin,
            "output_token_field": output_token_limit.map(|_| output_token_field),
            "output_token_limit": output_token_limit,
            "tool_output_limit_override": tool_output_limit_override,
            "context_output_capacity": context_output_capacity,
            "output_token_limit_source":
                if tool_output_limit_override.is_some() {
                    "adaptive_profile_tool"
                } else if allow_tools
                    && profile
                        .as_ref()
                        .is_some_and(|p| p.verified_tool_output_ceiling().is_some())
                {
                    "profile_tool"
                } else if profile.as_ref().is_some_and(|p| {
                    p.max_output_tokens.is_some() || p.max_tokens.is_some()
                }) {
                    "profile"
                } else if output_token_limit.is_some() {
                    "client_safety"
                } else {
                    "provider_default"
                },
            "soft_context_target": profile.as_ref().map(|p| p.context_budget().soft_context_target),
            "hard_effective_limit": profile.as_ref().map(|p| p.context_budget().hard_effective_limit),
            "context_window": profile.as_ref().map(|p| p.context_budget().context_window),
            "configured_context_window": profile.as_ref().and_then(|p| p.context_window),
            "provider_context_window": profile.as_ref().and_then(|p| p.provider_context_window),
            "context_window_mismatch": profile.as_ref().and_then(|p| p.context_window_mismatch()).map(|(configured, provider)| serde_json::json!({
                "configured": configured,
                "provider": provider,
                "action": "clamped_to_provider"
            })),
            "thinking_budget": thinking_budget,
            "thinking_budget_wire_supported": profile.as_ref().map(|p| p.supports_thinking_budget_wire()),
            "minimum_answer_tokens": profile.as_ref().map(|p| p.context_budget().minimum_answer_tokens),
            "openrouter_session_affinity": is_openrouter_endpoint(url)
                && bounded_openrouter_session_id(expected_session_id).is_some(),
        }),
    );

    request_event!(
        "provider.request_start",
        serde_json::json!({
            "model": model,
            "tool_mode": tool_mode,
            "tool_protocol": tool_protocol_name,
            "messages": message_count,
            "tools": tool_count,
            "payload_bytes": payload_byte_count,
            "tool_schema_tokens": tool_schema_tokens,
            "textual_contract_tokens": textual_contract_tokens,
            "estimated_prompt_tokens": estimated_prompt_tokens,
            "accounted_prompt_tokens": accounted_prompt_tokens,
            "total_estimated_prompt_tokens": accounted_prompt_tokens,
            "provider_overhead_margin": provider_overhead_margin,
            "tool_schema_phase": format!("{:?}", mcp_selection.phase),
            "builtin_tools": if matches!(tool_protocol, crate::config::ToolProtocol::ApiNative) {
                mcp_selection.builtin_selected
            } else {
                tool_surface.builtin
            },
            "available_builtin_tools": tool_surface.builtin,
            "available_mcp_tools": tool_surface.mcp,
            "available_agent_tools": tool_surface.agent,
            "builtin_schema_bytes": mcp_selection.builtin_schema_bytes,
            "mcp_schema_bytes": mcp_selection.mcp_schema_bytes,
            "mcp_schema_budget_bytes": mcp_selection.mcp_schema_budget_bytes,
            "schema_budget_exhausted": mcp_selection.schema_budget_exhausted,
            "openrouter_session_affinity": is_openrouter_endpoint(url)
                && bounded_openrouter_session_id(expected_session_id).is_some(),
        }),
    );

    let resolved_url = resolve_endpoint_url(profile.as_ref(), url, responses_api);

    let api_key = if let Some(profile) = profile.as_ref() {
        let credential = tokio::select! {
            _ = cancel_token.cancelled() => return Err(StreamFailure::new(StreamFailureKind::Cancelled)),
            result = tokio::time::timeout(
                // Long enough to answer an operating system password prompt
                // for the credential store; 30 seconds failed the turn while
                // the prompt was still open. A detached owner cannot show the
                // prompt and fails within seconds instead (#2021).
                crate::provider_auth::credential_resolution_timeout(),
                crate::provider_auth::resolve_profile_credential(profile),
            ) => match result {
                Err(_) => return Err(StreamFailure {
                    kind: StreamFailureKind::ProviderError,
                    status: None,
                    detail: Some(if crate::provider_auth::credential_prompts_allowed() {
                        "credential resolution timed out before the provider request was sent; if the operating system asked for a password to unlock the credential store, answer it and retry"
                    } else {
                        "credential resolution timed out before the provider request was sent; this background session cannot answer an operating system password prompt, so open `rustcode` in a terminal once or sign in again with /login, then retry"
                    }.to_owned()),
                    bytes_received: 0,
                    events_received: 0,
                    partial_event_bytes: 0,
                }),
                Ok(Err(error)) => return Err(StreamFailure {
                    kind: StreamFailureKind::ProviderError,
                    status: None,
                    detail: Some(format!("credential resolution failed before the provider request was sent: {error:#}")),
                    bytes_received: 0,
                    events_received: 0,
                    partial_event_bytes: 0,
                }),
                Ok(Ok(key)) => key,
            }
        };
        if profile.credential.is_some() && credential.is_none() {
            return Err(StreamFailure {
                kind: StreamFailureKind::ProviderError,
                status: None,
                detail: Some(
                    "the configured provider credential could not be resolved; no request was sent"
                        .to_owned(),
                ),
                bytes_received: 0,
                events_received: 0,
                partial_event_bytes: 0,
            });
        }
        credential
    } else {
        None
    };
    let chatgpt_client = if chatgpt_plan || copilot {
        Some(
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|error| StreamFailure {
                    kind: StreamFailureKind::ProviderError,
                    status: None,
                    detail: Some(format!(
                        "could not initialize the protected ChatGPT transport: {error}"
                    )),
                    bytes_received: 0,
                    events_received: 0,
                    partial_event_bytes: 0,
                })?,
        )
    } else {
        None
    };
    let (trace_session_id, assistant_turn) = {
        let s = state.lock().await;
        let assistant_turn = s
            .history
            .iter()
            .filter(|message| message.role == "assistant")
            .count()
            + 1;
        (request_session_id.clone(), assistant_turn)
    };
    // The trace is deliberately tied to the existing verbose network-debug
    // switch. Its Drop implementation flushes a bounded summary even when a
    // stream exits through a timeout, cancellation, or parse error.
    let mut stream_trace = ProviderStreamTrace::new(
        verbose_network_logging,
        &trace_session_id,
        model,
        assistant_turn,
    );

    let mut request_payload_bytes = payload_bytes;
    let chatgpt_turn_state = if chatgpt_plan {
        state.lock().await.provider_turn_state.clone()
    } else {
        None
    };
    let mut parallel_tool_calls_fallback_attempted = false;
    let mut attempt = 0usize;
    // The endpoint without its query: that is where a key travels, and the
    // row must be readable.
    let (attempt_endpoint_host, attempt_endpoint_path) = endpoint_parts(&resolved_url);
    let mut attempt_context = ProviderAttemptContext {
        thread_id: request_session_id.clone(),
        turn_id: attempt_turn_id,
        round: attempt_round,
        provider: provider_label(profile.as_ref()),
        model: model.to_owned(),
        endpoint_host: attempt_endpoint_host,
        endpoint_path: attempt_endpoint_path,
        capture_payloads: capture_provider_payloads,
        payload: captured_request_payload,
    };
    // The attempt in flight: a row is written when the guard is dropped, so
    // every exit from the loop below records exactly one attempt.
    let mut attempt_recorder: Option<ProviderAttempt>;
    let stream = loop {
        if cancel_token.is_cancelled() {
            return Err(StreamFailure::new(StreamFailureKind::Cancelled));
        }
        let request_client = chatgpt_client.as_ref().unwrap_or(client);
        let mut req = request_client
            .post(&resolved_url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(request_payload_bytes.clone());
        if let Some(headers) = &copilot_headers {
            req = req.headers(headers.clone());
        }
        if messages_api {
            req = req.header("anthropic-version", "2023-06-01");
        }
        if chatgpt_plan {
            // The session identity the Codex client sends with every request.
            for name in ["session-id", "thread-id", "x-client-request-id"] {
                req = req.header(name, request_session_id.as_str());
            }
            if let Some(turn_state) = chatgpt_turn_state.as_deref() {
                req = req.header(crate::network::CHATGPT_TURN_STATE_HEADER, turn_state);
            }
        }
        if let Some(ref key) = api_key {
            req = apply_api_key_headers(
                req,
                key,
                !chatgpt_plan
                    && !copilot
                    && profile.as_ref().is_some_and(|p| p.send_x_api_key_header()),
            );
        }
        // One row per actual send, retries included.
        attempt_recorder = Some(ProviderAttempt::start(
            &attempt_context,
            attempt + 1,
            request_payload_bytes.len(),
            &cancel_token,
        ));
        let send_result = retry::race_cancellable(
            tokio::time::timeout(retry::header_timeout_for_attempt(attempt), req.send()),
            &cancel_token,
        )
        .await;
        let send_result = match send_result {
            None => return Err(StreamFailure::new(StreamFailureKind::Cancelled)),
            Some(Err(_elapsed)) => {
                if let Some(recorder) = attempt_recorder.as_mut() {
                    recorder.fail("timeout");
                }
                // Nothing was received, so replaying is safe on every
                // profile, plan logins included; the next attempt waits
                // longer for a slow cold prompt (#2669).
                if attempt < retry::MAX_RETRIES {
                    let delay = retry::delay_for_attempt(attempt, 0);
                    crate::dbg_log_for_session!(
                        request_session_id,
                        "stream_request: timed out waiting for response headers (attempt {}/{}), backing off {}ms",
                        attempt + 1,
                        retry::MAX_RETRIES,
                        delay.as_millis()
                    );
                    // End the attempt before the backoff: its latency is the
                    // attempt's own, not the wait that follows it.
                    drop(attempt_recorder.take());
                    if retry::race_cancellable(tokio::time::sleep(delay), &cancel_token)
                        .await
                        .is_none()
                    {
                        return Err(StreamFailure::new(StreamFailureKind::Cancelled));
                    }
                    attempt += 1;
                    continue;
                }
                return Err(StreamFailure::new(StreamFailureKind::HeaderTimeout));
            }
            Some(Ok(r)) => r,
        };
        match send_result {
            Ok(resp) if resp.status().is_success() => {
                if let Some(recorder) = attempt_recorder.as_mut() {
                    recorder.headers(resp.status().as_u16());
                }
                stream_trace.response_headers(resp.status().as_u16());
                crate::dbg_log_for_session!(
                    request_session_id,
                    "stream_request: Received response status: {}",
                    resp.status()
                );
                request_event!(
                    "provider.response_headers",
                    serde_json::json!({
                        "model": model,
                        "status": resp.status().as_u16(),
                        "elapsed_ms": request_start_time.elapsed().as_millis() as u64,
                        "rate_limit_headers":
                            crate::provider_auth::rate_limit_header_pairs(resp.headers()),
                    }),
                );
                if chatgpt_plan
                    && let Some(limits) = crate::provider_auth::ProviderRateLimits::from_headers(
                        resp.headers(),
                        chrono::Utc::now().timestamp(),
                    )
                {
                    record_provider_rate_limits(&state, limits).await;
                }
                // Keep the first token of the turn, as the Codex client does:
                // the backend answers every request with a new one, and only
                // replaying the first keeps the turn on one route.
                if chatgpt_plan
                    && chatgpt_turn_state.is_none()
                    && let Some(turn_state) = resp
                        .headers()
                        .get(crate::network::CHATGPT_TURN_STATE_HEADER)
                        .and_then(|value| value.to_str().ok())
                {
                    let mut s = state.lock().await;
                    if s.provider_turn_state.is_none() {
                        s.provider_turn_state = Some(turn_state.to_owned());
                    }
                    request_event!(
                        "provider.turn_state",
                        serde_json::json!({ "outcome": "stored", "bytes": turn_state.len() }),
                    );
                }
                break resp
                    .bytes_stream()
                    .map(|r| r.map_err(std::io::Error::other))
                    .boxed();
            }
            Ok(resp) => {
                let status = resp.status();
                let code = status.as_u16();
                if let Some(recorder) = attempt_recorder.as_mut() {
                    recorder.headers(code);
                }
                stream_trace.response_headers(code);
                let server_wait = retry::server_wait(resp.headers(), chrono::Utc::now());
                let err_body = match retry::race_cancellable(resp.text(), &cancel_token).await {
                    None => return Err(StreamFailure::new(StreamFailureKind::Cancelled)),
                    Some(body) => body.unwrap_or_default(),
                };
                if let Some(recorder) = attempt_recorder.as_mut() {
                    recorder.progress(0, err_body.len());
                    recorder.provider_message(&err_body);
                }
                if !parallel_tool_calls_fallback_attempted
                    && let Some(fallback_payload_bytes) =
                        parallel_tool_calls_fallback_payload_bytes.as_ref()
                    && is_parallel_tool_calls_rejection(code, &err_body)
                {
                    crate::dbg_log_for_session!(
                        request_session_id,
                        "stream_request: provider rejected parallel_tool_calls; retrying without optional field"
                    );
                    request_event!(
                        "provider.parallel_tool_calls_fallback",
                        serde_json::json!({
                            "model": model,
                            "status": code,
                            "action": "retry_without_optional_field",
                        }),
                    );
                    request_payload_bytes = fallback_payload_bytes.clone();
                    // The captured body must be the one actually sent.
                    if let Some(object) = attempt_context
                        .payload
                        .as_mut()
                        .and_then(serde_json::Value::as_object_mut)
                    {
                        object.remove("parallel_tool_calls");
                    }
                    parallel_tool_calls_fallback_attempted = true;
                    drop(attempt_recorder.take());
                    continue;
                }
                if !chatgpt_plan
                    && retry::is_retryable_status(code)
                    && attempt < retry::MAX_RETRIES
                    && let Ok(delay) = retry::delay_with_server_wait(attempt, code, server_wait)
                {
                    crate::dbg_log_for_session!(
                        request_session_id,
                        "stream_request: retryable status {} (attempt {}/{}), backing off {}ms (provider asked {:?})",
                        status,
                        attempt + 1,
                        retry::MAX_RETRIES,
                        delay.as_millis(),
                        server_wait
                    );
                    drop(attempt_recorder.take());
                    if retry::race_cancellable(tokio::time::sleep(delay), &cancel_token)
                        .await
                        .is_none()
                    {
                        return Err(StreamFailure::new(StreamFailureKind::Cancelled));
                    }
                    attempt += 1;
                    continue;
                }
                crate::dbg_log_for_session!(
                    request_session_id,
                    "stream_request: Request failed with status {} (error_body_bytes={})",
                    status,
                    err_body.len()
                );
                return Err(StreamFailure {
                    kind: StreamFailureKind::ProviderError,
                    status: Some(code),
                    detail: Some(if copilot {
                        match code { 401 => "Copilot rejected the GitHub credential; reconnect with /login github-copilot new (refresh gh auth login first for CLI credentials).".into(), 403 => "Copilot access or this model is disabled; check your plan and organization policy, then /refresh github-copilot.".into(), 404 => "Copilot no longer offers this model endpoint; /refresh github-copilot and select an available model.".into(), _ => err_body }
                    } else if let Some(note) = retry::server_wait_note(server_wait) {
                        format!("{err_body}\n\n{note}")
                    } else {
                        err_body
                    }),
                    bytes_received: 0,
                    events_received: 0,
                    partial_event_bytes: 0,
                });
            }
            Err(e) => {
                if let Some(recorder) = attempt_recorder.as_mut() {
                    recorder.fail(if e.is_timeout() {
                        "timeout"
                    } else if e.is_connect() {
                        "connect"
                    } else {
                        "stream"
                    });
                    recorder.provider_message(&format!("{e}"));
                }
                // Also for ChatGPT plans: no response arrived, so nothing ran,
                // and one reset connection ended the whole turn (session
                // 01a16b37, "Connection reset by peer" after 16 rounds).
                if retry::is_retryable_transport(&e) && attempt < retry::MAX_RETRIES {
                    let delay = retry::delay_for_attempt(attempt, 0);
                    crate::dbg_log_for_session!(
                        request_session_id,
                        "stream_request: transient network error (attempt {}/{}), backing off {}ms: {}",
                        attempt + 1,
                        retry::MAX_RETRIES,
                        delay.as_millis(),
                        e
                    );
                    drop(attempt_recorder.take());
                    if retry::race_cancellable(tokio::time::sleep(delay), &cancel_token)
                        .await
                        .is_none()
                    {
                        return Err(StreamFailure::new(StreamFailureKind::Cancelled));
                    }
                    attempt += 1;
                    continue;
                }
                let kind = if e.is_timeout() || e.is_connect() {
                    StreamFailureKind::ConnectTimeout
                } else {
                    StreamFailureKind::ProviderError
                };
                let mut msg = format!("Request failed: {e}");
                let mut src = std::error::Error::source(&e);
                while let Some(cause) = src {
                    msg.push_str(&format!(": {cause}"));
                    src = cause.source();
                }
                return Err(StreamFailure {
                    kind,
                    status: None,
                    detail: Some(msg),
                    bytes_received: 0,
                    events_received: 0,
                    partial_event_bytes: 0,
                });
            }
        }
    };

    let wrapped = StreamReader::new(stream);
    let mut reader = BufReader::with_capacity(4096, wrapped);
    let mut line_buf = String::with_capacity(4096);
    let mut in_reasoning = false;
    if !quiet {
        // Until this response reasons, nothing it says is a summary.
        let mut s = state.lock().await;
        if expected_session_id.is_none_or(|expected| s.active_session_id == expected) {
            s.history.set_reasoning_summary(false);
        }
    }
    let mut finish_reason: Option<String> = None;
    let mut responses_completed = false;
    let mut stream_bytes_received = 0usize;
    let mut stream_events_received = 0usize;

    let mut accumulators = ToolAccumulatorSet::default();
    let mut response_call_ids = HashMap::new();
    let mut response_argument_deltas = HashSet::new();
    let mut messages_stream = crate::network::anthropic_messages::MessagesStream::default();
    let mut tool_argument_limit_reached = false;
    let mut reasoning_detector = super::super::loop_detect::ReasoningLoopDetector::default();

    crate::dbg_log_for_session!(
        request_session_id,
        "stream_request: Starting SSE stream read loop"
    );
    // Absolute progress deadlines anchored at headers. Keep-alive blank /
    // comment lines carry no meaningful event and must not extend them: the
    // per-fill timeout inside `read_sse_line_with_state` still tolerates a
    // slow partial line, but these bounds fire even while the wire stays
    // active. Without them a provider (or proxy) emitting periodic blank
    // lines could stall the first event forever.
    let stream_start = tokio::time::Instant::now();
    let first_event_deadline = stream_start + first_event_timeout;
    let mut last_progress = stream_start;
    loop {
        if cancel_token.is_cancelled() {
            crate::dbg_log_for_session!(
                request_session_id,
                "stream_request: Stream reading cancelled via token (events={stream_events_received}, bytes={stream_bytes_received})"
            );
            return Err(StreamFailure {
                kind: StreamFailureKind::Cancelled,
                status: None,
                detail: Some(format!(
                    "SSE stream cancelled with {stream_events_received} events after {stream_bytes_received} bytes"
                )),
                bytes_received: stream_bytes_received,
                events_received: stream_events_received,
                partial_event_bytes: line_buf.len(),
            });
        }

        // Absolute deadline for this read (see `sse_progress_deadline`):
        // keep-alive blank/comment lines never move these markers.
        let absolute_deadline = sse_progress_deadline_with_timeouts(
            first_event_deadline,
            last_progress,
            stream_events_received,
            stream_idle_timeout,
        );

        tokio::select! {
            r = tokio::time::timeout_at(
                absolute_deadline,
                read_sse_line_with_state(
                    &mut reader,
                    &mut line_buf,
                    stream_events_received == 0,
                    if stream_events_received == 0 {
                        first_event_timeout
                    } else {
                        stream_idle_timeout
                    },
                ),
            ) => {
                let r = match r {
                    Err(_) => {
                        let past_first_deadline = stream_events_received == 0
                            && tokio::time::Instant::now() >= first_event_deadline;
                        let kind = if past_first_deadline {
                            StreamFailureKind::FirstEventTimeout
                        } else {
                            StreamFailureKind::StreamIdleTimeout
                        };
                        crate::dbg_log_for_session!(request_session_id,
                            "stream_request: SSE absolute progress deadline elapsed ({kind}, events={stream_events_received}, bytes={stream_bytes_received})"
                        );
                        request_event!(
                            "stream.progress_deadline",
                            serde_json::json!({
                                "model": model,
                                "kind": kind.to_string(),
                                "events_received": stream_events_received,
                                "bytes_received": stream_bytes_received,
                                "partial_event_bytes": line_buf.len(),
                                "elapsed_ms": stream_start.elapsed().as_millis() as u64,
                            }),
                        );
                        return Err(StreamFailure {
                            kind,
                            status: None,
                            detail: Some(format!(
                                "SSE stream {kind} with {stream_events_received} events after {stream_bytes_received} bytes"
                            )),
                            bytes_received: stream_bytes_received,
                            events_received: stream_events_received,
                            partial_event_bytes: line_buf.len(),
                        });
                    }
                    Ok(inner) => inner,
                };
                match r {
                    Ok(0) => {
                        crate::dbg_log_for_session!(request_session_id,"stream_request: SSE stream read EOF (0 bytes)");
                        if finish_reason.is_none() {
                            return Err(StreamFailure {
                                kind: StreamFailureKind::PrematureEof,
                                status: None,
                                detail: None,
                                bytes_received: stream_bytes_received,
                                events_received: stream_events_received,
                                partial_event_bytes: 0,
                            });
                        }
                        break;
                    }
                    Ok(_) => {
                        stream_bytes_received += line_buf.len();
                        if let Some(recorder) = attempt_recorder.as_mut() {
                            recorder.progress(stream_events_received, stream_bytes_received);
                        }
                        let trimmed = line_buf.trim();
                        if trimmed == "data: [DONE]" {
                            if (responses_api && !responses_completed) || (messages_api && !messages_stream.completed) {
                                return Err(StreamFailure {
                                    kind: StreamFailureKind::PrematureEof,
                                    status: None,
                                    detail: Some(
                                        "Provider SSE stream ended with [DONE] before its completion event"
                                            .to_owned(),
                                    ),
                                    bytes_received: stream_bytes_received,
                                    events_received: stream_events_received,
                                    partial_event_bytes: 0,
                                });
                            }
                            buffer.lock().await.termination =
                                Some(StreamTermination::ProviderStop);
                            line_buf.clear();
                            break;
                        }
                        if let Some(json_str) = parse_sse_line(trimmed) {
                            if let Ok(value) = serde_json::from_str::<serde_json::Value>(json_str) {
                                stream_events_received += 1;
                                if let Some(recorder) = attempt_recorder.as_mut() {
                                    recorder.progress(stream_events_received, stream_bytes_received);
                                }
                                let generated_delta = value.pointer("/choices/0/delta").is_some_and(|delta| {
                                    ["content", "reasoning_content", "reasoning"].iter().any(|key| delta.get(key).and_then(serde_json::Value::as_str).is_some_and(|text| !text.is_empty()))
                                        || delta.get("tool_calls").and_then(serde_json::Value::as_array).is_some_and(|calls| !calls.is_empty())
                                }) || value.get("type").and_then(serde_json::Value::as_str).is_some_and(|kind| kind.ends_with(".delta"))
                                    && value.get("delta").is_some_and(|delta| delta.as_str().is_none_or(|text| !text.is_empty()));
                                if generated_delta {
                                    buffer.lock().await.performance.ttft_us.get_or_insert_with(|| crate::benchmark::elapsed_us(request_started));
                                }
                                // Only meaningful events move the progress
                                // markers: keep-alive blank/comment lines and
                                // unparsable payloads must not extend the
                                // absolute first-event / idle budgets.
                                last_progress = tokio::time::Instant::now();
                                stream_trace.record(line_buf.len(), &value);
                                if responses_api
                                    && value.get("type").and_then(serde_json::Value::as_str)
                                        .is_some_and(|kind| matches!(kind, "response.completed" | "response.incomplete"))
                                {
                                    responses_completed = true;
                                    // The tier the provider served, next to the one asked
                                    // for, so fast mode can be checked from the log (#2582).
                                    if let Some(served) = served_service_tier(&value) {
                                        request_event!(
                                            "provider.service_tier",
                                            serde_json::json!({
                                                "requested": requested_service_tier,
                                                "served": served,
                                            }),
                                        );
                                        state.lock().await.note_served_service_tier(requested_service_tier.as_ref(), served);
                                    }
                                }
                                if chatgpt_plan
                                    && let Some(limits) = value
                                        .get("rate_limits")
                                        .or_else(|| value.pointer("/response/rate_limits"))
                                        .and_then(|rate_limits| {
                                            crate::provider_auth::ProviderRateLimits::from_json(
                                                rate_limits,
                                                chrono::Utc::now().timestamp(),
                                            )
                                        })
                                {
                                    record_provider_rate_limits(&state, limits).await;
                                }
                                if responses_api
                                    && matches!(
                                        value.get("type").and_then(|v| v.as_str()),
                                        Some("response.failed" | "error")
                                    )
                                {
                                    let mut raw = value.clone();
                                    if let Some(response) = raw.get_mut("response").and_then(|r| r.as_object_mut()) {
                                        response.retain(|key, _| matches!(key.as_str(), "error" | "status" | "incomplete_details" | "id"));
                                    }
                                    crate::dbg_log_for_session!(request_session_id, "stream_request: provider failure event: {raw}");
                                }
                                let val = if responses_api {
                                    normalize_responses_event(
                                        &value,
                                        &mut response_call_ids,
                                        &mut response_argument_deltas,
                                    )
                                    .unwrap_or_else(|| serde_json::json!({}))
                                } else if messages_api {
                                    messages_stream.normalize(&value).unwrap_or_else(|| serde_json::json!({}))
                                } else {
                                    value
                                };
                                if let Some(error) = val.get("error") {
                                    return Err(stream_error_from_event(
                                        error,
                                        stream_bytes_received,
                                        stream_events_received,
                                    ));
                                }
                                if let Some(choices) = val.get("choices").and_then(|c| c.as_array())
                                    && !choices.is_empty() {
                                        let provider_stop = choices[0]
                                            .get("finish_reason")
                                            .and_then(|f| f.as_str())
                                            == Some("stop");
                                        if let Some(fr) = choices[0].get("finish_reason").and_then(|f| f.as_str()) {
                                            finish_reason = Some(fr.to_string());
                                        }
                                         let delta = choices[0].get("delta");
                                         let reasoning = delta
                                             .and_then(|d| {
                                                 d.get("reasoning")
                                                     .or_else(|| d.get("reasoning_content"))
                                                     .or_else(|| d.get("thought"))
                                                     .or_else(|| d.get("thinking"))
                                             })
                                             .and_then(|r| r.as_str());
                                         let reasoning_flag = |key: &str| {
                                             delta
                                                 .and_then(|d| d.get(key))
                                                 .and_then(serde_json::Value::as_bool)
                                                 .unwrap_or(false)
                                         };
                                         let reasoning_is_summary = reasoning_flag("reasoning_summary");
                                         // A paragraph break between summary parts means
                                         // nothing before any reasoning text.
                                         let reasoning = reasoning.filter(|_| {
                                             in_reasoning || !reasoning_flag("reasoning_separator")
                                         });
                                         let content = delta
                                             .and_then(|d| d.get("content").or_else(|| d.get("text")))
                                             .and_then(|c| c.as_str());

                                         if let Some(tool_calls) = delta.and_then(|d| d.get("tool_calls")).and_then(|t| t.as_array()) {
                                             for tc in tool_calls {
                                                 let idx = accumulators.add_delta(tc);
                                                 buffer.lock().await.native_tool_call_checkpoint = accumulators.checkpoints();
                                                 let acc = &accumulators.calls[idx];
                                                 tool_argument_limit_reached |= acc.arguments_overflowed;
                                                 if !quiet && !acc.name.is_empty() {
                                                     let parsed_args = parse_speculative_arguments(&acc.arguments);
                                                     let id_opt = if acc.id.is_empty() { None } else { Some(acc.id.as_str()) };
                                                     let mut s = state.lock().await;
                                                     if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                         return Ok(None);
                                                     }
                                                     s.update_speculative_live_tool_call(id_opt, &acc.name, &parsed_args);
                                                 }
                                             }
                                         }
                                         if tool_argument_limit_reached {
                                             finish_reason = Some("tool_arguments_limit".to_string());
                                             line_buf.clear();
                                             break;
                                         }

                                         let mut chunk = String::new();
                                        let mut reasoning_loop_cut = false;
                                        let mut reasoning_budget_cut = false;
                                        if let Some(r_token) = reasoning {
                                            if !in_reasoning {
                                                in_reasoning = true;
                                                let started = std::time::Instant::now();
                                                {
                                                    let mut buffer = buffer.lock().await;
                                                    // A later reasoning segment means the prior
                                                    // content boundary is no longer final.
                                                    buffer.final_answer_boundary =
                                                        super::super::stream::FinalAnswerBoundary::None;
                                                    buffer.provider_final_answer_state =
                                                        super::super::stream::ProviderFinalAnswerState::None;
                                                    buffer.thought_started_at = Some(started);
                                                }
                                                if !quiet {
                                                    let mut s = state.lock().await;
                                                    if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                        return Ok(None);
                                                    }
                                                    s.current_thought_started_at = Some(started);
                                                    s.history.set_reasoning_summary(reasoning_is_summary);
                                                }
                                                chunk.push_str("<think>\n");
                                            }
                                            let used_tokens =
                                                buffer.lock().await.thought_tokens_estimate();
                                            let bounded = bound_reasoning_chunk(
                                                r_token,
                                                used_tokens,
                                                thinking_budget,
                                            );
                                            let thought_delta = {
                                                let mut buffer = buffer.lock().await;
                                                buffer.thought_chars = buffer
                                                    .thought_chars
                                                    .saturating_add(bounded.text.len());
                                                let total = buffer.thought_tokens_estimate();
                                                let delta = total
                                                    .saturating_sub(buffer.thought_tokens);
                                                buffer.thought_tokens = total;
                                                delta
                                            };
                                            if !quiet {
                                                let mut s = state.lock().await;
                                                if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                    return Ok(None);
                                                }
                                                s.current_thought_tokens = s
                                                    .current_thought_tokens
                                                    .saturating_add(thought_delta);
                                            }
                                            chunk.push_str(&bounded.text);
                                            if let super::super::loop_detect::ReasoningLoopStatus::LoopDetected(reason) =
                                                reasoning_detector.feed_chunk(&bounded.text)
                                            {
                                                crate::dbg_log_for_session!(request_session_id,
                                                    "stream_request: reasoning loop detected ({reason}) — stopping stream cleanly"
                                                );
                                                request_event!(
                                                    "stream.reasoning_loop_cut",
                                                    serde_json::json!({ "reason": reason }),
                                                );
                                                finish_reason = Some("reasoning_loop".to_string());
                                                reasoning_loop_cut = true;
                                            }
                                            if bounded.budget_exhausted {
                                                crate::dbg_log_for_session!(request_session_id,
                                                    "stream_request: client reasoning budget reached ({} estimated tokens) — stopping stream cleanly",
                                                    thinking_budget.unwrap_or_default()
                                                );
                                                request_event!(
                                                    "stream.reasoning_budget_cut",
                                                    serde_json::json!({
                                                        "budget": thinking_budget,
                                                        "estimated_thought_tokens": used_tokens.saturating_add(thought_delta),
                                                    }),
                                                );
                                                finish_reason = Some("reasoning_budget".to_string());
                                                buffer.lock().await.termination =
                                                    Some(StreamTermination::ClientBudget);
                                                reasoning_budget_cut = true;
                                            }
                                        } else if let Some(c_token) = content {
                                            if in_reasoning {
                                                in_reasoning = false;
                                                {
                                                    let mut buffer = buffer.lock().await;
                                                    buffer.final_answer_boundary = super::super::stream::FinalAnswerBoundary::ReasoningClosed;
                                                    buffer.finish_thought();
                                                }
                                                if !quiet {
                                                    let mut s = state.lock().await;
                                                    if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                        return Ok(None);
                                                    }
                                                    if let Some(started) = s.current_thought_started_at.take() {
                                                        s.current_thought_time_ms = s
                                                            .current_thought_time_ms
                                                            .saturating_add(started.elapsed().as_millis() as u64);
                                                    }
                                                }
                                                chunk.push_str("\n</think>\n\n");
                                            }
                                            chunk.push_str(c_token);
                                        }
                                        if provider_stop {
                                            let mut buffer = buffer.lock().await;
                                            buffer.termination =
                                                Some(StreamTermination::ProviderStop);
                                            if reasoning.is_none() {
                                                // Some providers omit explicit reasoning deltas.
                                                // Their terminal prose response is still a closed
                                                // final-answer boundary.
                                                buffer.final_answer_boundary =
                                                    super::super::stream::FinalAnswerBoundary::ReasoningClosed;
                                                buffer.provider_final_answer_state =
                                                    super::super::stream::ProviderFinalAnswerState::Terminal;
                                            }
                                        }
                                        if !chunk.is_empty() {
                                            let tokens = (chunk.len() as f64 * crate::app::TOKENS_PER_CHAR_APPROX) as u32;
                                            let mut s = state.lock().await;
                                            if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                return Ok(None);
                                            }
                                            if let Some(ref mut tracker) = s.stream_tracker {
                                                tracker.tokens_so_far += tokens;
                                                tracker.record_chunk();
                                            }
                                            drop(s);

                                            buffer.lock().await.content.push_str(&chunk);
                                            if !quiet {
                                                let mut s = state.lock().await;
                                                if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                    return Ok(None);
                                                }
                                                s.append_current_response(&chunk);
                                                if s.raw_cli_mode {
                                                    use std::io::Write;
                                                    print!("{chunk}");
                                                    let _ = std::io::stdout().flush();
                                                }
                                            }
                                            if !quiet {
                                                let buf_content = { buffer.lock().await.content.clone() };
                                                if let Some((tool_name, tool_args)) = parse_speculative_text_tool_call(&buf_content) {
                                                    let mut s = state.lock().await;
                                                    if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                        return Ok(None);
                                                    }
                                                    s.update_speculative_live_tool_call(None, &tool_name, &tool_args);
                                                } else if let Some((tool_name, tool_args)) = parse_speculative_native_tool_call(&buf_content) {
                                                    let mut s = state.lock().await;
                                                    if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                        return Ok(None);
                                                    }
                                                    s.update_speculative_native_tool_call(&tool_name, &tool_args);
                                                }
                                            }
                                        }
                                        if reasoning_loop_cut || reasoning_budget_cut {
                                            line_buf.clear();
                                            break;
                                        }
                                    }
                                if let Some(usage) = val.get("usage") {
                                    let mut stream = buffer.lock().await;
                                    stream.performance.input_tokens = usage.get("prompt_tokens").and_then(serde_json::Value::as_u64);
                                    stream.performance.output_tokens = usage.get("completion_tokens").and_then(serde_json::Value::as_u64);
                                    stream.performance.cached_input_tokens = cache_usage_metrics(usage).0.map(u64::from);
                                }
                                // A subagent request is quiet but still logs its
                                // completion so its cost and cache use are visible
                                // (#2504); only the session's own request updates
                                // its token usage.
                                if let Some(usage) = val.get("usage").filter(|_| !quiet || subagent)
                                    && let (Some(p), Some(c), Some(t)) = (
                                        usage.get("prompt_tokens").and_then(|v| v.as_u64()),
                                        usage.get("completion_tokens").and_then(|v| v.as_u64()),
                                        usage.get("total_tokens").and_then(|v| v.as_u64()),
                                    ) {
                                        let (cached, cache_write_tokens, cache_discount) =
                                            cache_usage_metrics(usage);
                                        // The tokens this response reported, kept
                                        // on the attempt's row.
                                        if let Some(recorder) = attempt_recorder.as_mut() {
                                            recorder.usage(p, c, cached.map(u64::from));
                                        }
                                        let (provider_cache_status, provider_cache_reason) =
                                            provider_cache_observation(
                                                is_openrouter_endpoint(url),
                                                bounded_openrouter_session_id(
                                                    expected_session_id,
                                                )
                                                .is_some(),
                                                cached,
                                                cache_write_tokens,
                                            );
                                        let observed_reasoning_tokens = usage
                                            .get("completion_tokens_details")
                                            .and_then(|details| details.get("reasoning_tokens"))
                                            .and_then(|v| v.as_u64())
                                            .or_else(|| {
                                                usage
                                                    .get("reasoning_tokens")
                                                    .and_then(|v| v.as_u64())
                                            });
                                        let observed_answer_tokens = observed_reasoning_tokens
                                            .map(|reasoning| c.saturating_sub(reasoning));

                                        if !quiet {
                                            let mut s = state.lock().await;
                                            if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                                                return Ok(None);
                                            }
                                            s.current_token_usage = Some(TokenUsage {
                                                prompt_tokens: p as u32,
                                                completion_tokens: c as u32,
                                                total_tokens: t as u32,
                                                cached_tokens: cached,
                                                cache_write_tokens,
                                                cache_discount,
                                                reasoning_tokens: observed_reasoning_tokens
                                                    .map(|r| r as u32),
                                            });
                                        }

                                        let estimation_delta = if estimated_prompt_tokens > 0 {
                                            Some((p as i64) - (estimated_prompt_tokens as i64))
                                        } else {
                                            None
                                        };
                                        let estimation_delta_percent =
                                            prompt_estimation_delta_percent(estimated_prompt_tokens, p);

                                        request_event!(
                                            "provider.completion",
                                            serde_json::json!({
                                                "model": model,
                                                "subagent": subagent,
                                                "prompt_tokens": p,
                                                "completion_tokens": c,
                                                "total_tokens": t,
                                                "cached_tokens": cached,
                                                "cache_write_tokens": cache_write_tokens,
                                                "cache_discount": cache_discount,
                                                "provider_cache_status": provider_cache_status,
                                                "provider_cache_reason": provider_cache_reason,
                                                "openrouter_session_affinity": is_openrouter_endpoint(url)
                                                    && bounded_openrouter_session_id(expected_session_id)
                                                        .is_some(),
                                                "requested_max_output_tokens": output_token_limit,
                                                "requested_max_tokens": output_token_limit,
                                                "requested_thinking_budget": thinking_budget,
                                                "thinking_budget": thinking_budget,
                                                "requested_minimum_answer_tokens": profile
                                                    .as_ref()
                                                    .map(|p| p.context_budget().minimum_answer_tokens),
                                                "observed_reasoning_tokens": observed_reasoning_tokens,
                                                "observed_answer_tokens": observed_answer_tokens,
                                                "completion_limit_reached": output_token_limit
                                                    .is_some_and(|limit| c >= u64::from(limit)),
                                                "estimated_prompt_tokens": estimated_prompt_tokens,
                                                "accounted_prompt_tokens": accounted_prompt_tokens,
                                                "tool_schema_tokens": tool_schema_tokens,
                                                "total_estimated_prompt_tokens": accounted_prompt_tokens,
                                                "provider_overhead_margin": provider_overhead_margin,
                                                "estimation_delta": estimation_delta,
                                                "estimation_delta_percent": estimation_delta_percent,
                                                "elapsed_ms": request_start_time.elapsed().as_millis() as u64,
                                            }),
                                        );
                                    }
                            } else {
                                stream_trace.record_malformed(line_buf.len());
                                crate::dbg_log_for_session!(request_session_id,
                                    "stream_request: Failed to parse JSON from data payload (bytes={})",
                                    json_str.len()
                                );
                                return Err(StreamFailure {
                                    kind: StreamFailureKind::MalformedSse,
                                    status: None,
                                    detail: Some("invalid JSON data payload".to_string()),
                                    bytes_received: stream_bytes_received,
                                    events_received: stream_events_received,
                                    partial_event_bytes: 0,
                                });
                            }
                        }
                        line_buf.clear();
                    }
                    Err(e) => {
                        crate::dbg_log_for_session!(request_session_id,"stream_request: SSE read error: {}", e);
                        return Err(StreamFailure {
                            kind: e.kind(),
                            status: None,
                            detail: Some(e.to_string()),
                            bytes_received: stream_bytes_received,
                            events_received: stream_events_received,
                            partial_event_bytes: e.partial_event_bytes(),
                        });
                    }
                }
            }
            _ = cancel_token.cancelled() => {
                crate::dbg_log_for_session!(request_session_id,"stream_request: Cancelled via select branch (events={stream_events_received}, bytes={stream_bytes_received})");
                return Err(StreamFailure {
                    kind: StreamFailureKind::Cancelled,
                    status: None,
                    detail: Some(format!(
                        "SSE stream cancelled with {stream_events_received} events after {stream_bytes_received} bytes"
                    )),
                    bytes_received: stream_bytes_received,
                    events_received: stream_events_received,
                    partial_event_bytes: line_buf.len(),
                });
            }
        }
    }

    if in_reasoning {
        buffer.lock().await.finish_thought();
        if !quiet {
            let mut s = state.lock().await;
            if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                return Ok(None);
            }
            if let Some(started) = s.current_thought_started_at.take() {
                s.current_thought_time_ms = s
                    .current_thought_time_ms
                    .saturating_add(started.elapsed().as_millis() as u64);
            }
        }
        buffer.lock().await.content.push_str("\n</think>\n\n");
        if !quiet {
            let mut s = state.lock().await;
            if expected_session_id.is_some_and(|expected| s.active_session_id != expected) {
                return Ok(None);
            }
            s.append_current_response("\n</think>\n\n");
            if s.raw_cli_mode {
                use std::io::Write;
                print!("\n</think>\n\n");
                let _ = std::io::stdout().flush();
            }
        }
    }

    let (streamed_call_ids, native_tool_calls) = accumulators.into_tool_calls();

    if !native_tool_calls.is_empty() {
        // Responses emits `response.completed` for both text and function-call
        // output. The downstream turn runner uses `tool_calls` to distinguish
        // an actionable response from a final prose response.
        if finish_reason.is_none() || finish_reason.as_deref() == Some("stop") {
            finish_reason = Some("tool_calls".to_string());
        }
        crate::dbg_log_for_session!(
            request_session_id,
            "stream_request: preserving {} native tool call envelope(s)",
            native_tool_calls.len()
        );
        {
            let mut buf = buffer.lock().await;
            buf.tool_call_ids = streamed_call_ids;
            buf.native_tool_calls = native_tool_calls;
            buf.native_tool_call_checkpoint.clear();
        }
    }

    let mut buf = buffer.lock().await;
    buf.content = buf
        .content
        .trim_end_matches(char::is_whitespace)
        .to_string();
    crate::dbg_log_for_session!(
        request_session_id,
        "stream_request: Stream request loop ended. Total content: {} chars",
        buf.content.len()
    );
    // The attempt that carried this stream ends here; a stream that stops
    // early has already been classified by its guard.
    if let Some(mut recorder) = attempt_recorder.take() {
        recorder.completed(finish_reason.clone());
    }
    Ok(finish_reason)
}
