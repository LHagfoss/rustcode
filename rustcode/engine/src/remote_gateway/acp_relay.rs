//! A desktop's restricted ACP connection to the per-user server.
use super::gateway::MAX_FRAME_BYTES;
use super::handshake::ErrorCode;
use super::router::ConnectionControl;
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

// The device's socket, plain or over the gateway's own TLS.
use super::transport::Socket;

const OUTBOUND_FRAMES: usize = 1024;
const OUTBOUND_BYTES: usize = 16 * 1024 * 1024;

// The permit travels with each frame, covering queued and in-flight writes.
struct OutboundFrame {
    text: String,
    _bytes: tokio::sync::OwnedSemaphorePermit,
}

struct OutboundQueue {
    sender: tokio::sync::mpsc::Sender<OutboundFrame>,
    bytes: Arc<tokio::sync::Semaphore>,
    control: Arc<ConnectionControl>,
}

impl OutboundQueue {
    fn new(control: Arc<ConnectionControl>) -> (Self, tokio::sync::mpsc::Receiver<OutboundFrame>) {
        let (sender, receiver) = tokio::sync::mpsc::channel(OUTBOUND_FRAMES);
        (
            Self {
                sender,
                bytes: Arc::new(tokio::sync::Semaphore::new(OUTBOUND_BYTES)),
                control,
            },
            receiver,
        )
    }

    fn send(&self, text: String) -> Result<(), ErrorCode> {
        let permit = u32::try_from(text.len())
            .ok()
            .and_then(|length| Arc::clone(&self.bytes).try_acquire_many_owned(length).ok());
        if let Some(permit) = permit {
            if self
                .sender
                .try_send(OutboundFrame {
                    text,
                    _bytes: permit,
                })
                .is_ok()
            {
                return Ok(());
            }
        }
        self.control.close(ErrorCode::SlowConsumer);
        Err(ErrorCode::SlowConsumer)
    }
}

const MAX_PENDING_REQUESTS: usize = 1024;

/// The server requests a desktop may still answer, oldest first. A request
/// the server gave up on (its turn ended, its thread closed) is never
/// answered, so at the cap the oldest is forgotten rather than the connection
/// closed: a desktop that stays connected for days would otherwise be dropped
/// for requests nobody is waiting on.
#[derive(Default)]
pub(super) struct PendingRequests(Mutex<VecDeque<String>>);

impl PendingRequests {
    pub(super) fn remember(&self, frame: &str) {
        // Every frame the server sends passes here, most of them transcript
        // chunks: read the two fields that decide and skip the rest unbuilt.
        #[derive(serde::Deserialize)]
        struct Head<'a> {
            #[serde(borrow, default)]
            method: Option<std::borrow::Cow<'a, str>>,
            #[serde(default)]
            id: Option<Value>,
        }
        let Ok(Head {
            method: Some(_),
            id: Some(id),
        }) = serde_json::from_str::<Head>(frame)
        else {
            return;
        };
        if !(id.is_string() || id.is_number()) {
            return;
        }
        let id = id.to_string();
        let mut pending = self.0.lock().unwrap();
        if pending.contains(&id) {
            return;
        }
        if pending.len() >= MAX_PENDING_REQUESTS {
            pending.pop_front();
        }
        pending.push_back(id);
    }

    pub(super) fn answer(&self, id: &Value) -> bool {
        let id = id.to_string();
        let mut pending = self.0.lock().unwrap();
        match pending.iter().position(|known| *known == id) {
            Some(index) => pending.remove(index).is_some(),
            None => false,
        }
    }
}

