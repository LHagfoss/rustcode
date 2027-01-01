//! A desktop's restricted ACP connection to the per-user server.
use super::gateway::MAX_FRAME_BYTES;
use super::handshake::ErrorCode;
use super::router::{ConnectionControl, PeerPermissions};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};

// The device's socket, plain or over the gateway's own TLS.
use super::transport::Socket;

const OUTBOUND_FRAMES: usize = 1024;
const OUTBOUND_BYTES: usize = 16 * 1024 * 1024;
const CONTROL_MESSAGES: usize = 64;
const WRITE_BATCH_FRAMES: usize = 32;
const WRITE_BATCH_BYTES: usize = 64 * 1024;

// The permit travels with each frame, covering queued and in-flight writes.
struct OutboundFrame {
    text: String,
    _bytes: tokio::sync::OwnedSemaphorePermit,
}

struct OutboundQueue {
    priority: tokio::sync::mpsc::Sender<OutboundFrame>,
    stream: tokio::sync::mpsc::Sender<OutboundFrame>,
    bytes: Arc<tokio::sync::Semaphore>,
    control: Arc<ConnectionControl>,
}

struct OutboundReceiver {
    priority: tokio::sync::mpsc::Receiver<OutboundFrame>,
    stream: tokio::sync::mpsc::Receiver<OutboundFrame>,
}

impl OutboundReceiver {
    async fn recv(&mut self) -> Option<OutboundFrame> {
        tokio::select! {
            biased;
            frame = self.priority.recv() => frame,
            frame = self.stream.recv() => frame,
        }
    }

    fn try_recv(&mut self) -> Option<OutboundFrame> {
        self.priority
            .try_recv()
            .ok()
            .or_else(|| self.stream.try_recv().ok())
    }
}

impl OutboundQueue {
    fn new(control: Arc<ConnectionControl>) -> (Self, OutboundReceiver) {
        let (priority_tx, priority_rx) = tokio::sync::mpsc::channel(OUTBOUND_FRAMES);
        let (stream_tx, stream_rx) = tokio::sync::mpsc::channel(OUTBOUND_FRAMES);
        (
            Self {
                priority: priority_tx,
                stream: stream_tx,
                bytes: Arc::new(tokio::sync::Semaphore::new(OUTBOUND_BYTES)),
                control,
            },
            OutboundReceiver {
                priority: priority_rx,
                stream: stream_rx,
            },
        )
    }

