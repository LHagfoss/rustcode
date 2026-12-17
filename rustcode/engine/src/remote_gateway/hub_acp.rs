//! Proxied ACP streams between a hub's signed-in web app and its linked
//! fleet members (`hub_link.rs`, `outside_web.rs`).
//!
//! On the member, each stream connects to the member's own local engine and
//! checks every JSON-RPC frame through `acp_relay`'s allowlist at the access
//! ceiling the member granted the hub. On the hub, the gateway serves the
//! stream over its private control socket so the engine's HTTPS listener can
//! relay a browser's `/app/acp?machine=<id>` WebSocket straight to that member.

use super::access::Access;
use super::acp_relay::{InboundDecision, PendingRequests, connect_engine, evaluate_inbound_value};
use super::control::{ControlRequest, ControlResponse};
use super::gateway::{MAX_FRAME_BYTES, Shared};
use super::hub_link::{HubAcpEvent, HubConfig, MemberFrame, Scope};
use super::lifecycle::RemoteLifecycle;
use super::local_socket::{LocalReadHalf, LocalWriteHalf};
use crate::daemon::protocol::write_async_frame;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::{
    CloseFrame, Role, WebSocketConfig, frame::coding::CloseCode,
};

const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const PING_INTERVAL: Duration = Duration::from_secs(30);
const IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const MEMBERSHIP_CHECK_INTERVAL: Duration = Duration::from_secs(10);
const MAX_ACP_LINE_BYTES: usize = MAX_FRAME_BYTES - 1024;

/// Map the hub membership's outside-agent ceiling onto remote ACP access.
/// `read_only` only reads threads; `delegate` and `manage` drive threads and
/// git/PRs without reconfiguring this computer; `admin` allows full ACP.
pub fn access_for_scope(scope: Scope) -> Access {
    match scope {
        Scope::ReadOnly => Access::Read,
        Scope::Delegate | Scope::Manage => Access::Threads,
        Scope::Admin => Access::Full,
    }
}

fn evaluate_hub_inbound(
    access: Access,
    pending: &PendingRequests,
    value: Value,
) -> InboundDecision {
    if value.is_object()
        && value["jsonrpc"] == "2.0"
        && matches!(
            value["method"].as_str(),
            Some(
                "_rustcode/paired/interrupt"
                    | "_rustcode/paired/query"
                    | "_rustcode/paired/start"
                    | "_rustcode/paired/message"
                    | "_rustcode/paired/status"
            )
        )
    {
        return match value.get("id") {
            Some(id) => InboundDecision::Reply(serde_json::json!({
                "jsonrpc":"2.0",
                "id":id,
                "error":{
                    "code":-32601,
                    "message":"method is not permitted over hub ACP",
                    "data":{"code":"unauthorized_access", "access":access.name()}
                }
            })),
            None => InboundDecision::Ignore,
        };
    }
    evaluate_inbound_value(access, pending, value)
}

async fn read_line_bounded<R>(reader: &mut R, limit: usize) -> Result<Option<String>, &'static str>
where
    R: AsyncBufRead + Unpin,
{
    let mut bytes = Vec::new();
    match reader
        .take((limit + 1) as u64)
        .read_until(b'\n', &mut bytes)
        .await
    {
        Ok(0) => Ok(None),
        Ok(_) if bytes.len() > limit => Err("frame exceeded limit"),
        Ok(_) => String::from_utf8(bytes)
            .map(|text| Some(text.trim_end_matches(['\r', '\n']).to_owned()))
            .map_err(|_| "invalid UTF-8 frame"),
        Err(_) => Ok(None),
    }
}