const EXACT_METHODS: &[&str] = &[
    "initialize",
    "_rustcode/session/status",
    "_rustcode/session/snooze",
    "_rustcode/session/title",
    "_rustcode/session/repair",
    // The transcript a load would replay, read without opening the thread:
    // what keeps a complete copy of this machine's threads on the other.
    "_rustcode/session/replay",
    // Stop with an answer: `session/cancel` that says it reached this engine
    // and where it went (`acp/stop.rs`), so a paired app can tell a lost Stop.
    "_rustcode/session/stop",
    "_rustcode/session/access",
    "_rustcode/session/pin",
    "_rustcode/session/queuedPromptReceipt",
    "_rustcode/steer",
    "_rustcode/harnesses",
    // A harness's models, listed by starting it briefly when it never ran
    // here: a freshly set up machine has learned none, and its model picker
    // would stay empty until a thread ran on the harness's default.
    "_rustcode/harnesses/models",
    "_rustcode/harnesses/default",
    "_rustcode/harnesses/set",
    "_rustcode/settings/get",
    "_rustcode/settings/set",
    "_rustcode/skills/add",
    "_rustcode/skills/get",
    "_rustcode/config/files/list",
    "_rustcode/config/files/get",
    "_rustcode/config/files/put",
    "_rustcode/config/files/prune",
    // What an agent on a paired computer reads and does here (orchestration
    // version 16): search, one thread's recorded activity, a project's git
    // facts and a clone, and the worktrees' git state.
    "_rustcode/threads/search",
    "_rustcode/data/activity",
    "_rustcode/project/read",
    "_rustcode/project/clone",
    // Browsing that machine's folders and making a project folder there: a
    // fresh server has no project yet, and its disk is not the paired app's
    // to open in a file dialog. Neither reaches past what `session/new`
    // in any folder already can.
    "_rustcode/project/browse",
    "_rustcode/project/create",
    "_rustcode/worktrees/state",
    "_rustcode/worktrees/cleanup",
    "_rustcode/git/state",
    "_rustcode/git/changes",
    "_rustcode/issues",
    // The machine fleet's names, versions and last-seen times, exchanged
    // between paired computers (`crate::fleet`): metadata only.
    "_rustcode/environment/sync",
    "_rustcode/remote/revoke_machine",
    // Running a shell command on this machine for another machine in the fleet
    // (`acp/machine_exec.rs`), subject to this machine's command policy.
    "_rustcode/machine/exec",
    // Updating RustCode here when a paired machine asks (Settings › Machines ›
    // Update, `acp/machine_update.rs`): only the newest stable release, checked
    // as `rc --update` checks it, and restarted onto once no turn runs.
    "_rustcode/machine/update",
    "_rustcode/machine/stats",
    // A thread's own operations: moving it to another harness or one of the
    // accounts this machine already has (a model of another harness in the
    // picker), and the images its messages carry, read back and sent ahead in
    // chunks under the frame limit (`acp/attachments.rs`), confined to the
    // attachment stores.
    "_rustcode/session/harness",
    // Moving a closed thread to another project folder on this machine
    // ("Change Project Folder"): the folder is checked as `session/new`'s is,
    // so it reaches no further than starting a thread there.
    "_rustcode/session/move",
    // Moving an idle thread between paired machines (`acp/session_transfer.rs`):
    // chunked export/import under the 1 MiB frame cap, plus removing the source
    // copy after the destination confirms durable import.
    "_rustcode/session/export",
    "_rustcode/session/import",
    "_rustcode/session/remove",
    "_rustcode/attachments/read",
    "_rustcode/attachments/upload",
    // A thread's plan usage windows (percent used and reset time) for the
    // account it runs on here, which the composer's meter shows. Numbers
    // only: no sign-in.
    "_rustcode/usage/limits",
    // This machine's subscriptions (`acp/usage.rs` `shared_plans`) and its
    // turns' token and cost totals, so the paired app's Settings › Usage and
    // Statistics count the work done here. Numbers and the thread titles a
    // paired device already lists; raw SQL (`_rustcode/data/query`) and the
    // full plans read, which can raise a Keychain prompt, stay denied.
    "_rustcode/usage/shared",
    "_rustcode/data/usage",
];
// Settings › Outside agents and Jobs for this machine. A paired device can
// already run `rc outside` or `rc jobs` in a thread or `_rustcode/machine/exec`
// here, so this gives it nothing new; it lets any paired computer in the fleet
// approve hosted agents and manage jobs on every other connected machine directly.
const METHOD_PREFIXES: &[&str] = &[
    "session/",
    "_rustcode/pulls",
    "_rustcode/capabilities",
    "_rustcode/outside/",
    "_rustcode/loops/",
    "_rustcode/browser/",
    "_rustcode/ports/",
    "_rustcode/simulator/",
];

