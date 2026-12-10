//! Loopback ACP client for starting and prompting threads in this engine.

use std::time::Duration;

use agent_client_protocol::schema::v1::{
    CancelNotification, ClientCapabilities, ContentBlock, InitializeRequest, PromptRequest,
    PromptResponse, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, StopReason, TextContent,
};
use agent_client_protocol::{
    Agent, Client, ConnectionTo, JsonRpcMessage, JsonRpcResponse, UntypedMessage,
};
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;

use super::policy::{Access, unavailable};

/// How long opening the loopback connection and its `initialize` may take.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long `session/new` may take: an external harness starts its process,
/// which `npx` may spend downloading the first time.
pub(super) const CREATE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// How long `session/load` may take: an external harness is started again.
pub(super) const LOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The local endpoint this very process published: the engine that runs the
/// caller, never another one, so a new thread belongs to the same engine.
fn endpoint() -> Result<String, Value> {
    let run_dir = crate::server::run_dir().map_err(|error| {
        unavailable(format!(
            "this engine has no run directory to publish a local endpoint in ({error}), so it cannot start a thread by itself"
        ))
    })?;
    let pid = std::process::id();
    if let Some(info) = crate::server::engine_endpoint::published(&run_dir)
        && info.pid == pid
    {
        return Ok(info.endpoint);
    }
    if let Some(info) = crate::server::running()
        && info.pid == pid
    {
        return Ok(info.endpoint);
    }
    Err(unavailable(
        "this engine did not publish a local endpoint, so it cannot open a thread by itself without the app; open the RustCode app and retry. Nothing was sent.",
    ))
}

/// A connection to this engine's own ACP endpoint: what the app would use.
pub(super) struct Engine {
    connection: ConnectionTo<Agent>,
    /// The access its turns run at, which decides how it answers a permission.
    access: Access,
    close: Option<oneshot::Sender<()>>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        if let Some(close) = self.close.take() {
            let _ = close.send(());
        }
    }
}

impl Engine {
    pub(super) async fn open(access: Access) -> Result<Self, Value> {
        Self::open_at(endpoint()?, access).await
    }

    /// Open `endpoint`, which may belong to another local process: the daemon
    /// reaches the app's engine or the shared server this way.
    pub(super) async fn open_at(endpoint: String, access: Access) -> Result<Self, Value> {
        let stream =
            tokio::time::timeout(CONNECT_TIMEOUT, crate::server::listen::connect(&endpoint))
                .await
                .map_err(|_| {
                    unavailable(format!(
                        "the engine's local endpoint {endpoint} did not answer in time; open the RustCode app and retry"
                    ))
                })?
                .map_err(|error| {
                    unavailable(format!(
                        "the engine's local endpoint {endpoint} could not be opened ({error}); open the RustCode app and retry"
                    ))
                })?;
        Self::open_stream(stream, access).await
    }

    pub(super) async fn open_stream(
        stream: crate::server::listen::ClientStream,
        access: Access,
    ) -> Result<Self, Value> {
        let (read, write) = tokio::io::split(stream);
        let transport = crate::acp::lines_transport(read, write);
        let (ready, ready_rx) = oneshot::channel();
        let (close, close_rx) = oneshot::channel();
        tokio::spawn(async move {
            let served =
                agent_client_protocol::Builder::new_with(Client, LoopbackClientHandler { access })
                    .connect_with(transport, async move |connection| {
                        let _ = ready.send(connection);
                        let _ = close_rx.await;
                        Ok(())
                    })
                    .await;
            if let Err(error) = served {
                crate::dbg_log!("local orchestration: the loopback client ended: {error}");
            }
        });
        let connection = tokio::time::timeout(CONNECT_TIMEOUT, ready_rx)
            .await
            .map_err(|_| {
                unavailable("the engine's local endpoint did not complete a client handshake")
            })?
            .map_err(|_| unavailable("the engine's local endpoint closed while connecting"))?;
        let engine = Self {
            connection,
            access,
            close: Some(close),
        };
        engine
            .request(
                InitializeRequest::new(agent_client_protocol::schema::ProtocolVersion::V1)
                    .client_capabilities(ClientCapabilities::default()),
                CONNECT_TIMEOUT,
            )
            .await
            .map_err(|message| {
                unavailable(format!(
                    "the engine's local endpoint did not initialize: {message}"
                ))
            })?;
        Ok(engine)
    }

    /// Send a request and wait at most `wait` for its answer.
    pub(super) async fn request<R>(&self, request: R, wait: Duration) -> Result<R::Response, String>
    where
        R: agent_client_protocol::JsonRpcRequest,
    {
        let untyped = request.to_untyped_message().map_err(acp_message)?;
        let method = untyped.method.clone();
        let value = self.request_untyped(untyped, wait).await?;
        R::Response::from_value(&method, value).map_err(acp_message)
    }

    /// Single monomorphized request path so `ConnectionTo::send_request` and
    /// `SentRequest::block_task` are not instantiated per request type.
    async fn request_untyped(
        &self,
        request: UntypedMessage,
        wait: Duration,
    ) -> Result<Value, String> {
        match tokio::time::timeout(wait, self.connection.send_request(request).block_task()).await {
            Err(_) => Err("the engine did not answer in time".to_owned()),
            Ok(Err(error)) => Err(acp_message(error)),
            Ok(Ok(response)) => Ok(response),
        }
    }

