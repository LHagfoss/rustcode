//! The ACP side of `localhost_preview` (#2138), desktop control,
//! orchestration and Smart UI previews: each call becomes a request to a
//! client that has the session and advertised the capability
//! (`clientCapabilities._meta.rustcode.*`), carrying the session it came from
//! so the client can check that session's grant. The client is looked up on
//! every call ([`SessionClients::request`]), so it follows the session from
//! one connection to another.

use std::sync::Arc;

use agent_client_protocol::{ErrorCode, UntypedMessage};
use serde_json::Value;

use super::clients::{Capability, SessionClients};

/// The request params: the engine's `{"operation": …}` plus the session.
pub(crate) fn preview_request_params(session_id: &str, mut params: Value) -> Value {
    if let Some(object) = params.as_object_mut() {
        object.insert("sessionId".to_owned(), Value::String(session_id.to_owned()));
    }
    params
}

/// One kind of client request (`method`) on behalf of one session.
pub(crate) struct AcpClientRequests {
    clients: SessionClients,
    method: &'static str,
    need: Capability,
}

impl crate::preview::PreviewClient for AcpClientRequests {
    fn request(&self, params: Value) -> crate::preview::PreviewFuture {
        let clients = self.clients.clone();
        let (method, need) = (self.method, self.need);
        let params = preview_request_params(clients.session_id(), params);
        Box::pin(async move {
            // No app hosts the orchestration tools any more: the engine answers
            // what it can itself instead of failing the call (#3422). The app
            // stays first whenever one is attached.
            if method == crate::orchestration::METHOD
                && clients.requester(Some(Capability::Orchestration)).is_none()
            {
                return Ok(answer_locally(&clients, &params).await);
            }
            let message =
                UntypedMessage::new(method, params.clone()).map_err(|error| error.to_string())?;
            match clients.request(Some(need), message).await {
                Err(error) if repeats_after_drop(method, &params, &error) => {
                    retry_after_drop(&clients, method, need, params).await
                }
                answer => answer.map_err(|error| error.to_string()),
            }
        })
    }

    /// The call was dropped before its answer arrived: the app ends it there and
    /// then, instead of holding the links it waited on until they time out.
    fn call_cancelled(&self, call_id: &str) {
        if self.need != Capability::Orchestration {
            return;
        }
        let params = crate::orchestration::cancelled_params(self.clients.session_id(), call_id);
        let Ok(message) = UntypedMessage::new(crate::orchestration::CANCELLED_METHOD, params)
        else {
            return;
        };
        // Best effort: a client that cannot hear this answers a call nobody reads.
        if let Some(connection) = self.clients.requester(Some(Capability::Orchestration)) {
            let _ = connection.send_notification(message);
        }
    }
}

/// How long a call whose connection dropped waits for the app to reconnect.
const RECONNECT_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// Sends approval cards for engine-handled orchestration calls through the
/// session's client registry, waiting for a client to attach if none is connected.
fn permission_asker(clients: SessionClients) -> crate::orchestration::ask_user::Asker {
    Arc::new(move |mut request| {
        let clients = clients.clone();
        Box::pin(async move {
            request.session_id = clients.session_id().to_owned().into();
            let _waiting = crate::threads::status::waiting(clients.session_id());
            clients.request_approval(request).await.ok()
        })
    })
}