fn allowed(method: &str) -> bool {
    EXACT_METHODS.contains(&method)
        || METHOD_PREFIXES
            .iter()
            .any(|prefix| method.starts_with(prefix))
}

/// Refusal for one JSON-RPC request frame arriving from a remote device.
/// Desktop control may only be enabled locally on the controlled computer.
fn remote_frame_refusal(
    access: super::access::Access,
    value: &Value,
    method: &str,
) -> Option<String> {
    if !allowed(method) {
        return Some("method is not permitted over remote ACP".to_owned());
    }
    if let Some(message) = super::access::refusal(access, method) {
        return Some(message);
    }
    if method == "_rustcode/attachments/read"
        && access < super::access::Access::Full
        && value.get("params").is_some_and(|params| {
            !params.is_object() || params.get("outside").and_then(Value::as_bool) == Some(true)
        })
    {
        return Some("Showing images outside the thread folders requires Full access.".to_owned());
    }
    if method == "_rustcode/settings/set"
        && let Some(setting) = value
            .get("params")
            .and_then(|params| params.get("values"))
            .and_then(|values| values.get("desktop-control"))
        && setting.get("enabled").and_then(Value::as_bool) != Some(false)
    {
        return Some(
            "desktop-control can only be enabled on this computer, never remotely".to_owned(),
        );
    }
    None
}

/// Outcome of checking one remote JSON-RPC frame against the allowlist,
/// access ceiling and pending server-request table.
pub(super) enum InboundDecision {
    Forward(Value),
    Reply(Value),
    Ignore,
    Invalid,
}

/// Validate and authorize one parsed JSON-RPC frame arriving from a remote
/// device or proxied hub browser.
pub(super) fn evaluate_inbound_value(
    access: super::access::Access,
    pending: &PendingRequests,
    value: Value,
) -> InboundDecision {
    if !value.is_object() || value["jsonrpc"] != "2.0" {
        return InboundDecision::Invalid;
    }
    if let Some(method) = value.get("method") {
        let refused = match method.as_str() {
            Some(method) => remote_frame_refusal(access, &value, method),
            None => Some("method is not permitted over remote ACP".to_owned()),
        };
        if let Some(message) = refused {
            return match value.get("id") {
                Some(id) => InboundDecision::Reply(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": -32601,
                        "message": message,
                        "data": {
                            "code": "unauthorized_access",
                            "access": access.name(),
                        }
                    }
                })),
                None => InboundDecision::Ignore,
            };
        }
    } else if access < super::access::Access::Threads {
        return InboundDecision::Ignore;
    } else if value.get("id").is_none()
        || (value.get("result").is_none() && value.get("error").is_none())
    {
        return InboundDecision::Invalid;
    }
    if value.get("method").is_none() && !pending.answer(&value["id"]) {
        return InboundDecision::Ignore;
    }
    InboundDecision::Forward(value)
}

/// Connect to the first running local engine for `config_directory`, reviving
/// the supervised server if none answered.
pub(super) async fn connect_engine(
    config_directory: &Path,
    write_timeout: Duration,
) -> Option<crate::server::listen::ClientStream> {
    let endpoints = crate::server::relay_endpoints(config_directory);
    match connect_first(&endpoints, write_timeout).await {
        Some(stream) => {
            crate::server::supervise::answered();
            Some(stream)
        }
        None => {
            match crate::server::supervise::revive(crate::server::supervise::RELAY_WAIT).await {
                Ok(stream) => Some(stream),
                Err(why) => {
                    let tried = if endpoints.is_empty() {
                        "no engine described itself in run/".to_owned()
                    } else {
                        format!("tried {}", endpoints.join(", "))
                    };
                    eprintln!("remote ACP: server_not_running: {why} ({tried})");
                    crate::dbg_log!("remote ACP: server_not_running: {why} ({tried})");
                    None
                }
            }
        }
    }
}

