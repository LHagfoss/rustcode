use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::tool_socket::CallAnswer;

pub(super) async fn forward(
    tool: &str,
    args: &Value,
    cancel: &CancellationToken,
) -> Option<CallAnswer> {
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
    super::direct_usage::forward(tool, args, cancel).await
}