    fn send(&self, text: String, priority: bool) -> Result<(), ErrorCode> {
        let permit = u32::try_from(text.len())
            .ok()
            .and_then(|length| Arc::clone(&self.bytes).try_acquire_many_owned(length).ok());
        if let Some(permit) = permit {
            let sender = if priority {
                &self.priority
            } else {
                &self.stream
            };
            if sender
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
        let _ = self.inspect(frame);
    }

    /// Inspect an engine frame once: remember server-to-client request ids and
    /// report whether the frame carries a JSON-RPC `id` (response or request)
    /// so it jumps ahead of bulk streaming notifications on slow links.
    fn inspect(&self, frame: &str) -> bool {
        // Every frame the server sends passes here, most of them transcript
        // chunks: read the two fields that decide and skip the rest unbuilt.
        #[derive(serde::Deserialize)]
        struct Head<'a> {
            #[serde(borrow, default)]
            method: Option<std::borrow::Cow<'a, str>>,
            #[serde(default)]
            id: Option<Value>,
        }
        let Ok(Head { method, id }) = serde_json::from_str::<Head>(frame) else {
            return false;
        };
        let Some(id) = id.filter(|id| id.is_string() || id.is_number()) else {
            return false;
        };
        if method.is_some() {
            let id = id.to_string();
            let mut pending = self.0.lock().unwrap();
            if !pending.contains(&id) {
                if pending.len() >= MAX_PENDING_REQUESTS {
                    pending.pop_front();
                }
                pending.push_back(id);
            }
        }
        true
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
    "_rustcode/session/todos",
    "_rustcode/folders/sync",
    "_rustcode/session/show",
    "_rustcode/session/queuedPromptReceipt",
    "_rustcode/session/followUpAnswer",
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
    "_rustcode/paired/thread_inventory",
    "_rustcode/paired/read_thread",
    "_rustcode/paired/usage",
    "_rustcode/paired/query",
    "_rustcode/paired/interrupt",
    "_rustcode/paired/start",
    "_rustcode/paired/message",
    "_rustcode/paired/status",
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
    "_rustcode/session/handoffPreview",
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
        && (setting.get("enabled").and_then(Value::as_bool) != Some(false)
            || setting.get("background_only").is_some()
            || setting.get("prefer_ardia").is_some())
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
    evaluate_inbound_with_permissions(
        PeerPermissions {
            access,
            data_queries: false,
        },
        pending,
        value,
    )
}

fn evaluate_inbound_with_permissions(
    permissions: PeerPermissions,
    pending: &PendingRequests,
    value: Value,
) -> InboundDecision {
    let access = permissions.access;
    if !value.is_object() || value["jsonrpc"] != "2.0" {
        return InboundDecision::Invalid;
    }
    if let Some(method) = value.get("method") {
        let refused = match method.as_str() {
            Some(method) => remote_frame_refusal(access, &value, method).or_else(|| {
                (method == "_rustcode/paired/query" && !permissions.data_queries).then(|| {
                    "data queries require a separate grant from this machine's owner".to_owned()
                })
            }),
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
    let (control_tx, mut control_rx) = tokio::sync::mpsc::channel::<Message>(CONTROL_MESSAGES);
    let pending = PendingRequests::default();
    let started = tokio::time::Instant::now();
    let last_heard_ms = Arc::new(AtomicU64::new(0));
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
            let priority = pending.inspect(&text);
            if sink
                .send(text.trim_end_matches(['\r', '\n']).to_owned(), priority)
                .is_err()
            {
                return Some(ErrorCode::SlowConsumer);
            }
        }
    };
    let inbound_heard = Arc::clone(&last_heard_ms);
    let inbound = async {
        loop {
            let message = reader.next().await;
            inbound_heard.store(
                started.elapsed().as_millis().min(u64::MAX as u128) as u64,
                Ordering::Relaxed,
            );
            match message {
                Some(Ok(Message::Text(text))) => {
                    let Ok(value) = serde_json::from_str::<Value>(&text) else {
                        return Some(ErrorCode::InvalidFrame);
                    };
                    match evaluate_inbound_with_permissions(control.permissions(), &pending, value)
                    {
                        InboundDecision::Forward(value) => {
                            // Forward the same parsed object that was authorized, avoiding
                            // duplicate-key parser differences. Resume metadata is opaque.
                            let line = value.to_string() + "\n";
                            if !matches!(
                                tokio::time::timeout(
                                    write_timeout,
                                    server_write.write_all(line.as_bytes()),
                                )
                                .await,
                                Ok(Ok(()))
                            ) {
                                return None;
                            }
                        }
                        InboundDecision::Reply(error) => {
                            if control_tx
                                .try_send(Message::text(error.to_string()))
                                .is_err()
                            {
                                control.close(ErrorCode::SlowConsumer);
                                return Some(ErrorCode::SlowConsumer);
                            }
                        }
                        InboundDecision::Ignore => continue,
                        InboundDecision::Invalid => return Some(ErrorCode::InvalidFrame),
                    }
                }
                Some(Ok(Message::Ping(payload))) => {
                    if control_tx.try_send(Message::Pong(payload)).is_err() {
                        control.close(ErrorCode::SlowConsumer);
                        return Some(ErrorCode::SlowConsumer);
                    }
                }
                Some(Ok(Message::Pong(_) | Message::Frame(_))) => {}
                Some(Ok(Message::Binary(_))) => return Some(ErrorCode::InvalidFrame),
                _ => return None,
            }
        }
    };
    let outbound = async {
        let mut ping =
            tokio::time::interval_at(tokio::time::Instant::now() + ping_interval, ping_interval);
        loop {
            tokio::select! {
                biased;
                control_msg = control_rx.recv() => {
                    let msg = control_msg?;
                    if !matches!(tokio::time::timeout(write_timeout, writer.send(msg)).await, Ok(Ok(()))) {
                        return None;
                    }
                }
                frame = queue.recv() => {
                    let first = frame?;
                    let mut batch_bytes = first.text.len();
                    let mut frames = vec![first];
                    while frames.len() < WRITE_BATCH_FRAMES
                        && batch_bytes < WRITE_BATCH_BYTES
                        && control_rx.is_empty()
                    {
                        let Some(next) = queue.try_recv() else {
                            break;
                        };
                        batch_bytes += next.text.len();
                        frames.push(next);
                    }
                    let mut permits = Vec::with_capacity(frames.len());
                    let texts = coalesce_outbound_frames(frames, &mut permits);
                    let write_batch = async {
                        for text in texts {
                            writer.feed(Message::text(text)).await?;
                        }
                        writer.flush().await
                    };
                    if !matches!(tokio::time::timeout(write_timeout, write_batch).await, Ok(Ok(()))) {
                        return None;
                    }
                    drop(permits);
                }
                _ = ping.tick() => {
                    let elapsed_ms = started.elapsed().as_millis().min(u64::MAX as u128) as u64;
                    let silent = Duration::from_millis(
                        elapsed_ms.saturating_sub(last_heard_ms.load(Ordering::Relaxed)),
                    );
                    if silent >= idle_timeout {
                        return Some(ErrorCode::IdleTimeout);
                    }
                    if !matches!(
                        tokio::time::timeout(write_timeout, writer.send(Message::Ping(Default::default()))).await,
                        Ok(Ok(()))
                    ) {
                        return None;
                    }
                }
            }
        }
    };
    tokio::select! {
        result = produce => result,
        result = inbound => result,
        result = outbound => result,
    }
}

struct StreamTextChunk {
    session_id: String,
    session_update: &'static str,
    meta: Option<Value>,
    text: String,
}

impl StreamTextChunk {
    fn parse(frame: &str) -> Option<Self> {
        if !frame.contains("\"session/update\"") || !frame.contains("_chunk\"") {
            return None;
        }
        let Value::Object(mut root) = serde_json::from_str::<Value>(frame).ok()? else {
            return None;
        };
        if root.contains_key("id") || root.len() != 3 {
            return None;
        }
        if root.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
            || root.get("method").and_then(Value::as_str) != Some("session/update")
        {
            return None;
        }
        let Value::Object(mut params) = root.remove("params")? else {
            return None;
        };
        if params.len() != 2 {
            return None;
        }
        let Value::String(session_id) = params.remove("sessionId")? else {
            return None;
        };
        let Value::Object(mut update) = params.remove("update")? else {
            return None;
        };
        let session_update = match update.remove("sessionUpdate")?.as_str()? {
            "agent_message_chunk" => "agent_message_chunk",
            "agent_thought_chunk" => "agent_thought_chunk",
            _ => return None,
        };
        let meta = update.remove("_meta");
        let Value::Object(mut content) = update.remove("content")? else {
            return None;
        };
        if !update.is_empty() || content.len() != 2 {
            return None;
        }
        if content.remove("type")?.as_str()? != "text" {
            return None;
        }
        let Value::String(text) = content.remove("text")? else {
            return None;
        };
        Some(Self {
            session_id,
            session_update,
            meta,
            text,
        })
    }

