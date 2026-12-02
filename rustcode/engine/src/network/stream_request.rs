use crate::app::AppState;
use std::sync::Arc;
use tokio::sync::Mutex;

use super::lifecycle::StreamFailure;
use super::retry;
use super::stream::StreamBuffer;

mod execute;
mod options;
mod responses;
mod sse;
mod telemetry;
mod tool_calls;
mod trace;

#[cfg(test)]
use execute::resolve_request_session_id;
use execute::stream_request_with_timeouts;
pub(crate) use options::*;
pub(crate) use responses::*;
use sse::*;
pub(crate) use telemetry::*;
pub(crate) use tool_calls::*;
use trace::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThinkingMode {
    Normal,
    BoundedRecovery,
    Disabled,
    /// Retry after the provider stopped at its output cap: lift RustCode's
    /// default cap to the profile's full completion budget and, when the
    /// stop produced nothing, lower the reasoning effort.
    OutputRecovery {
        reduce_reasoning: bool,
    },
}

impl ThinkingMode {
    /// Whether the profile's own reasoning settings apply to this request.
    pub(super) fn keeps_profile_reasoning(self) -> bool {
        matches!(self, Self::Normal | Self::OutputRecovery { .. })
    }
}

#[cfg(test)]
#[path = "stream_request_tests.rs"]
mod tests;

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
        None,
        false,
    )
    .await
}

/// [`stream_request`] on the named profile rather than the session's own.
/// A subagent runs on a profile it resolved by name at spawn; picking the
/// profile again from `url` and `model` would be ambiguous when several
/// profiles serve one model at one URL (#2334).
#[allow(clippy::too_many_arguments)]
pub(crate) async fn stream_request_for_profile(
    client: &reqwest::Client,
    state: Arc<Mutex<AppState>>,
    cancel_token: tokio_util::sync::CancellationToken,
    profile_name: Option<&str>,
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
        profile_name,
        true,
    )
    .await
}
