use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::tool_socket::CallAnswer;

pub(super) async fn forward(
    caller: &str,
    tool: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Option<CallAnswer> {
    if super::direct_interrupt::outside_caller(caller)
        && let Some(answer) = super::direct_interrupt::forward(tool, args, cancel).await
    {
        return Some(answer);
    }
    if super::direct_interrupt::outside_caller(caller)
        && let Some(answer) = super::direct_start::forward(tool, args, cancel).await
    {
        return Some(answer);
    }
    if super::direct_interrupt::outside_caller(caller)
        && let Some(answer) = super::direct_message::forward(tool, args, cancel).await
    {
        return Some(answer);
    }
    if super::direct_interrupt::outside_caller(caller)
        && let Some(answer) = super::direct_status::forward(tool, args, cancel).await
    {
        return Some(answer);
    }
    if let Some(answer) = super::direct_projects::forward(tool, args, cancel).await {
        return Some(answer);
    }
    if let Some(answer) = super::direct_harnesses::forward(tool, args, cancel).await {
        return Some(answer);
    }
    if let Some(answer) = super::direct_threads::forward(tool, args, cancel).await {
        return Some(answer);
    }
    if let Some(answer) = super::direct_read::forward(tool, args, cancel).await {
        return Some(answer);
    }
    if let Some(answer) = super::direct_usage::forward(tool, args, cancel).await {
        return Some(answer);
    }
    super::direct_query::forward(tool, args, cancel).await
}