    fn matches(&self, other: &Self) -> bool {
        self.session_id == other.session_id
            && self.session_update == other.session_update
            && self.meta == other.meta
    }

    fn into_json(self) -> String {
        let mut update = serde_json::Map::with_capacity(3);
        update.insert(
            "sessionUpdate".to_owned(),
            Value::String(self.session_update.to_owned()),
        );
        update.insert(
            "content".to_owned(),
            json!({ "type": "text", "text": self.text }),
        );
        if let Some(meta) = self.meta {
            update.insert("_meta".to_owned(), meta);
        }
        json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": self.session_id,
                "update": Value::Object(update),
            }
        })
        .to_string()
    }
}

/// Merge adjacent queued text/thought stream notifications for the same
/// session so each batch pays the JSON-RPC envelope once instead of per token.
fn coalesce_text_frames(frames: Vec<String>) -> Vec<String> {
    if frames.len() <= 1 {
        return frames;
    }
    let mut out = Vec::with_capacity(frames.len());
    let mut pending: Option<(StreamTextChunk, String, bool)> = None;
    for frame in frames {
        match (pending.take(), StreamTextChunk::parse(&frame)) {
            (Some((mut current, raw, _)), Some(next))
                if current.matches(&next)
                    && current.text.len().saturating_add(next.text.len()) <= WRITE_BATCH_BYTES =>
            {
                current.text.push_str(&next.text);
                pending = Some((current, raw, true));
            }
            (Some((current, raw, merged)), next) => {
                out.push(if merged { current.into_json() } else { raw });
                match next {
                    Some(chunk) => pending = Some((chunk, frame, false)),
                    None => out.push(frame),
                }
            }
            (None, Some(chunk)) => pending = Some((chunk, frame, false)),
            (None, None) => out.push(frame),
        }
    }
    if let Some((current, raw, merged)) = pending {
        out.push(if merged { current.into_json() } else { raw });
    }
    out
}