/// Connect to the first engine of `config_directory` that answers, and relay
/// between it and the device. An app-spawned engine publishes its own
/// endpoint and a shared server `run/server.json`; either description can be
/// a dead process's, so each is tried in turn (#3341). When none answers, the
/// server is started again (`server/supervise.rs`); when that fails too, the
/// device is refused with `internal`, which a client reads as
/// `server_not_running`. The caller keeps revocation and gateway shutdown
/// cancellation active for the lifetime of this future.
pub(super) async fn relay(
    config_directory: &Path,
    writer: &mut SplitSink<Socket, Message>,
    reader: &mut SplitStream<Socket>,
    control: Arc<ConnectionControl>,
    write_timeout: Duration,
    ping_interval: Duration,
    idle_timeout: Duration,
) -> Option<ErrorCode> {
    let Some(stream) = connect_engine(config_directory, write_timeout).await else {
        return Some(ErrorCode::Internal);
    };
    if !matches!(
        tokio::time::timeout(
            write_timeout,
            writer.send(Message::text(
                serde_json::to_string(&crate::remote::protocol::AcpServerFrame::AcpOpened).unwrap()
            ))
        )
        .await,
        Ok(Ok(()))
    ) {
        return None;
    }
    let (server_read, mut server_write) = tokio::io::split(stream);
    let (sink, mut queue) = OutboundQueue::new(Arc::clone(&control));
    let pending = PendingRequests::default();
    let produce = async {
        let mut server = BufReader::new(server_read);
        loop {
            let mut bytes = Vec::new();
            let read = (&mut server)
                .take((MAX_FRAME_BYTES + 1) as u64)
                .read_until(b'\n', &mut bytes)
                .await;
            match read {
                Ok(0) => return None,
                Ok(_) if bytes.len() > MAX_FRAME_BYTES => {
                    crate::dbg_log!(
                        "remote ACP: engine frame exceeded {MAX_FRAME_BYTES} bytes; closing relay"
                    );
                    return Some(ErrorCode::FrameTooLarge);
                }
                Err(_) => return None,
                _ => {}
            }
            let Ok(text) = String::from_utf8(bytes) else {
                return Some(ErrorCode::InvalidFrame);
            };
            pending.remember(&text);
            if sink
                .send(text.trim_end_matches(['\r', '\n']).to_owned())
                .is_err()
            {
                return Some(ErrorCode::SlowConsumer);
            }
        }
    };
    let consume = async {
        let mut ping =
            tokio::time::interval_at(tokio::time::Instant::now() + ping_interval, ping_interval);
        let mut last_heard = tokio::time::Instant::now();
        loop {
            tokio::select! {
                frame = queue.recv() => {
                    let OutboundFrame { text, _bytes } = frame?;
                    if !matches!(tokio::time::timeout(write_timeout, writer.send(Message::text(text))).await, Ok(Ok(()))) { return None; }
                }
                _ = ping.tick() => {
                    if last_heard.elapsed() >= idle_timeout { return Some(ErrorCode::IdleTimeout); }
                    if !matches!(tokio::time::timeout(write_timeout, writer.send(Message::Ping(Default::default()))).await, Ok(Ok(()))) { return None; }
                }
                message = reader.next() => {
                    last_heard = tokio::time::Instant::now();
                    match message {
                    Some(Ok(Message::Text(text))) => {
                        let Ok(value) = serde_json::from_str::<Value>(&text) else { return Some(ErrorCode::InvalidFrame); };
                        match evaluate_inbound_value(control.access(), &pending, value) {
                            InboundDecision::Forward(value) => {
                                // Forward the same parsed object that was authorized, avoiding
                                // duplicate-key parser differences. Resume metadata is opaque.
                                let line = value.to_string() + "\n";
                                if !matches!(tokio::time::timeout(write_timeout, server_write.write_all(line.as_bytes())).await, Ok(Ok(()))) { return None; }
                            }
                            InboundDecision::Reply(error) => {
                                if !matches!(tokio::time::timeout(write_timeout, writer.send(Message::text(error.to_string()))).await, Ok(Ok(()))) { return None; }
                            }
                            InboundDecision::Ignore => continue,
                            InboundDecision::Invalid => return Some(ErrorCode::InvalidFrame),
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if !matches!(tokio::time::timeout(write_timeout, writer.send(Message::Pong(payload))).await, Ok(Ok(()))) { return None; }
                    }
                    Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
                    Some(Ok(Message::Binary(_))) => return Some(ErrorCode::InvalidFrame),
                    _ => return None,
                    }
                }
            }
        }
    };
    tokio::select! { result = produce => result, result = consume => result }
}

/// The web app's ACP socket (`orchestration/outside_web.rs`), already
/// upgraded: relayed like a paired desktop's, with its method list, until the
/// browser's session is signed out or expires.
pub(crate) async fn serve_browser(
    stream: TcpStream,
    config_directory: &Path,
    sessions: &Path,
    session: &str,
) {
    use tokio_tungstenite::tungstenite::protocol::{
        CloseFrame, Role, WebSocketConfig, frame::coding::CloseCode,
    };
    let _ = stream.set_nodelay(true);
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES));
    let socket = WebSocketStream::from_raw_socket(
        tokio_util::either::Either::Left(stream),
        Role::Server,
        Some(config),
    )
    .await;
    let (mut writer, mut reader) = super::sealed::Sealed::plain(socket).split();
    let control = Arc::new(ConnectionControl::new(
        tokio_util::sync::CancellationToken::new(),
    ));
    let still_signed_in = async {
        let mut every = tokio::time::interval(Duration::from_secs(10));
        loop {
            every.tick().await;
            if !crate::orchestration::outside_web::active_at(sessions, session) {
                return;
            }
        }
    };
    let (code, reason) = tokio::select! {
        ended = relay(
            config_directory,
            &mut writer,
            &mut reader,
            Arc::clone(&control),
            Duration::from_secs(10),
            Duration::from_secs(30),
            Duration::from_secs(90),
        ) => match ended {
            Some(ErrorCode::Internal) => (CloseCode::Again, "RustCode is not running on this machine"),
            Some(_) => (CloseCode::Policy, "the connection was closed"),
            None => (CloseCode::Normal, ""),
        },
        _ = control.cancel.cancelled() => (CloseCode::Policy, "the browser fell behind"),
        _ = still_signed_in => (CloseCode::Policy, "signed out"),
    };
    let close = Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }));
    let _ = tokio::time::timeout(Duration::from_secs(1), writer.send(close)).await;
}