/// The engine's own answer to an orchestration call (`orchestration::local`).
async fn answer_locally(clients: &SessionClients, params: &Value) -> Value {
    let tool = params
        .get("tool")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let args = params
        .get("args")
        .cloned()
        .filter(Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    let cancel = tokio_util::sync::CancellationToken::new();
    crate::orchestration::local::answer_json_with_asker(
        clients.session_id(),
        &cancel,
        tool,
        &args,
        Some(permission_asker(clients.clone())),
    )
    .await
}

/// Whether `error` indicates the client's transport closed before answering.
fn is_transport_drop(error: &agent_client_protocol::Error) -> bool {
    agent_client_protocol::is_incoming_transport_closed(error)
        || (error.code == ErrorCode::InternalError
            && error
                .data
                .as_ref()
                .and_then(Value::as_str)
                .is_some_and(|detail| {
                    detail.starts_with("failed to send outgoing request")
                        || detail.contains("receiver is gone")
                        || detail.contains("channel closed")
                }))
}

/// An orchestration call that lost the app's connection ("Incoming transport
/// closed") and is safe to send again: it reads, or sets a value.
fn repeats_after_drop(method: &str, params: &Value, error: &agent_client_protocol::Error) -> bool {
    method == crate::orchestration::METHOD
        && is_transport_drop(error)
        && params
            .get("tool")
            .and_then(Value::as_str)
            .is_some_and(crate::orchestration::mcp_server::repeats_safely)
}

/// Sends the call once more to the app when it reconnects within
/// [`RECONNECT_WAIT`], and answers it from the engine otherwise (including when
/// the retried send hits a second connection drop).
async fn retry_after_drop(
    clients: &SessionClients,
    method: &'static str,
    need: Capability,
    params: Value,
) -> Result<Value, String> {
    let deadline = tokio::time::Instant::now() + RECONNECT_WAIT;
    while clients.requester(Some(need)).is_none() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    if clients.requester(Some(need)).is_none() {
        return Ok(answer_locally(clients, &params).await);
    }
    let message = UntypedMessage::new(method, params.clone()).map_err(|error| error.to_string())?;
    match clients.request(Some(need), message).await {
        Ok(answer) => Ok(answer),
        Err(error) if is_transport_drop(&error) => Ok(answer_locally(clients, &params).await),
        Err(error) => Err(error.to_string()),
    }
}

fn client_for(
    supported: bool,
    clients: &SessionClients,
    method: &'static str,
    need: Capability,
) -> Option<std::sync::Arc<dyn crate::preview::PreviewClient>> {
    supported.then(|| {
        std::sync::Arc::new(AcpClientRequests {
            clients: clients.clone(),
            method,
            need,
        }) as std::sync::Arc<dyn crate::preview::PreviewClient>
    })
}

/// The session's preview client, when its client has one.
pub(crate) fn preview_client_for(
    supported: bool,
    clients: &SessionClients,
) -> Option<std::sync::Arc<dyn crate::preview::PreviewClient>> {
    client_for(
        supported,
        clients,
        crate::preview::PREVIEW_METHOD,
        Capability::Preview,
    )
}

/// The host and version for a session whose client advertised orchestration
/// `version` (0 for none). The other half of `message_session` and its tools
/// (#2637): each call becomes a `_rustcode/orchestration` request naming the
/// calling session.
pub(crate) fn orchestration_for(
    version: u8,
    clients: &SessionClients,
) -> (
    Option<std::sync::Arc<dyn crate::preview::PreviewClient>>,
    u8,
) {
    (orchestration_client_for(version >= 1, clients), version)
}

pub(crate) fn orchestration_client_for(
    supported: bool,
    clients: &SessionClients,
) -> Option<std::sync::Arc<dyn crate::preview::PreviewClient>> {
    client_for(
        supported,
        clients,
        crate::orchestration::METHOD,
        Capability::Orchestration,
    )
}

/// The app's offscreen Smart UI renderer for `smart_ui_preview`: each call
/// becomes a `_rustcode/smartUi/preview` request naming the calling session.
pub(crate) fn smart_ui_client_for(
    supported: bool,
    clients: &SessionClients,
) -> Option<std::sync::Arc<dyn crate::preview::PreviewClient>> {
    client_for(
        supported,
        clients,
        crate::smart_ui::PREVIEW_METHOD,
        Capability::SmartUiPreview,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_calls_that_repeat_safely_are_sent_again() {
        let other = agent_client_protocol::Error::internal_error();
        let closed = agent_client_protocol::Error::internal_error()
            .data(serde_json::json!({"reason": "incoming_transport_closed"}));
        let call = |tool: &str| serde_json::json!({"tool": tool, "args": {}});
        let method = crate::orchestration::METHOD;
        assert!(repeats_after_drop(method, &call("update_session"), &closed));
        assert!(!repeats_after_drop(method, &call("update_session"), &other));
        assert!(!repeats_after_drop(method, &call("start_session"), &closed));
        assert!(!repeats_after_drop(
            "_rustcode/preview",
            &call("update_session"),
            &closed
        ));
        assert!(crate::orchestration::mcp_server::repeats_safely(
            "update_session"
        ));
        assert!(crate::orchestration::mcp_server::repeats_safely(
            "update_thread"
        ));
        assert!(crate::orchestration::mcp_server::repeats_safely(
            "list_sessions"
        ));
        assert!(!crate::orchestration::mcp_server::repeats_safely(
            "start_session"
        ));
        assert!(!crate::orchestration::mcp_server::repeats_safely(
            "merge_when_green"
        ));
        let channel_closed = agent_client_protocol::Error::internal_error().data("channel closed");
        let send_failed = agent_client_protocol::Error::internal_error()
            .data("failed to send outgoing request: broken pipe");
        assert!(repeats_after_drop(
            method,
            &call("update_session"),
            &channel_closed
        ));
        assert!(repeats_after_drop(
            method,
            &call("update_session"),
            &send_failed
        ));
    }

    #[test]
    fn the_request_names_its_session() {
        assert_eq!(
            preview_request_params(
                "s-1",
                serde_json::json!({"operation": {"action": "inspect"}})
            ),
            serde_json::json!({"operation": {"action": "inspect"}, "sessionId": "s-1"})
        );
    }
}