fn coalesce_outbound_frames(
    frames: Vec<OutboundFrame>,
    permits: &mut Vec<tokio::sync::OwnedSemaphorePermit>,
) -> Vec<String> {
    let mut texts = Vec::with_capacity(frames.len());
    for OutboundFrame { text, _bytes } in frames {
        permits.push(_bytes);
        texts.push(text);
    }
    coalesce_text_frames(texts)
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
            Duration::from_secs(30),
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
            sink.send("x".repeat(1024 * 1024), false).unwrap();
        }
        assert_eq!(sink.bytes.available_permits(), 0);
        let frame = queue.recv().await.unwrap();
        assert_eq!(
            sink.bytes.available_permits(),
            0,
            "in-flight frame still counts"
        );
        drop(frame);
        sink.send("x".repeat(1024 * 1024), false).unwrap();
        assert_eq!(sink.send("x".into(), false), Err(ErrorCode::SlowConsumer));
        assert!(control.cancel.is_cancelled());
        assert_eq!(control.reason(), ErrorCode::SlowConsumer);
    }

    #[tokio::test]
    async fn outbound_queue_delivers_priority_control_frames_before_stream_backlog() {
        let control = Arc::new(ConnectionControl::new(
            tokio_util::sync::CancellationToken::new(),
        ));
        let (sink, mut queue) = OutboundQueue::new(control);
        sink.send(
            r#"{"jsonrpc":"2.0","method":"session/update"}"#.into(),
            false,
        )
        .unwrap();
        sink.send(
            r#"{"jsonrpc":"2.0","method":"session/update"}"#.into(),
            false,
        )
        .unwrap();
        sink.send(
            r#"{"jsonrpc":"2.0","id":7,"result":{"accepted":true}}"#.into(),
            true,
        )
        .unwrap();
        let first = queue.recv().await.unwrap();
        assert!(first.text.contains(r#""accepted":true"#));
        let second = queue.try_recv().unwrap();
        assert!(second.text.contains("session/update"));
        let third = queue.try_recv().unwrap();
        assert!(third.text.contains("session/update"));
        assert!(queue.try_recv().is_none());
    }

    #[test]
    fn pending_requests_inspect_classifies_control_frames_vs_notifications() {
        let pending = PendingRequests::default();
        assert!(!pending.inspect(r#"{"jsonrpc":"2.0","method":"session/update","params":{}}"#));
        assert!(pending.inspect(r#"{"jsonrpc":"2.0","id":42,"result":{"accepted":true}}"#));
        assert!(!pending.answer(&json!(42)));
        assert!(
            pending.inspect(r#"{"jsonrpc":"2.0","id":9,"method":"session/request_permission"}"#)
        );
        assert!(pending.answer(&json!(9)));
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
                "_rustcode/session/todos",
                "_rustcode/folders/sync",
                "_rustcode/session/show",
                "_rustcode/session/queuedPromptReceipt",
                "_rustcode/session/followUpAnswer",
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
                "_rustcode/paired/thread_inventory",
                "_rustcode/paired/read_thread",
                "_rustcode/paired/usage",
                "_rustcode/paired/query",
                "_rustcode/paired/interrupt",
                "_rustcode/paired/start",
                "_rustcode/paired/message",
                "_rustcode/paired/status",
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
                "_rustcode/session/handoffPreview",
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
            "_rustcode/capabilities/mcp/update",
            "_rustcode/capabilities/mcp/remove",
            "_rustcode/capabilities/mcp/restart",
            "_rustcode/capabilities/mcp/logout",
            "_rustcode/threads/search",
            "_rustcode/paired/thread_inventory",
            "_rustcode/paired/read_thread",
            "_rustcode/paired/usage",
            "_rustcode/paired/query",
            "_rustcode/paired/interrupt",
            "_rustcode/paired/start",
            "_rustcode/paired/message",
            "_rustcode/paired/status",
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
            "_rustcode/session/handoffPreview",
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
            "_rustcode/usage/reset",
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
    fn query_requires_both_read_access_and_the_separate_grant() {
        use super::super::access::Access;
        let pending = PendingRequests::default();
        let query = json!({"jsonrpc":"2.0", "id":1, "method":"_rustcode/paired/query", "params":{"sql":"SELECT 1"}});
        for (access, data_queries, allowed) in [
            (Access::None, true, false),
            (Access::Read, false, false),
            (Access::Full, false, false),
            (Access::Read, true, true),
        ] {
            let decision = evaluate_inbound_with_permissions(
                PeerPermissions {
                    access,
                    data_queries,
                },
                &pending,
                query.clone(),
            );
            assert_eq!(matches!(decision, InboundDecision::Forward(_)), allowed);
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
        let browser = json!({
            "params": {"values": {"desktop-control": {"enabled": false, "prefer_ardia": true}}}
        });
        assert!(
            remote_frame_refusal(
                super::super::access::Access::Full,
                &browser,
                "_rustcode/settings/set"
            )
            .is_some()
        );
        let relax = json!({
            "params": {"values": {"desktop-control": {"enabled": false, "background_only": false}}}
        });
        assert!(
            remote_frame_refusal(
                super::super::access::Access::Full,
                &relax,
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
                "_rustcode/session/followUpAnswer",
                json!({"sessionId": "thread", "deliveryId": "delivery", "toolCallId": "question", "response": {}}),
            ),
            (
                "_rustcode/session/queuedPromptReceipt",
                json!({"sessionId": "thread", "deliveryId": "queued-1", "prepare": true}),
            ),
            (
                "_rustcode/session/pin",
                json!({"session_id": "thread", "pinned": true}),
            ),
            (
                "_rustcode/session/todos",
                json!({"session_id": "thread", "todos": []}),
            ),
            (
                "_rustcode/session/show",
                json!({"session_id": "thread", "machine": "gw-a", "shown": true}),
            ),
        ] {
            let frame = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
            assert_eq!(needed(method), Access::Threads, "{method}");
            assert!(remote_frame_refusal(Access::Threads, &frame, method).is_none());
            assert!(remote_frame_refusal(Access::Read, &frame, method).is_some());
            assert!(matches!(
                evaluate_inbound_value(Access::Threads, &PendingRequests::default(), frame),
                InboundDecision::Forward(_)
            ));
        }
    }

    #[test]
    fn coalesces_adjacent_stream_chunks_and_preserves_boundaries() {
        let msg = |session: &str, text: &str| {
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": text }
                    }
                }
            })
            .to_string()
        };
        let thought = |session: &str, text: &str, source: &str| {
            json!({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session,
                    "update": {
                        "sessionUpdate": "agent_thought_chunk",
                        "content": { "type": "text", "text": text },
                        "_meta": { "rustcode": { "thoughtSource": source } }
                    }
                }
            })
            .to_string()
        };
        let response = json!({"jsonrpc": "2.0", "id": 7, "result": {"ok": true}}).to_string();
        let annotated = json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": "s1",
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "x", "annotations": {"k": 1} }
                }
            }
        })
        .to_string();

        let input = vec![
            msg("s1", "Hel"),
            msg("s1", "lo "),
            msg("s1", "world"),
            msg("s2", "other"),
            thought("s1", "a", "raw"),
            thought("s1", "b", "raw"),
            thought("s1", "c", "summary"),
            response.clone(),
            annotated.clone(),
        ];
        let input_bytes: usize = input.iter().map(String::len).sum();
        let out = coalesce_text_frames(input);
        let out_bytes: usize = out.iter().map(String::len).sum();
        assert_eq!(out.len(), 6);
        assert!(out_bytes < input_bytes);

        let first: Value = serde_json::from_str(&out[0]).unwrap();
        assert_eq!(first["params"]["update"]["content"]["text"], "Hello world");
        let second: Value = serde_json::from_str(&out[1]).unwrap();
        assert_eq!(second["params"]["sessionId"], "s2");
        let third: Value = serde_json::from_str(&out[2]).unwrap();
        assert_eq!(third["params"]["update"]["content"]["text"], "ab");
        assert_eq!(
            third["params"]["update"]["_meta"]["rustcode"]["thoughtSource"],
            "raw"
        );
        let fourth: Value = serde_json::from_str(&out[3]).unwrap();
        assert_eq!(fourth["params"]["update"]["content"]["text"], "c");
        assert_eq!(out[4], response);
        assert_eq!(out[5], annotated);
    }
}