/// The first endpoint that accepts a connection. Which endpoints exist is
/// only a description (`server.json`, `engine.json`); connecting tells which
/// engine is really running.
async fn connect_first(
    endpoints: &[String],
    write_timeout: Duration,
) -> Option<crate::server::listen::ClientStream> {
    for endpoint in endpoints {
        match tokio::time::timeout(write_timeout, crate::server::listen::connect(endpoint)).await {
            Ok(Ok(stream)) => {
                crate::dbg_log!("remote ACP: relaying to {endpoint}");
                return Some(stream);
            }
            Ok(Err(error)) => {
                crate::dbg_log!("remote ACP: {endpoint} did not accept a connection: {error}")
            }
            Err(_) => crate::dbg_log!(
                "remote ACP: {endpoint} did not accept a connection within {write_timeout:?}"
            ),
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn outbound_queue_caps_bytes_and_releases_written_frames() {
        let control = Arc::new(ConnectionControl::new(
            tokio_util::sync::CancellationToken::new(),
        ));
        let (sink, mut queue) = OutboundQueue::new(Arc::clone(&control));
        for _ in 0..16 {
            sink.send("x".repeat(1024 * 1024)).unwrap();
        }
        assert_eq!(sink.bytes.available_permits(), 0);
        let frame = queue.recv().await.unwrap();
        assert_eq!(
            sink.bytes.available_permits(),
            0,
            "in-flight frame still counts"
        );
        drop(frame);
        sink.send("x".repeat(1024 * 1024)).unwrap();
        assert_eq!(sink.send("x".into()), Err(ErrorCode::SlowConsumer));
        assert!(control.cancel.is_cancelled());
        assert_eq!(control.reason(), ErrorCode::SlowConsumer);
    }

    #[test]
    fn server_request_ids_are_bounded_and_answers_are_single_use() {
        let pending = PendingRequests::default();
        pending.remember(r#"{"jsonrpc":"2.0","id":7,"method":"session/request_permission"}"#);
        assert!(!pending.answer(&json!("7")));
        assert!(!pending.answer(&json!(99)));
        assert!(pending.answer(&json!(7)));
        assert!(!pending.answer(&json!(7)));
        for id in 0..MAX_PENDING_REQUESTS {
            pending.remember(&json!({"id":id,"method":"session/request_permission"}).to_string());
        }
        // At the cap the oldest request is forgotten, and the rest still answer.
        pending.remember(r#"{"id":"overflow","method":"session/request_permission"}"#);
        assert_eq!(pending.0.lock().unwrap().len(), MAX_PENDING_REQUESTS);
        assert!(!pending.answer(&json!(0)));
        assert!(pending.answer(&json!(1)));
        assert!(pending.answer(&json!("overflow")));
    }

    #[test]
    fn desktop_allowlist_contract() {
        assert_eq!(
            EXACT_METHODS,
            &[
                "initialize",
                "_rustcode/session/status",
                "_rustcode/session/snooze",
                "_rustcode/session/title",
                "_rustcode/session/repair",
                "_rustcode/session/replay",
                "_rustcode/session/stop",
                "_rustcode/session/access",
                "_rustcode/session/pin",
                "_rustcode/session/queuedPromptReceipt",
                "_rustcode/steer",
                "_rustcode/harnesses",
                "_rustcode/harnesses/models",
                "_rustcode/harnesses/default",
                "_rustcode/harnesses/set",
                "_rustcode/settings/get",
                "_rustcode/settings/set",
                "_rustcode/skills/add",
                "_rustcode/skills/get",
                "_rustcode/config/files/list",
                "_rustcode/config/files/get",
                "_rustcode/config/files/put",
                "_rustcode/config/files/prune",
                "_rustcode/threads/search",
                "_rustcode/data/activity",
                "_rustcode/project/read",
                "_rustcode/project/clone",
                "_rustcode/project/browse",
                "_rustcode/project/create",
                "_rustcode/worktrees/state",
                "_rustcode/worktrees/cleanup",
                "_rustcode/git/state",
                "_rustcode/git/changes",
                "_rustcode/issues",
                "_rustcode/environment/sync",
                "_rustcode/remote/revoke_machine",
                "_rustcode/machine/exec",
                "_rustcode/machine/update",
                "_rustcode/machine/stats",
                "_rustcode/session/harness",
                "_rustcode/session/move",
                "_rustcode/session/export",
                "_rustcode/session/import",
                "_rustcode/session/remove",
                "_rustcode/attachments/read",
                "_rustcode/attachments/upload",
                "_rustcode/usage/limits",
                "_rustcode/usage/shared",
                "_rustcode/data/usage",
            ]
        );
        assert_eq!(
            METHOD_PREFIXES,
            &[
                "session/",
                "_rustcode/pulls",
                "_rustcode/capabilities",
                "_rustcode/outside/",
                "_rustcode/loops/",
                "_rustcode/browser/",
                "_rustcode/ports/",
                "_rustcode/simulator/",
            ]
        );
        for method in [
            "initialize",
            "_rustcode/session/status",
            "_rustcode/session/snooze",
            "_rustcode/session/title",
            "_rustcode/session/repair",
            "_rustcode/session/replay",
            "_rustcode/session/stop",
            "session/load",
            "session/new",
            "session/prompt",
            "session/cancel",
            "session/future",
            "_rustcode/pulls",
            "_rustcode/pulls/list",
            "_rustcode/pullsFuture",
            "_rustcode/harnesses",
            "_rustcode/harnesses/models",
            "_rustcode/harnesses/default",
            "_rustcode/harnesses/set",
            "_rustcode/settings/get",
            "_rustcode/settings/set",
            "_rustcode/skills/add",
            "_rustcode/skills/get",
            "_rustcode/config/files/list",
            "_rustcode/config/files/get",
            "_rustcode/config/files/put",
            "_rustcode/config/files/prune",
            "_rustcode/capabilities",
            "_rustcode/capabilities/set",
            "_rustcode/capabilities/mcp/add",
            "_rustcode/capabilities/mcp/remove",
            "_rustcode/capabilities/mcp/restart",
            "_rustcode/capabilities/mcp/logout",
            "_rustcode/threads/search",
            "_rustcode/data/activity",
            "_rustcode/project/read",
            "_rustcode/project/clone",
            "_rustcode/project/browse",
            "_rustcode/project/create",
            "_rustcode/worktrees/state",
            "_rustcode/worktrees/cleanup",
            "_rustcode/git/state",
            "_rustcode/git/changes",
            "_rustcode/issues",
            "_rustcode/session/harness",
            "_rustcode/session/move",
            "_rustcode/session/export",
            "_rustcode/session/import",
            "_rustcode/session/remove",
            "_rustcode/attachments/read",
            "_rustcode/attachments/upload",
            "_rustcode/usage/limits",
            "_rustcode/usage/shared",
            "_rustcode/data/usage",
            "_rustcode/outside/list",
            "_rustcode/outside/signin",
            "_rustcode/outside/code",
            "_rustcode/outside/passkey/add",
            "_rustcode/outside/passkey/remove",
            "_rustcode/outside/web/sign-out",
            "_rustcode/loops/list",
            "_rustcode/loops/save",
            "_rustcode/loops/set_paused",
            "_rustcode/loops/run",
            "_rustcode/loops/cancel",
            "_rustcode/loops/delete",
            "_rustcode/loops/start_daemon",
            "_rustcode/browser/open",
            "_rustcode/browser/pick",
            "_rustcode/ports/list",
            "_rustcode/simulator/devices",
            "_rustcode/simulator/input",
        ] {
            assert!(allowed(method), "{method}");
        }
        for method in [
            "_rustcode/settings/changed",
            "_rustcode/settings/reset",
            "_rustcode/git/run",
            "_rustcode/threads/changes",
            "_rustcode/createOptions",
            "_rustcode/pending",
            "_rustcode/thread/",
            "_rustcode/queue/",
            "_rustcode/thread/get",
            "_rustcode/queue/add",
            "",
            "session",
            "initialize/x",
            "_rustcode/thread",
            "_rustcode/queue",
            "_rustcode/settings",
            "_rustcode/threads/list",
            "_rustcode/harnesses/accounts/add",
            "_rustcode/harnesses/accounts/remove",
            "_rustcode/harnesses/remove",
            "_rustcode/provider/credentials",
            "_rustcode/login",
            "_rustcode/remote/pair",
            // Another machine must not mint a way into this one.
            "_rustcode/remote/connect_code",
            "_rustcode/remote/access",
            "_rustcode/server/status",
            "_rustcode/server/stop",
            "_rustcode/mcp/set",
            "_rustcode/data/query",
            "_rustcode/usage/plans",
            "_rustcode/worktrees/handoff",
            "_rustcode/desktop/call",
            "_rustcode/unknown",
            "unknown",
        ] {
            assert!(!allowed(method), "{method}");
        }
    }

    #[test]
    fn only_full_devices_can_read_images_outside_thread_folders() {
        use super::super::access::Access;
        let method = "_rustcode/attachments/read";
        let normal = json!({"params": {"path": "/tmp/image.png", "sessionId": "thread"}});
        assert!(remote_frame_refusal(Access::Read, &normal, method).is_none());
        for params in [
            json!({"path": "/home/user/image.png", "sessionId": "thread", "outside": true}),
            json!(["/home/user/image.png", 0, "thread", true]),
        ] {
            let frame = json!({"params": params});
            assert!(remote_frame_refusal(Access::Read, &frame, method).is_some());
            assert!(remote_frame_refusal(Access::Threads, &frame, method).is_some());
            assert!(remote_frame_refusal(Access::Full, &frame, method).is_none());
        }
    }

    #[test]
    fn remote_settings_cannot_enable_desktop_control() {
        let enable = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "_rustcode/settings/set",
            "params": { "values": { "desktop-control": { "enabled": true } } }
        });
        assert!(
            remote_frame_refusal(
                super::super::access::Access::Full,
                &enable,
                "_rustcode/settings/set"
            )
            .is_some()
        );
        let disable = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "_rustcode/settings/set",
            "params": { "values": { "desktop-control": { "enabled": false } } }
        });
        assert!(
            remote_frame_refusal(
                super::super::access::Access::Full,
                &disable,
                "_rustcode/settings/set"
            )
            .is_none()
        );
        assert!(
            remote_frame_refusal(
                super::super::access::Access::Full,
                &json!({}),
                "_rustcode/desktop/call"
            )
            .is_some()
        );
    }

    #[test]
    fn every_method_a_lower_access_level_names_is_one_the_relay_carries() {
        for method in super::super::access::READ
            .iter()
            .chain(super::super::access::THREADS)
        {
            assert!(allowed(method), "{method}");
        }
        for method in EXACT_METHODS {
            let level = super::super::access::needed(method);
            assert!(level > super::super::access::Access::None, "{method}");
        }
    }

    #[test]
    fn a_threads_device_can_clean_up_a_merged_delegate_worktree_but_a_read_device_cannot() {
        use super::super::access::{Access, needed};
        let method = "_rustcode/worktrees/cleanup";
        let frame = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": {"path": "/work/delegate", "branch": "fix/x", "headSha": "", "merged": true},
        });
        assert_eq!(needed(method), Access::Threads);
        assert!(matches!(
            evaluate_inbound_value(Access::Threads, &PendingRequests::default(), frame.clone()),
            InboundDecision::Forward(_)
        ));
        assert!(matches!(
            evaluate_inbound_value(Access::Read, &PendingRequests::default(), frame),
            InboundDecision::Reply(_)
        ));
    }

    #[test]
    fn a_threads_device_can_pin_and_confirm_a_queued_prompt_it_sends() {
        use super::super::access::{Access, needed};
        for (method, params) in [
            (
                "_rustcode/session/queuedPromptReceipt",
                json!({"sessionId": "thread", "deliveryId": "queued-1", "prepare": true}),
            ),
            (
                "_rustcode/session/pin",
                json!({"session_id": "thread", "pinned": true}),
            ),
        ] {
            let frame = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
            assert_eq!(needed(method), Access::Threads, "{method}");
            assert!(remote_frame_refusal(Access::Threads, &frame, method).is_none());
            assert!(matches!(
                evaluate_inbound_value(Access::Threads, &PendingRequests::default(), frame),
                InboundDecision::Forward(_)
            ));
        }
    }
}