    /// `session/cancel`: stop the turn running on `session_id`, as the app's
    /// stop button does. The engine's registry is shared by every connection,
    /// so a thread another client opened is stopped too.
    pub(super) fn cancel(&self, session_id: &str) -> Result<(), String> {
        let untyped = CancelNotification::new(session_id.to_owned())
            .to_untyped_message()
            .map_err(acp_message)?;
        self.connection
            .send_notification(untyped)
            .map_err(acp_message)
    }

    /// `_rustcode/steer`: whether the running turn took the message.
    pub(super) async fn steer(&self, session_id: &str, text: &str) -> Result<bool, String> {
        let request = crate::acp::steer::SteerRequest {
            session_id: session_id.to_owned(),
            text: text.to_owned(),
            prompt: None,
            meta: None,
        };
        let answer = self.request(request, CONNECT_TIMEOUT).await?;
        Ok(answer
            .get("accepted")
            .and_then(Value::as_bool)
            .unwrap_or(false))
    }

    /// Run one turn on `session_id` and answer when it ends. The turn belongs
    /// to the engine, so a dropped connection ends only this wait.
    pub(super) async fn prompt(&self, session_id: &str, text: &str) -> Result<StopReason, String> {
        let request = PromptRequest::new(
            session_id.to_owned(),
            vec![ContentBlock::Text(TextContent::new(text))],
        )
        .meta(prompt_meta(self.access));
        let untyped = request.to_untyped_message().map_err(acp_message)?;
        let value = self
            .connection
            .send_request(untyped)
            .block_task()
            .await
            .map_err(acp_message)?;
        let response = PromptResponse::from_value("session/prompt", value).map_err(acp_message)?;
        Ok(response.stop_reason)
    }
}

/// What a loopback prompt says about access. At Full the engine may answer the
/// turn's approvals itself, so no window has to; below it the loopback client
/// still declines them (`answer_permission`).
pub(super) fn prompt_meta(access: Access) -> Map<String, Value> {
    let mut rustcode = json!({ "access": access.meta() });
    if access == Access::Full {
        rustcode["accessUpdates"] = json!(true);
    }
    Map::from_iter([("rustcode".to_owned(), rustcode)])
}

struct LoopbackClientHandler {
    access: Access,
}

impl agent_client_protocol::HandleDispatchFrom<Agent> for LoopbackClientHandler {
    fn describe_chain(&self) -> impl std::fmt::Debug {
        "rustcode::orchestration::local_threads::LoopbackClientHandler"
    }

    async fn handle_dispatch_from(
        &mut self,
        dispatch: agent_client_protocol::Dispatch,
        _connection: ConnectionTo<Agent>,
    ) -> Result<
        agent_client_protocol::Handled<agent_client_protocol::Dispatch>,
        agent_client_protocol::Error,
    > {
        let agent_client_protocol::Dispatch::Request(message, responder) = dispatch else {
            return Ok(agent_client_protocol::Handled::No {
                message: dispatch,
                retry: false,
            });
        };
        if message.method == "session/request_permission" {
            let request: RequestPermissionRequest = serde_json::from_value(message.params)
                .map_err(|error| {
                    agent_client_protocol::Error::invalid_params().data(error.to_string())
                })?;
            let value = serde_json::to_value(answer_permission(&request, self.access))
                .map_err(agent_client_protocol::Error::into_internal_error)?;
            responder.respond(value)?;
        } else {
            responder.respond(json!({}))?;
        }
        Ok(agent_client_protocol::Handled::Yes)
    }
}

/// The answer to a permission request with nobody to ask. At Full access it
/// allows (once, never "always": nothing here may add a standing rule to the
/// user's settings); at any lower access it denies, because Full is the only
/// level that would not have asked. A question (`ask_question`) is the model
/// asking the user, so it is cancelled instead of answered in the user's place.
pub(super) fn answer_permission(
    request: &RequestPermissionRequest,
    access: Access,
) -> RequestPermissionResponse {
    use agent_client_protocol::schema::v1::PermissionOptionKind;
    let is_question = request
        .meta
        .as_ref()
        .and_then(|meta| meta.get("rustcode"))
        .and_then(|rustcode| rustcode.get("kind"))
        .and_then(Value::as_str)
        == Some("question");
    if is_question {
        return RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled);
    }
    let find =
        |kind: PermissionOptionKind| request.options.iter().find(|option| option.kind == kind);
    let option = if access == Access::Full {
        find(PermissionOptionKind::AllowOnce).or_else(|| find(PermissionOptionKind::AllowAlways))
    } else {
        find(PermissionOptionKind::RejectOnce)
    };
    match option {
        Some(option) => RequestPermissionResponse::new(RequestPermissionOutcome::Selected(
            SelectedPermissionOutcome::new(option.option_id.clone()),
        )),
        None => RequestPermissionResponse::new(RequestPermissionOutcome::Cancelled),
    }
}

/// An ACP error's detail, which is what the engine actually said.
fn acp_message(error: agent_client_protocol::Error) -> String {
    error
        .data
        .as_ref()
        .and_then(Value::as_str)
        .map(str::to_owned)
        .unwrap_or(error.message)
}