/// On a fleet member: serve one multiplexed ACP stream from the hub against
/// this machine's local engine, enforcing the hub membership's access ceiling.
pub async fn relay_member_stream(
    config_dir: PathBuf,
    hub_machine: String,
    stream_id: u64,
    mut from_hub: mpsc::Receiver<Value>,
    to_hub: mpsc::Sender<MemberFrame>,
) {
    let Some(membership) = HubConfig::load(&config_dir)
        .member
        .filter(|member| member.machine == hub_machine)
    else {
        let _ = to_hub
            .send(MemberFrame::AcpClosed {
                stream_id,
                reason: Some("this machine has left the hub".to_owned()),
            })
            .await;
        return;
    };
    let mut access = access_for_scope(membership.access);
    let Some(stream) = connect_engine(&config_dir, WRITE_TIMEOUT).await else {
        let _ = to_hub
            .send(MemberFrame::AcpClosed {
                stream_id,
                reason: Some("RustCode is not running on this machine".to_owned()),
            })
            .await;
        return;
    };
    if to_hub
        .send(MemberFrame::AcpOpened { stream_id })
        .await
        .is_err()
    {
        return;
    }
    let (server_read, mut server_write) = tokio::io::split(stream);
    let mut server = BufReader::new(server_read);
    let pending = PendingRequests::default();
    let mut check = tokio::time::interval_at(
        tokio::time::Instant::now() + MEMBERSHIP_CHECK_INTERVAL,
        MEMBERSHIP_CHECK_INTERVAL,
    );
    let close_reason: Option<String> = loop {
        tokio::select! {
            line = read_line_bounded(&mut server, MAX_ACP_LINE_BYTES) => match line {
                Ok(Some(text)) => {
                    pending.remember(&text);
                    let Ok(payload) = serde_json::from_str::<Value>(&text) else {
                        break Some("engine sent an invalid frame".to_owned());
                    };
                    if to_hub
                        .send(MemberFrame::AcpFrame { stream_id, payload })
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                Ok(None) => break None,
                Err(why) => break Some(why.to_owned()),
            },
            inbound = from_hub.recv() => {
                let Some(value) = inbound else {
                    return;
                };
                match evaluate_hub_inbound(access, &pending, value) {
                    InboundDecision::Forward(value) => {
                        let line = value.to_string() + "\n";
                        if !matches!(
                            tokio::time::timeout(WRITE_TIMEOUT, server_write.write_all(line.as_bytes())).await,
                            Ok(Ok(()))
                        ) {
                            break Some("local engine stopped accepting frames".to_owned());
                        }
                    }
                    InboundDecision::Reply(error) => {
                        if to_hub
                            .send(MemberFrame::AcpFrame {
                                stream_id,
                                payload: error,
                            })
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                    InboundDecision::Ignore => {}
                    InboundDecision::Invalid => {
                        break Some("invalid JSON-RPC frame".to_owned());
                    }
                }
            }
            _ = check.tick() => {
                let Some(current) = HubConfig::load(&config_dir)
                    .member
                    .filter(|member| member.machine == hub_machine)
                else {
                    break Some("this machine left the hub".to_owned());
                };
                access = access_for_scope(current.access);
            }
        }
    };
    let _ = to_hub
        .send(MemberFrame::AcpClosed {
            stream_id,
            reason: close_reason,
        })
        .await;
}

/// Answer the hub's non-streaming control requests (`HubCall` and `HubMembers`).
pub(super) async fn handle_hub_control(
    shared: &Shared,
    request: ControlRequest,
) -> Option<ControlResponse> {
    match request {
        ControlRequest::HubCall {
            machine,
            tool,
            arguments,
            caller,
        } => Some(ControlResponse::HubAnswer {
            answer: shared
                .members
                .call(&machine, &tool, arguments, &caller)
                .await,
        }),
        ControlRequest::HubMembers => Some(ControlResponse::HubMembers {
            is_hub: shared.members.is_hub(),
            members: shared.members.list(),
        }),
        _ => None,
    }
}

/// On the hub gateway: serve a streaming `ControlRequest::HubAcp` connection
/// between the local engine's HTTP server and a linked fleet member.
pub(super) async fn serve_control_acp(
    shared: Arc<Shared>,
    machine: &str,
    mut reader: BufReader<LocalReadHalf>,
    mut writer: LocalWriteHalf,
) {
    let mut stream = match shared.members.open_acp(machine).await {
        Ok(stream) => stream,
        Err(message) => {
            let _ = write_async_frame(&mut writer, &ControlResponse::Error { message }).await;
            return;
        }
    };
    if write_async_frame(&mut writer, &ControlResponse::Ack)
        .await
        .is_err()
    {
        return;
    }
    loop {
        tokio::select! {
            _ = shared.shutdown.cancelled() => break,
            event = stream.recv() => match event {
                Some(HubAcpEvent::Frame(payload)) => {
                    let line = payload.to_string() + "\n";
                    if !matches!(
                        tokio::time::timeout(WRITE_TIMEOUT, writer.write_all(line.as_bytes())).await,
                        Ok(Ok(()))
                    ) {
                        break;
                    }
                }
                Some(HubAcpEvent::Closed(_)) | None => break,
            },
            line = read_line_bounded(&mut reader, MAX_FRAME_BYTES) => match line {
                Ok(Some(text)) => {
                    let Ok(payload) = serde_json::from_str::<Value>(&text) else {
                        break;
                    };
                    if stream.send(payload).await.is_err() {
                        break;
                    }
                }
                Ok(None) | Err(_) => break,
            },
        }
    }
}

fn truncate_close_reason(text: &str) -> String {
    let limit = 120;
    if text.len() <= limit {
        return text.to_owned();
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_owned()
}

/// On the hub engine: relay an authenticated browser's `/app/acp?machine=<id>`
/// WebSocket to that fleet member through the hub's remote gateway.
pub(crate) async fn serve_browser_member(
    stream: TcpStream,
    config_directory: &Path,
    sessions: &Path,
    session: &str,
    machine: &str,
) {
    let _ = stream.set_nodelay(true);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let socket = WebSocketStream::from_raw_socket(stream, Role::Server, Some(config)).await;
    let (mut ws_write, mut ws_read) = socket.split();
    let (mut local_read, mut local_write) = match RemoteLifecycle::new(config_directory)
        .open_hub_acp(machine)
        .await
    {
        Ok(pair) => pair,
        Err(why) => {
            let close = Message::Close(Some(CloseFrame {
                code: CloseCode::Again,
                reason: truncate_close_reason(&why).into(),
            }));
            let _ = tokio::time::timeout(Duration::from_secs(1), ws_write.send(close)).await;
            return;
        }
    };
    let opened = serde_json::to_string(&crate::remote::protocol::AcpServerFrame::AcpOpened)
        .unwrap_or_default();
    if !matches!(
        tokio::time::timeout(WRITE_TIMEOUT, ws_write.send(Message::text(opened))).await,
        Ok(Ok(()))
    ) {
        return;
    }
    let still_signed_in = async {
        let mut every = tokio::time::interval(Duration::from_secs(10));
        loop {
            every.tick().await;
            if !crate::orchestration::outside_web::active_at(sessions, session) {
                return;
            }
        }
    };
    let relay = async {
        let mut ping =
            tokio::time::interval_at(tokio::time::Instant::now() + PING_INTERVAL, PING_INTERVAL);
        let mut last_heard = tokio::time::Instant::now();
        loop {
            tokio::select! {
                line = read_line_bounded(&mut local_read, MAX_FRAME_BYTES) => match line {
                    Ok(Some(text)) => {
                        if !matches!(
                            tokio::time::timeout(WRITE_TIMEOUT, ws_write.send(Message::text(text))).await,
                            Ok(Ok(()))
                        ) {
                            return (CloseCode::Normal, "");
                        }
                    }
                    Ok(None) => return (CloseCode::Again, "the machine disconnected"),
                    Err(_) => return (CloseCode::Policy, "the connection was closed"),
                },
                _ = ping.tick() => {
                    if last_heard.elapsed() >= IDLE_TIMEOUT {
                        return (CloseCode::Policy, "the connection timed out");
                    }
                    if !matches!(
                        tokio::time::timeout(WRITE_TIMEOUT, ws_write.send(Message::Ping(Default::default()))).await,
                        Ok(Ok(()))
                    ) {
                        return (CloseCode::Normal, "");
                    }
                }
                message = ws_read.next() => {
                    last_heard = tokio::time::Instant::now();
                    match message {
                        Some(Ok(Message::Text(text))) => {
                            let Ok(value) = serde_json::from_str::<Value>(&text) else {
                                return (CloseCode::Policy, "invalid frame");
                            };
                            let line = value.to_string() + "\n";
                            if !matches!(
                                tokio::time::timeout(WRITE_TIMEOUT, local_write.write_all(line.as_bytes())).await,
                                Ok(Ok(()))
                            ) {
                                return (CloseCode::Again, "the machine disconnected");
                            }
                        }
                        Some(Ok(Message::Ping(payload))) => {
                            if !matches!(
                                tokio::time::timeout(WRITE_TIMEOUT, ws_write.send(Message::Pong(payload))).await,
                                Ok(Ok(()))
                            ) {
                                return (CloseCode::Normal, "");
                            }
                        }
                        Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
                        Some(Ok(Message::Binary(_))) => {
                            return (CloseCode::Policy, "invalid frame");
                        }
                        _ => return (CloseCode::Normal, ""),
                    }
                }
            }
        }
    };
    let (code, reason) = tokio::select! {
        ended = relay => ended,
        _ = still_signed_in => (CloseCode::Policy, "signed out"),
    };
    let close = Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }));
    let _ = tokio::time::timeout(Duration::from_secs(1), ws_write.send(close)).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn scope_maps_to_expected_acp_access_ceiling() {
        assert_eq!(access_for_scope(Scope::ReadOnly), Access::Read);
        assert_eq!(access_for_scope(Scope::Delegate), Access::Threads);
        assert_eq!(access_for_scope(Scope::Manage), Access::Threads);
        assert_eq!(access_for_scope(Scope::Admin), Access::Full);
    }

    #[test]
    fn paired_actions_cannot_bypass_hub_membership_approval() {
        let pending = PendingRequests::default();
        for method in [
            "_rustcode/paired/status",
            "_rustcode/paired/interrupt",
            "_rustcode/paired/query",
            "_rustcode/paired/start",
            "_rustcode/paired/message",
        ] {
            for scope in [
                Scope::ReadOnly,
                Scope::Delegate,
                Scope::Manage,
                Scope::Admin,
            ] {
                let request = json!({
                    "jsonrpc":"2.0", "id":7, "method":method,
                    "params":{"session_id":"thread"}
                });
                match evaluate_hub_inbound(access_for_scope(scope), &pending, request) {
                    InboundDecision::Reply(reply) => {
                        assert_eq!(reply["id"], 7);
                        assert_eq!(reply["error"]["data"]["code"], "unauthorized_access");
                    }
                    _ => panic!("a hub must use the existing membership approval path"),
                }
            }
            let notification = json!({"jsonrpc":"2.0", "method":method});
            assert!(matches!(
                evaluate_hub_inbound(Access::Full, &pending, notification),
                InboundDecision::Ignore
            ));
        }
    }

    #[test]
    fn member_acp_enforces_scope_ceiling_and_blocks_desktop_control() {
        let pending = PendingRequests::default();
        let list = json!({"jsonrpc": "2.0", "id": 1, "method": "session/list", "params": {}});
        assert!(matches!(
            evaluate_hub_inbound(access_for_scope(Scope::ReadOnly), &pending, list),
            InboundDecision::Forward(_)
        ));
        let prompt = json!({"jsonrpc": "2.0", "id": 2, "method": "session/prompt", "params": {}});
        assert!(matches!(
            evaluate_hub_inbound(access_for_scope(Scope::ReadOnly), &pending, prompt.clone()),
            InboundDecision::Reply(_)
        ));
        assert!(matches!(
            evaluate_hub_inbound(access_for_scope(Scope::Delegate), &pending, prompt),
            InboundDecision::Forward(_)
        ));
        let settings = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "_rustcode/settings/set",
            "params": {"values": {"theme": "dark"}}
        });
        assert!(matches!(
            evaluate_hub_inbound(
                access_for_scope(Scope::Delegate),
                &pending,
                settings.clone()
            ),
            InboundDecision::Reply(_)
        ));
        assert!(matches!(
            evaluate_hub_inbound(access_for_scope(Scope::Admin), &pending, settings),
            InboundDecision::Forward(_)
        ));
        let desktop_control = json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "_rustcode/settings/set",
            "params": {"values": {"desktop-control": {"enabled": true}}}
        });
        assert!(matches!(
            evaluate_hub_inbound(access_for_scope(Scope::Admin), &pending, desktop_control),
            InboundDecision::Reply(_)
        ));
    }
}
