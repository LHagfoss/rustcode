//! Socket-level tests of the gateway. Every wait is bounded, every listener
//! binds `127.0.0.1:0`, and every gateway lives in its own temporary
//! configuration directory.

use super::*;
use crate::remote_gateway::address::plan_listen;
use crate::remote_gateway::control;
use crate::remote_gateway::handshake::MAX_HANDSHAKE_FRAME_BYTES;
use crate::remote_gateway::pairing::{ATTEMPTS_PER_CHALLENGE, HOST_FAILURE_LIMIT, QrPayload};
use crate::remote_gateway::router::NoSessionsRouter;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::{WebSocketStream, client_async, tungstenite::Message};

const WAIT: Duration = Duration::from_secs(10);

async fn bounded<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(WAIT, future)
        .await
        .expect("test step timed out")
}

/// Records what reaches the router, so tests can prove nothing does before
/// authentication, and optionally echoes frames to every connected device.
#[derive(Default)]
struct RecordingRouter {
    broadcast: bool,
    frames: Mutex<Vec<(String, String)>>,
    sinks: Mutex<Vec<FrameSink>>,
    disconnected: Mutex<Vec<String>>,
}

impl FrameRouter for RecordingRouter {
    fn connected(&self, _device: &DeviceContext, sink: &FrameSink) {
        self.sinks.lock().unwrap().push(sink.clone());
    }

    fn frame(&self, device: &DeviceContext, frame: &str, sink: &FrameSink) {
        self.frames
            .lock()
            .unwrap()
            .push((device.device_id.clone(), frame.to_string()));
        if self.broadcast {
            for sink in self.sinks.lock().unwrap().iter() {
                let _ = sink.send(frame.to_string());
            }
        } else {
            NoSessionsRouter.frame(device, frame, sink);
        }
    }

    fn disconnected(&self, device: &DeviceContext) {
        self.disconnected
            .lock()
            .unwrap()
            .push(device.device_id.clone());
    }
}

struct Harness {
    _dir: tempfile::TempDir,
    lifecycle: RemoteLifecycle,
    addr: SocketAddr,
    router: Arc<RecordingRouter>,
    shared: Arc<Shared>,
    shutdown: CancellationToken,
    task: tokio::task::JoinHandle<Result<()>>,
}

impl Harness {
    async fn start() -> Self {
        Self::start_with(Limits::default(), RecordingRouter::default()).await
    }

    async fn start_with(limits: Limits, router: RecordingRouter) -> Self {
        Self::start_on(
            plan_listen("127.0.0.1", None, &[]).unwrap(),
            None,
            limits,
            router,
        )
        .await
    }

    async fn start_on(
        plan: ListenPlan,
        replan: Option<Replan>,
        limits: Limits,
        router: RecordingRouter,
    ) -> Self {
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let lifecycle = RemoteLifecycle::new(dir.path());
        let router = Arc::new(router);
        let gateway = Gateway::bind(
            &lifecycle,
            GatewayConfig {
                replan,
                plan,
                port: 0,
                router: router.clone(),
                sessions: None,
                limits,
            },
        )
        .await
        .unwrap();
        let addr = gateway.local_addr();
        let shutdown = gateway.shutdown_token();
        let shared = Arc::clone(&gateway.shared);
        let task = tokio::spawn(gateway.run());
        Self {
            _dir: dir,
            lifecycle,
            addr,
            router,
            shared,
            shutdown,
            task,
        }
    }

    async fn offer(&self) -> OfferDetails {
        bounded(self.lifecycle.pair()).await.unwrap()
    }

    async fn status(&self) -> GatewayStatus {
        bounded(self.lifecycle.status()).await.unwrap().unwrap()
    }

    /// Pair a fresh device and return its open connection and credentials.
    async fn paired_device(&self, name: &str) -> (Client, String, String) {
        let offer = self.offer().await;
        let mut client = Client::connect(self.addr).await;
        client
            .send(json!({
                "type": "pair",
                "protocol_version": 1,
                "method": "credential",
                "secret": offer.credential.expose(),
                "device_name": name,
            }))
            .await;
        let paired = client.next_json().await;
        assert_eq!(paired["type"], "paired", "{paired}");
        let id = paired["device_id"].as_str().unwrap().to_string();
        let token = paired["token"].as_str().unwrap().to_string();
        (client, id, token)
    }

    async fn stop(self) {
        self.shutdown.cancel();
        bounded(self.task).await.unwrap().unwrap();
    }
}

struct Client {
    socket: WebSocketStream<TcpStream>,
}

impl Client {
    async fn connect(addr: SocketAddr) -> Self {
        let stream = bounded(TcpStream::connect(addr)).await.unwrap();
        let (socket, _) = bounded(client_async(format!("ws://{addr}/"), stream))
            .await
            .expect("websocket upgrade");
        Self { socket }
    }

    async fn send(&mut self, value: Value) {
        self.send_text(value.to_string()).await;
    }

    async fn send_text(&mut self, text: String) {
        bounded(self.socket.send(Message::text(text)))
            .await
            .expect("send frame");
    }

    /// Next text frame as JSON; pings are skipped.
    async fn next_json(&mut self) -> Value {
        loop {
            match bounded(self.socket.next()).await {
                Some(Ok(Message::Text(text))) => {
                    return serde_json::from_str(text.as_str()).expect("JSON frame");
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                other => panic!("expected a text frame, got {other:?}"),
            }
        }
    }

    /// The connection ends without another text frame.
    async fn expect_closed(&mut self) {
        loop {
            match bounded(self.socket.next()).await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => return,
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                Some(Ok(other)) => panic!("expected the connection to close, got {other:?}"),
            }
        }
    }

    async fn expect_error(&mut self, code: &str) -> Value {
        let frame = self.next_json().await;
        assert_eq!(frame["type"], "error", "{frame}");
        assert_eq!(frame["code"], code, "{frame}");
        self.expect_closed().await;
        frame
    }

    async fn pair(addr: SocketAddr, method: &str, secret: &str) -> Value {
        let mut client = Self::connect(addr).await;
        client
            .send(json!({
                "type": "pair",
                "protocol_version": 1,
                "method": method,
                "secret": secret,
                "device_name": "phone",
            }))
            .await;
        client.next_json().await
    }

    async fn authenticate(addr: SocketAddr, device_id: &str, token: &str) -> (Self, Value) {
        let mut client = Self::connect(addr).await;
        client
            .send(json!({
                "type": "authenticate",
                "protocol_version": 1,
                "device_id": device_id,
                "token": token,
            }))
            .await;
        let frame = client.next_json().await;
        (client, frame)
    }
}

#[tokio::test]
async fn pairing_with_the_manual_code_yields_a_token_that_authenticates() {
    let harness = Harness::start().await;
    let offer = harness.offer().await;
    assert_eq!(offer.advertised_address, harness.addr.to_string());
    let status = harness.status().await;
    assert!(status.pairing_open);
    assert_eq!(
        offer.instance_id.as_deref(),
        Some(status.instance_id.as_str())
    );

    let mut client = Client::connect(harness.addr).await;
    client
        .send(json!({
            "type": "pair",
            "protocol_version": 1,
            "method": "code",
            "secret": offer.code.expose(),
            "device_name": "Lars's iPhone",
        }))
        .await;
    let paired = client.next_json().await;
    assert_eq!(paired["type"], "paired", "{paired}");
    assert_eq!(paired["protocol_version"], 1);
    assert_eq!(paired["device_name"], "Lars's iPhone");
    assert_eq!(paired["gateway_id"], offer.gateway_id);
    let status = harness.status().await;
    assert_eq!(paired["instance_id"], status.instance_id);
    assert!(!status.pairing_open);
    let device_id = paired["device_id"].as_str().unwrap();
    let token = paired["token"].as_str().unwrap();

    // The pairing connection is authenticated; the stub router answers it.
    client.send(json!({"type": "list_sessions"})).await;
    let reply = client.next_json().await;
    assert_eq!(reply["type"], "error");
    assert_eq!(reply["code"], "not_implemented");

    // The token works on a new connection and only its digest is on disk.
    let (mut second, authenticated) = Client::authenticate(harness.addr, device_id, token).await;
    assert_eq!(authenticated["type"], "authenticated", "{authenticated}");
    assert_eq!(authenticated["device_id"], device_id);
    assert_eq!(authenticated["gateway_id"], offer.gateway_id);
    second.send(json!({"type": "anything"})).await;
    assert_eq!(second.next_json().await["code"], "not_implemented");

    let stored = std::fs::read_to_string(harness.lifecycle.devices_path()).unwrap();
    assert!(!stored.contains(token));
    assert!(stored.contains(device_id));
    let mode = std::fs::metadata(harness.lifecycle.devices_path())
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
    assert_eq!(harness.status().await.connections.len(), 2);
    harness.stop().await;
}

#[tokio::test]
async fn nothing_but_a_handshake_error_is_sent_before_authentication() {
    let harness = Harness::start().await;
    let (_paired, device_id, _token) = harness.paired_device("phone").await;

    // A session operation as first frame.
    let mut client = Client::connect(harness.addr).await;
    client
        .send(json!({"type": "list_sessions", "protocol_version": 1}))
        .await;
    client.expect_error("invalid_frame").await;

    // A wrong token, an unknown device and a newer protocol version.
    let (mut client, frame) = Client::authenticate(harness.addr, &device_id, "wrong-token").await;
    assert_eq!(frame["code"], "unauthorized", "{frame}");
    client.expect_closed().await;
    let (mut client, frame) = Client::authenticate(harness.addr, "ffffffffffffffff", "x").await;
    assert_eq!(frame["code"], "unauthorized", "{frame}");
    client.expect_closed().await;
    let mut client = Client::connect(harness.addr).await;
    client
        .send(json!({"type": "authenticate", "protocol_version": 2, "device_id": device_id, "token": "x"}))
        .await;
    client.expect_error("unsupported_version").await;

    // Binary and oversized first frames.
    let mut client = Client::connect(harness.addr).await;
    bounded(client.socket.send(Message::binary(vec![1u8, 2, 3])))
        .await
        .unwrap();
    client.expect_error("invalid_frame").await;
    let mut client = Client::connect(harness.addr).await;
    client
        .send_text("x".repeat(MAX_HANDSHAKE_FRAME_BYTES + 1))
        .await;
    client.expect_error("frame_too_large").await;

    // None of those sockets reached the router or the live registry.
    assert!(harness.router.frames.lock().unwrap().is_empty());
    assert_eq!(harness.router.sinks.lock().unwrap().len(), 1);
    assert_eq!(harness.status().await.connections.len(), 1);
    harness.stop().await;
}

#[tokio::test]
async fn browser_origins_are_refused_at_the_upgrade() {
    use tokio_tungstenite::tungstenite::{Error, client::IntoClientRequest};

    let harness = Harness::start().await;
    for origin in [
        "https://example.test",
        "http://127.0.0.1:7878",
        "null",
        "chrome-extension://abc",
        "rustcode-mobile://app/",
    ] {
        let mut request = format!("ws://{}/", harness.addr)
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
        let stream = bounded(TcpStream::connect(harness.addr)).await.unwrap();
        match bounded(client_async(request, stream)).await {
            Err(Error::Http(response)) => assert_eq!(response.status(), 403, "{origin}"),
            other => panic!(
                "expected a refused upgrade for {origin}, got {:?}",
                other.map(|_| ())
            ),
        }
    }
    // A native app built before it sent the native app origin is refused the
    // same way, and it is told nothing: the owner has to learn it here. The
    // five refusals are one entry with five attempts.
    let status = harness.status().await;
    assert_eq!(status.refused_connections.len(), 1, "{status:?}");
    let refused = &status.refused_connections[0];
    assert_eq!(refused.reason, RefusalReason::UnexpectedOrigin);
    assert_eq!(refused.attempts, 5);
    assert_eq!(refused.protocol_version, None);
    assert!(refused.device_name.is_none());
    harness.stop().await;
}

/// The refusals the gateway holds once one with `reason` shows up; a refusal is
/// recorded by the connection's own task, so it can trail the client's last write.
async fn refusals_with(harness: &Harness, reason: RefusalReason) -> Vec<RefusedConnection> {
    for _ in 0..100 {
        let refused = harness.status().await.refused_connections;
        if refused.iter().any(|entry| entry.reason == reason) {
            return refused;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no {reason:?} refusal was recorded");
}

#[tokio::test]
async fn a_failed_tls_handshake_is_kept_for_the_owner() {
    let harness = Harness::start().await;
    // A ClientHello that goes nowhere, as from a device that gives up on the
    // certificate (one pinned to another install's).
    let mut stream = bounded(TcpStream::connect(harness.addr)).await.unwrap();
    bounded(stream.write_all(&[0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00]))
        .await
        .unwrap();
    bounded(stream.shutdown()).await.unwrap();
    let refused = refusals_with(&harness, RefusalReason::SecureConnection).await;
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert_eq!(refused[0].remote_addr, "127.0.0.1");
    assert!(refused[0].device_name.is_none());
    harness.stop().await;
}

#[tokio::test]
async fn a_first_frame_the_gateway_cannot_read_is_kept_for_the_owner() {
    let harness = Harness::start().await;
    // An app whose handshake differs from this host's: it speaks JSON, and
    // names itself, but its first frame is none of the requests.
    let mut client = Client::connect(harness.addr).await;
    client
        .send(json!({
            "type": "hello",
            "protocol_version": 1,
            "device_name": "Lars's iPhone",
            "platform": "ios",
        }))
        .await;
    client.expect_error("invalid_frame").await;
    let refused = refusals_with(&harness, RefusalReason::UnrecognizedRequest).await;
    assert_eq!(refused.len(), 1, "{refused:?}");
    assert_eq!(refused[0].device_name.as_deref(), Some("Lars's iPhone"));
    assert_eq!(refused[0].platform, "ios");
    harness.stop().await;
}

#[tokio::test]
async fn a_code_that_nobody_dialed_in_for_says_so() {
    let harness = Harness::start().await;
    assert_eq!(
        harness
            .status()
            .await
            .pairing
            .unwrap()
            .last_challenge_reached,
        None,
        "no code has been shown yet"
    );
    let _offer = harness.offer().await;
    assert_eq!(
        harness
            .status()
            .await
            .pairing
            .unwrap()
            .last_challenge_reached,
        Some(false),
        "a code is showing and no socket has reached the gateway"
    );
    // Any socket counts: the point is that the network path works.
    let _client = Client::connect(harness.addr).await;
    assert_eq!(
        harness
            .status()
            .await
            .pairing
            .unwrap()
            .last_challenge_reached,
        Some(true)
    );
    // A newer code starts over.
    let _again = harness.offer().await;
    assert_eq!(
        harness
            .status()
            .await
            .pairing
            .unwrap()
            .last_challenge_reached,
        Some(false)
    );
    harness.stop().await;
}

#[tokio::test]
async fn refusals_are_kept_for_the_owner_with_a_reason_and_no_secret() {
    let harness = Harness::start().await;
    let (_paired, device_id, _token) = harness.paired_device("phone").await;
    // Nothing was refused yet: pairing is not a refusal.
    assert!(harness.status().await.refused_connections.is_empty());

    // An app that speaks another protocol version, naming itself.
    let mut client = Client::connect(harness.addr).await;
    client
        .send(json!({
            "type": "authenticate",
            "protocol_version": 2,
            "device_id": device_id,
            "token": "s3cr3t-value-zzz",
            "device_name": "Lars's iPhone",
            "platform": "ios",
        }))
        .await;
    let frame = client.expect_error("unsupported_version").await;
    assert_eq!(frame["supported_versions"], json!([1]), "{frame}");
    // The same attempt again counts as one entry, not two.
    let mut again = Client::connect(harness.addr).await;
    again
        .send(json!({
            "type": "authenticate",
            "protocol_version": 2,
            "device_id": device_id,
            "token": "s3cr3t-value-zzz",
            "device_name": "Lars's iPhone",
            "platform": "ios",
        }))
        .await;
    again.expect_error("unsupported_version").await;

    // A device this host does not know.
    let (mut client, frame) = Client::authenticate(harness.addr, "ffffffffffffffff", "x").await;
    assert_eq!(frame["code"], "unauthorized", "{frame}");
    client.expect_closed().await;

    // A pairing code that does not match any challenge.
    let refused = Client::pair(harness.addr, "code", "0000-0000").await;
    assert_eq!(refused["code"], "pairing_failed", "{refused}");

    let status = harness.status().await;
    let reasons = status
        .refused_connections
        .iter()
        .map(|refused| refused.reason)
        .collect::<Vec<_>>();
    assert_eq!(
        reasons,
        [
            RefusalReason::PairingFailed,
            RefusalReason::Unauthorized,
            RefusalReason::UnsupportedVersion,
        ],
        "newest first, and only the reasons the owner can act on: {status:?}"
    );
    let version = &status.refused_connections[2];
    assert_eq!(version.attempts, 2);
    assert_eq!(version.device_name.as_deref(), Some("Lars's iPhone"));
    assert_eq!(version.device_kind, DeviceKind::Phone);
    assert_eq!(version.platform, "ios");
    assert_eq!(version.protocol_version, Some(2));
    assert_eq!(version.supported_versions, [1]);
    assert_eq!(version.remote_addr, "127.0.0.1");
    assert!(status.refused_connections[1].device_name.is_none());
    // A refused frame's token reaches neither the status nor its Debug form.
    assert!(!format!("{status:?}").contains("s3cr3t-value-zzz"));
    let json = serde_json::to_string(&status).unwrap();
    assert!(!json.contains("s3cr3t-value-zzz"));
    assert!(json.contains("\"refused_connections\""), "{json}");
    harness.stop().await;
}

#[tokio::test]
async fn the_native_app_origin_reaches_the_handshake() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let harness = Harness::start().await;
    let mut request = format!("ws://{}/", harness.addr)
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        "origin",
        crate::remote_gateway::transport::NATIVE_APP_ORIGIN
            .parse()
            .unwrap(),
    );
    let stream = bounded(TcpStream::connect(harness.addr)).await.unwrap();
    let (mut socket, _) = bounded(client_async(request, stream))
        .await
        .expect("the native app origin is accepted");

    // The upgrade succeeded, so the handshake frame is answered as usual.
    socket
        .send(Message::text(
            json!({"type": "authenticate", "protocol_version": 1, "device_id": "ffffffffffffffff", "token": "x"})
                .to_string(),
        ))
        .await
        .unwrap();
    let reply = bounded(socket.next()).await.unwrap().unwrap();
    let reply: Value = serde_json::from_str(reply.to_text().unwrap()).unwrap();
    assert_eq!(reply["code"], "unauthorized", "{reply}");
    harness.stop().await;
}

#[tokio::test]
async fn a_used_credential_or_code_cannot_pair_again() {
    let harness = Harness::start().await;
    let offer = harness.offer().await;
    let paired = Client::pair(harness.addr, "credential", offer.credential.expose()).await;
    assert_eq!(paired["type"], "paired", "{paired}");

    // Replay of the credential, and use of the code from the same challenge.
    let replay = Client::pair(harness.addr, "credential", offer.credential.expose()).await;
    assert_eq!(replay["code"], "pairing_failed", "{replay}");
    assert!(replay.get("token").is_none());
    let other = Client::pair(harness.addr, "code", offer.code.expose()).await;
    assert_eq!(other["code"], "pairing_failed", "{other}");
    assert_eq!(harness.lifecycle.devices().unwrap().len(), 1);

    // A new challenge invalidates the previous one even when unused.
    let stale = harness.offer().await;
    let fresh = harness.offer().await;
    let rejected = Client::pair(harness.addr, "code", stale.code.expose()).await;
    assert_eq!(rejected["code"], "pairing_failed", "{rejected}");
    let accepted = Client::pair(harness.addr, "code", fresh.code.expose()).await;
    assert_eq!(accepted["type"], "paired", "{accepted}");
    harness.stop().await;
}

#[tokio::test]
async fn attempt_limits_hold_across_rotating_connections() {
    let harness = Harness::start().await;
    let offer = harness.offer().await;
    // Five wrong codes, each from a brand-new socket.
    for _ in 0..ATTEMPTS_PER_CHALLENGE {
        let frame = Client::pair(harness.addr, "code", "0000-0000-wrong").await;
        assert_eq!(frame["code"], "pairing_failed", "{frame}");
    }
    // The challenge is gone: the right code and the right credential fail.
    let frame = Client::pair(harness.addr, "code", offer.code.expose()).await;
    assert_eq!(frame["code"], "pairing_failed", "{frame}");
    let frame = Client::pair(harness.addr, "credential", offer.credential.expose()).await;
    assert_eq!(frame["code"], "pairing_failed", "{frame}");

    // Keep guessing against fresh challenges until the host-wide budget is
    // spent; from then on even a correct code is refused, on any socket.
    let failures_so_far = usize::from(ATTEMPTS_PER_CHALLENGE) + 2;
    harness.offer().await;
    for _ in failures_so_far..HOST_FAILURE_LIMIT {
        let frame = Client::pair(harness.addr, "code", "wrong").await;
        assert_eq!(frame["code"], "pairing_failed", "{frame}");
    }
    let offer = harness.offer().await;
    for _ in 0..3 {
        let frame = Client::pair(harness.addr, "code", offer.code.expose()).await;
        assert_eq!(frame["code"], "rate_limited", "{frame}");
        assert!(frame["retry_after_secs"].as_u64().unwrap() > 0, "{frame}");
    }
    assert!(harness.lifecycle.devices().unwrap().is_empty());
    assert!(harness.router.sinks.lock().unwrap().is_empty());
    harness.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn racing_pairings_on_one_challenge_yield_exactly_one_device() {
    let harness = Harness::start().await;
    let offer = harness.offer().await;
    let mut racers = Vec::new();
    for _ in 0..4 {
        let addr = harness.addr;
        let credential = offer.credential.expose().to_string();
        racers.push(tokio::spawn(async move {
            Client::pair(addr, "credential", &credential).await
        }));
    }
    let mut paired = 0;
    for racer in racers {
        let frame = bounded(racer).await.unwrap();
        match frame["type"].as_str() {
            Some("paired") => paired += 1,
            _ => assert_eq!(frame["code"], "pairing_failed", "{frame}"),
        }
    }
    assert_eq!(paired, 1);
    assert_eq!(harness.lifecycle.devices().unwrap().len(), 1);
    harness.stop().await;
}

#[tokio::test]
async fn revoking_a_device_closes_its_connections_immediately() {
    let harness = Harness::start().await;
    let (mut first, device_id, token) = harness.paired_device("phone").await;
    let (mut second, frame) = Client::authenticate(harness.addr, &device_id, &token).await;
    assert_eq!(frame["type"], "authenticated");
    let (mut bystander, other_id, other_token) = harness.paired_device("tablet").await;

    let revocation = bounded(harness.lifecycle.revoke("phone")).await.unwrap();
    assert_eq!(revocation.device_id, device_id);
    assert_eq!(revocation.closed_connections, 2);
    assert!(revocation.gateway_running);
    // Gone from the live registry by the time revoke returns.
    let status = harness.status().await;
    assert_eq!(status.connections.len(), 1);
    assert_eq!(status.connections[0].device_id, other_id);

    first.expect_error("revoked").await;
    second.expect_error("revoked").await;
    let (mut retry, frame) = Client::authenticate(harness.addr, &device_id, &token).await;
    assert_eq!(frame["code"], "unauthorized", "{frame}");
    retry.expect_closed().await;
    assert!(
        harness
            .lifecycle
            .devices()
            .unwrap()
            .iter()
            .all(|device| device.id != device_id)
    );

    // The other device is untouched, live and for new connections.
    bystander.send(json!({"type": "ping"})).await;
    assert_eq!(bystander.next_json().await["code"], "not_implemented");
    let (_again, frame) = Client::authenticate(harness.addr, &other_id, &other_token).await;
    assert_eq!(frame["type"], "authenticated");
    assert!(bounded(harness.lifecycle.revoke("phone")).await.is_err());
    harness.stop().await;
}

#[tokio::test]
async fn silent_sockets_are_closed_at_the_handshake_deadline() {
    let limits = Limits {
        handshake_timeout: Duration::from_millis(200),
        ..Limits::default()
    };
    let harness = Harness::start_with(limits, RecordingRouter::default()).await;

    // Never upgrades: closed without a byte.
    let mut raw = bounded(TcpStream::connect(harness.addr)).await.unwrap();
    let mut buffer = [0u8; 64];
    assert_eq!(bounded(raw.read(&mut buffer)).await.unwrap_or(0), 0);

    // Trickles an HTTP request that never completes.
    let mut slow = bounded(TcpStream::connect(harness.addr)).await.unwrap();
    slow.write_all(b"GET / HTTP/1.1\r\nHost: x\r\n")
        .await
        .unwrap();
    assert_eq!(bounded(slow.read(&mut buffer)).await.unwrap_or(0), 0);

    // Upgrades, then says nothing.
    let mut idle = Client::connect(harness.addr).await;
    idle.expect_error("handshake_timeout").await;
    harness.stop().await;
}

#[tokio::test]
async fn unauthenticated_sockets_are_bounded_and_do_not_starve_devices() {
    let limits = Limits {
        handshake_timeout: Duration::from_millis(600),
        max_unauthenticated: 3,
        max_unauthenticated_per_ip: 3,
        ..Limits::default()
    };
    let harness = Harness::start_with(limits, RecordingRouter::default()).await;
    let (mut device, device_id, token) = harness.paired_device("phone").await;

    // Fill every unauthenticated slot with sockets that never speak.
    let mut held = Vec::new();
    for _ in 0..3 {
        held.push(bounded(TcpStream::connect(harness.addr)).await.unwrap());
    }
    // Let the gateway accept them before probing the limit.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let mut refused = bounded(TcpStream::connect(harness.addr)).await.unwrap();
    let mut buffer = [0u8; 16];
    let closed_at = Instant::now();
    assert_eq!(bounded(refused.read(&mut buffer)).await.unwrap_or(0), 0);
    assert!(
        closed_at.elapsed() < Duration::from_millis(300),
        "an over-limit socket must be dropped at once, not at the deadline"
    );

    // The authenticated device is unaffected by the flood.
    device.send(json!({"type": "ping"})).await;
    assert_eq!(device.next_json().await["code"], "not_implemented");

    // Slots come back when the silent sockets hit the deadline.
    for socket in &mut held {
        assert_eq!(bounded(socket.read(&mut buffer)).await.unwrap_or(0), 0);
    }
    let (_client, frame) = Client::authenticate(harness.addr, &device_id, &token).await;
    assert_eq!(frame["type"], "authenticated", "{frame}");
    harness.stop().await;
}

#[tokio::test]
async fn one_address_cannot_take_every_unauthenticated_slot() {
    let limits = Limits {
        handshake_timeout: Duration::from_secs(5),
        max_unauthenticated: 8,
        max_unauthenticated_per_ip: 2,
        ..Limits::default()
    };
    let harness = Harness::start_with(limits, RecordingRouter::default()).await;
    let _held = [
        bounded(TcpStream::connect(harness.addr)).await.unwrap(),
        bounded(TcpStream::connect(harness.addr)).await.unwrap(),
    ];
    tokio::time::sleep(Duration::from_millis(100)).await;
    let mut refused = bounded(TcpStream::connect(harness.addr)).await.unwrap();
    let mut buffer = [0u8; 16];
    let read = tokio::time::timeout(Duration::from_secs(2), refused.read(&mut buffer)).await;
    assert_eq!(read.expect("dropped before the deadline").unwrap_or(0), 0);
    harness.stop().await;
}

#[tokio::test]
async fn relay_pipes_share_only_the_global_unauthenticated_limit() {
    use crate::remote_relay::member::Host;

    let limits = Limits {
        handshake_timeout: Duration::from_secs(30),
        max_unauthenticated: 4,
        max_unauthenticated_per_ip: 2,
        ..Limits::default()
    };
    let harness = Harness::start_with(limits, RecordingRouter::default()).await;
    let host = relay_link::GatewayHost(Arc::clone(&harness.shared));
    let listener = bounded(TcpListener::bind("127.0.0.1:0")).await.unwrap();
    let addr = listener.local_addr().unwrap();

    let mut held = Vec::new();
    for expected in 1..=4 {
        held.push(bounded(TcpStream::connect(addr)).await.unwrap());
        let (pipe, _) = bounded(listener.accept()).await.unwrap();
        host.deliver(pipe);
        assert_eq!(
            harness.shared.unauthenticated.lock().unwrap().total,
            expected
        );
    }

    let mut refused = bounded(TcpStream::connect(addr)).await.unwrap();
    let (pipe, _) = bounded(listener.accept()).await.unwrap();
    host.deliver(pipe);
    assert_eq!(bounded(refused.read(&mut [0])).await.unwrap(), 0);
    drop(held);
    harness.stop().await;
}

#[tokio::test]
async fn oversized_frames_end_only_the_offending_connection() {
    let harness = Harness::start().await;
    let (mut offender, _, _) = harness.paired_device("phone").await;
    let (mut other, _, _) = harness.paired_device("tablet").await;

    // The gateway rejects the frame from its header and closes while the
    // device is still writing, so the write may fail and the error frame is
    // best effort: the device sees `frame_too_large` or a reset.
    let _ = bounded(
        offender
            .socket
            .send(Message::text("x".repeat(MAX_FRAME_BYTES + 1))),
    )
    .await;
    loop {
        match bounded(offender.socket.next()).await {
            Some(Ok(Message::Text(text))) => {
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                assert_eq!(frame["code"], "frame_too_large", "{frame}");
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
            Some(Ok(other)) => panic!("unexpected frame {other:?}"),
        }
    }
    let deadline = Instant::now() + WAIT;
    while harness.status().await.connections.len() != 1 {
        assert!(Instant::now() < deadline, "offender still connected");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // The oversized frame never reached the router.
    assert!(harness.router.frames.lock().unwrap().is_empty());

    other.send_text("y".repeat(MAX_FRAME_BYTES / 2)).await;
    assert_eq!(other.next_json().await["code"], "not_implemented");
    harness.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stuck_device_is_dropped_without_delaying_others() {
    let limits = Limits {
        outbound_queue: 8,
        ..Limits::default()
    };
    let router = RecordingRouter {
        broadcast: true,
        ..RecordingRouter::default()
    };
    let harness = Harness::start_with(limits, router).await;
    // `stuck` authenticates and then never reads from its socket again.
    let (stuck, stuck_id, _) = harness.paired_device("stuck").await;
    let (mut healthy, healthy_id, _) = harness.paired_device("healthy").await;

    // Every frame is broadcast to both devices. The healthy one reads each
    // echo; the stuck one lets its socket buffers and then its queue fill.
    let payload = "z".repeat(64 * 1024);
    let started = Instant::now();
    for index in 0..400 {
        healthy
            .send(json!({"index": index, "payload": payload}))
            .await;
        assert_eq!(healthy.next_json().await["index"], index);
    }
    assert!(started.elapsed() < WAIT, "healthy device was delayed");

    // The stuck device was cut loose as a slow consumer.
    let deadline = Instant::now() + WAIT;
    loop {
        let status = harness.status().await;
        if status.connections.len() == 1 {
            assert_eq!(status.connections[0].device_id, healthy_id);
            break;
        }
        assert!(Instant::now() < deadline, "stuck device still connected");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        harness
            .router
            .disconnected
            .lock()
            .unwrap()
            .contains(&stuck_id)
    );
    drop(stuck);
    harness.stop().await;
}

#[tokio::test]
async fn idle_connections_are_closed() {
    let limits = Limits {
        ping_interval: Duration::from_millis(50),
        idle_timeout: Duration::from_millis(150),
        ..Limits::default()
    };
    let harness = Harness::start_with(limits, RecordingRouter::default()).await;
    let (device, _, _) = harness.paired_device("phone").await;
    // Not polling the client means its pongs are never sent.
    let deadline = Instant::now() + WAIT;
    while !harness.status().await.connections.is_empty() {
        assert!(Instant::now() < deadline, "idle device still connected");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    drop(device);
    harness.stop().await;
}

#[tokio::test]
async fn single_instance_stop_and_cleanup() {
    let harness = Harness::start().await;
    let lifecycle = harness.lifecycle.clone();
    let mode = |path: std::path::PathBuf| std::fs::metadata(path).unwrap().permissions().mode();
    assert_eq!(mode(lifecycle.socket_path()) & 0o777, 0o600);
    assert_eq!(mode(lifecycle.registration_path()) & 0o777, 0o600);

    // A second gateway for the same directory is refused.
    let second = Gateway::bind(
        &lifecycle,
        GatewayConfig {
            replan: None,
            plan: plan_listen("127.0.0.1", None, &[]).unwrap(),
            port: 0,
            router: Arc::new(NoSessionsRouter),
            sessions: None,
            limits: Limits::default(),
        },
    )
    .await;
    let error = format!("{:#}", second.err().expect("second gateway must not bind"));
    assert!(error.contains("already running"), "{error}");

    let status = harness.status().await;
    assert_eq!(status.pid, std::process::id());
    assert_eq!(status.listen_address, harness.addr.to_string());
    // The status lists the addresses a device can dial; a loopback listener
    // is the one address, and it says why no device can reach it.
    assert_eq!(status.listening.len(), 1);
    assert_eq!(status.listening[0].address, harness.addr.to_string());
    assert_eq!(
        status.listening[0].label(),
        format!("{}  (loopback)", harness.addr)
    );
    assert_eq!(status.advertised_address, harness.addr.to_string());

    // A stale caller cannot stop this instance.
    let response = bounded(control::request(
        &lifecycle.socket_path(),
        &ControlRequest::Shutdown {
            instance_id: "someone-else".into(),
        },
    ))
    .await
    .unwrap();
    assert!(matches!(response, ControlResponse::Error { .. }));

    let (mut device, device_id, token) = harness.paired_device("phone").await;
    let stopped = bounded(lifecycle.stop()).await.unwrap().unwrap();
    assert_eq!(stopped.instance_id, status.instance_id);
    device.expect_error("shutting_down").await;
    bounded(harness.task).await.unwrap().unwrap();
    assert!(!lifecycle.socket_path().exists());
    assert!(!lifecycle.registration_path().exists());
    assert!(bounded(lifecycle.status()).await.unwrap().is_none());

    // Devices and the gateway identity survive a restart; the instance does
    // not. A child forked by a concurrent test can hold an inherited copy of
    // the lock descriptor until it execs, so poll instead of assuming one try.
    let deadline = Instant::now() + WAIT;
    let restarted = loop {
        let config = GatewayConfig {
            replan: None,
            plan: plan_listen("127.0.0.1", None, &[]).unwrap(),
            port: 0,
            router: Arc::new(NoSessionsRouter),
            sessions: None,
            limits: Limits::default(),
        };
        match Gateway::bind(&lifecycle, config).await {
            Ok(gateway) => break gateway,
            Err(error) => {
                assert!(
                    crate::daemon::private_files::is_lock_busy(&error),
                    "{error:#}"
                );
                assert!(Instant::now() < deadline, "owner lock not released");
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
    };
    let addr = restarted.local_addr();
    let shutdown = restarted.shutdown_token();
    let task = tokio::spawn(restarted.run());
    let (_client, frame) = Client::authenticate(addr, &device_id, &token).await;
    assert_eq!(frame["type"], "authenticated", "{frame}");
    assert_eq!(frame["gateway_id"], status.gateway_id);
    assert_ne!(frame["instance_id"], status.instance_id);
    shutdown.cancel();
    bounded(task).await.unwrap().unwrap();
}

#[tokio::test]
async fn aborted_gateway_releases_its_socket_registration_and_connections() {
    let harness = Harness::start().await;
    let (mut device, _, _) = harness.paired_device("phone").await;
    harness.task.abort();
    assert!(bounded(harness.task).await.unwrap_err().is_cancelled());
    assert!(!harness.lifecycle.socket_path().exists());
    assert!(!harness.lifecycle.registration_path().exists());
    device.expect_closed().await;
}

#[tokio::test]
async fn pairing_details_use_the_advertised_address_not_the_bind_address() {
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    let lifecycle = RemoteLifecycle::new(dir.path());
    let gateway = Gateway::bind(
        &lifecycle,
        GatewayConfig {
            replan: None,
            plan: plan_listen("127.0.0.1", Some("workstation.netbird.test"), &[]).unwrap(),
            port: 0,
            router: Arc::new(NoSessionsRouter),
            sessions: None,
            limits: Limits::default(),
        },
    )
    .await
    .unwrap();
    let port = gateway.local_addr().port();
    let shutdown = gateway.shutdown_token();
    let task = tokio::spawn(gateway.run());

    let offer = bounded(lifecycle.pair()).await.unwrap();
    let expected = format!("workstation.netbird.test:{port}");
    assert_eq!(offer.advertised_address, expected);
    let payload: QrPayload = serde_json::from_str(offer.qr_payload.expose()).unwrap();
    assert_eq!(payload.protocol_version, 1);
    assert_eq!(payload.address, expected);
    assert_eq!(payload.gateway_id, offer.gateway_id);
    assert_eq!(payload.credential, offer.credential);
    let registration = GatewayRegistration::read(&lifecycle.registration_path()).unwrap();
    assert_eq!(registration.advertised_address, expected);
    // The registration holds no pairing secret.
    let on_disk = std::fs::read_to_string(lifecycle.registration_path()).unwrap();
    assert!(!on_disk.contains(offer.credential.expose()));

    shutdown.cancel();
    bounded(task).await.unwrap().unwrap();
}

#[tokio::test]
async fn the_listener_and_pairing_details_follow_a_changed_plan() {
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    let lifecycle = RemoteLifecycle::new(dir.path());
    let hub = SessionHub::start(Default::default());
    let wanted = Arc::new(std::sync::Mutex::new(
        plan_listen("127.0.0.1", Some("before.test"), &[]).unwrap(),
    ));
    let gateway = Gateway::bind(
        &lifecycle,
        GatewayConfig {
            plan: wanted.lock().unwrap().clone(),
            replan: Some({
                let wanted = Arc::clone(&wanted);
                Arc::new(move || Some(wanted.lock().unwrap().clone()))
            }),
            port: 0,
            router: Arc::new(NoSessionsRouter),
            sessions: Some(hub.clone()),
            limits: Limits {
                replan_interval: Duration::from_millis(20),
                ..Limits::default()
            },
        },
    )
    .await
    .unwrap();
    let port = gateway.local_addr().port();
    let mut advertised = gateway.advertised_changes();
    let shutdown = gateway.shutdown_token();
    let task = tokio::spawn(gateway.run());
    let instance = bounded(lifecycle.status())
        .await
        .unwrap()
        .unwrap()
        .instance_id;

    // Only the advertised name changes: the listener stays where it is.
    *wanted.lock().unwrap() = plan_listen("127.0.0.1", Some("after.test"), &[]).unwrap();
    bounded(advertised.changed()).await.unwrap();
    let expected = format!("after.test:{port}");
    assert_eq!(advertised.borrow_and_update().to_string(), expected);
    assert_eq!(
        bounded(lifecycle.pair()).await.unwrap().advertised_address,
        expected
    );
    let status = bounded(lifecycle.status()).await.unwrap().unwrap();
    assert_eq!(status.advertised_address, expected);
    assert_eq!(status.listen_address, format!("127.0.0.1:{port}"));
    assert_eq!(status.instance_id, instance);
    let registration = GatewayRegistration::read(&lifecycle.registration_path()).unwrap();
    assert_eq!(registration.advertised_address, expected);

    // The address itself changes: the gateway listens there, on its port,
    // without a restart. Skipped where this machine has no IPv6 loopback.
    if std::net::TcpListener::bind("[::1]:0").is_ok() {
        *wanted.lock().unwrap() = plan_listen("::1", None, &[]).unwrap();
        bounded(advertised.changed()).await.unwrap();
        let moved = format!("[::1]:{port}");
        let status = bounded(lifecycle.status()).await.unwrap().unwrap();
        assert_eq!(status.listen_address, moved);
        assert_eq!(status.advertised_address, moved);
        assert_eq!(status.instance_id, instance);
        let offer = bounded(lifecycle.pair()).await.unwrap();
        assert_eq!(offer.advertised_address, moved);
        let paired = Client::pair(
            moved.parse().unwrap(),
            "credential",
            offer.credential.expose(),
        )
        .await;
        assert_eq!(paired["type"], "paired", "{paired}");
        assert!(
            tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .is_err(),
            "the old address still accepts connections"
        );
    }

    shutdown.cancel();
    bounded(task).await.unwrap().unwrap();
    // The moved registration is still this gateway's to remove.
    assert!(!lifecycle.registration_path().exists());
}

#[tokio::test]
async fn status_reports_pairing_devices_and_log_locations() {
    let harness = Harness::start().await;
    let status = harness.status().await;
    let pairing = status.pairing.clone().unwrap();
    assert_eq!(
        (pairing.expires_in_secs, pairing.attempts_left),
        (None, None)
    );
    assert_eq!(status.log_path, Some(harness.lifecycle.log_path()));
    assert_eq!(
        status.owner_log_directory,
        Some(harness.lifecycle.owners_directory())
    );
    assert!(status.devices.is_empty() && status.unregistered_owners.is_empty());

    let (_client, id, _token) = harness.paired_device("phone").await;
    harness.offer().await;
    let status = harness.status().await;
    assert_eq!(status.devices.len(), 1);
    assert_eq!(
        (
            status.devices[0].id.as_str(),
            status.devices[0].name.as_str()
        ),
        (id.as_str(), "phone")
    );
    let pairing = status.pairing.unwrap();
    assert!(
        pairing
            .expires_in_secs
            .is_some_and(|left| left > 100 && left <= 120)
    );
    assert_eq!(pairing.attempts_left, Some(5));
    assert_eq!(pairing.locked_for_secs, None);
    harness.stop().await;
}

#[tokio::test]
async fn websocket_pings_keep_an_otherwise_silent_connection_open() {
    let limits = Limits {
        ping_interval: Duration::from_millis(50),
        idle_timeout: Duration::from_millis(200),
        ..Limits::default()
    };
    let harness = Harness::start_with(limits, RecordingRouter::default()).await;
    let (mut client, _, _) = harness.paired_device("phone").await;
    // The device sends no text frame for five idle limits, only pings, and
    // does not read either, so it answers none of the gateway's own pings.
    for _ in 0..20 {
        bounded(client.socket.send(Message::Ping(Default::default())))
            .await
            .expect("ping");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    client.send(json!({"type": "still here"})).await;
    let answer = client.next_json().await;
    assert_eq!(answer["code"], "not_implemented", "{answer}");
    assert_eq!(harness.status().await.connections.len(), 1);
    harness.stop().await;
}

#[tokio::test]
async fn a_long_configuration_path_still_gets_working_sockets() {
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    let deep = dir.path().join("x".repeat(70)).join("y".repeat(70));
    assert!(deep.join("remote/control.sock").as_os_str().len() > 104);
    let lifecycle = RemoteLifecycle::new(&deep);
    let gateway = Gateway::bind(
        &lifecycle,
        GatewayConfig {
            replan: None,
            plan: plan_listen("127.0.0.1", None, &[]).unwrap(),
            port: 0,
            router: Arc::new(NoSessionsRouter),
            sessions: None,
            limits: Limits::default(),
        },
    )
    .await
    .expect("the gateway binds although the path does not fit a socket address");
    let addr = gateway.local_addr();
    let shutdown = gateway.shutdown_token();
    let task = tokio::spawn(gateway.run());

    // The registration stays with the configuration and records where the
    // sockets went; both are private and owned by this user.
    let registration = GatewayRegistration::read(&lifecycle.registration_path()).unwrap();
    assert!(lifecycle.registration_path().starts_with(&deep));
    assert_eq!(registration.socket_path, lifecycle.socket_path());
    assert_eq!(
        registration.owner_socket_path,
        Some(lifecycle.owner_socket_path())
    );
    for socket in [lifecycle.socket_path(), lifecycle.owner_socket_path()] {
        assert!(!socket.starts_with(&deep), "{}", socket.display());
        assert_eq!(
            fs::metadata(&socket).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(socket.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }
    // The control socket works: status, pairing, a device, stop.
    let offer = bounded(lifecycle.pair()).await.unwrap();
    let paired = Client::pair(addr, "code", offer.code.expose()).await;
    assert_eq!(paired["type"], "paired", "{paired}");
    assert!(bounded(lifecycle.status()).await.unwrap().is_some());
    shutdown.cancel();
    bounded(task).await.unwrap().unwrap();
    assert!(!lifecycle.socket_path().exists());
    assert!(!lifecycle.owner_socket_path().exists());
    let _ = fs::remove_dir_all(lifecycle.socket_path().parent().unwrap());
}

// ---------------------------------------------------------------- connection requests

impl Harness {
    async fn answer(&self, id: &str, accept: bool) -> control::ConnectAnswer {
        bounded(self.lifecycle.answer_connect_request(id, accept))
            .await
            .unwrap()
    }
}

impl Client {
    /// Open a socket that asks to connect; returns it and its request id.
    async fn ask_to_connect(addr: SocketAddr, install_id: Option<&str>) -> (Self, String) {
        let mut client = Self::connect(addr).await;
        let mut frame = json!({
            "type": "connect_request",
            "protocol_version": 1,
            "device_name": "Lars's iPhone",
            "platform": "ios",
        });
        if let Some(install_id) = install_id {
            frame["install_id"] = json!(install_id);
        }
        client.send(frame).await;
        let pending = client.next_json().await;
        assert_eq!(pending["type"], "connect_pending", "{pending}");
        assert_eq!(pending["expires_in_secs"], 120, "{pending}");
        let id = pending["request_id"].as_str().unwrap().to_owned();
        (client, id)
    }

    async fn send_code(&mut self, code: &str) {
        self.send(json!({
            "type": "pair",
            "protocol_version": 1,
            "method": "code",
            "secret": code,
            "device_name": "Lars's iPhone",
            "install_id": "install-0123456789abcdef",
        }))
        .await;
    }
}

#[tokio::test]
async fn an_accepted_request_pairs_with_the_code_shown_on_the_host() {
    let harness = Harness::start().await;
    let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;

    let status = harness.status().await;
    assert_eq!(status.connect_requests.len(), 1);
    let request = &status.connect_requests[0];
    assert_eq!(request.id, id);
    assert_eq!(request.device_name, "Lars's iPhone");
    assert_eq!(request.platform, "ios");
    assert_eq!(request.remote_addr, "127.0.0.1");
    assert_eq!(
        request.state,
        crate::remote_gateway::connect::RequestState::Pending
    );
    assert!(!status.pairing_open);

    let answer = harness.answer(&id, true).await;
    assert!(answer.accepted);
    assert_eq!(answer.instance_id, harness.status().await.instance_id);
    assert_eq!(answer.expires_in_secs, Some(120));
    let code = answer.code.unwrap();
    let approved = phone.next_json().await;
    assert_eq!(approved["type"], "connect_approved", "{approved}");
    assert_eq!(approved["request_id"], id.as_str());
    assert_eq!(approved["code_length"], 8);
    assert_eq!(approved["expires_in_secs"], 120);
    let status = harness.status().await;
    assert!(status.pairing_open);
    assert_eq!(
        status.connect_requests[0].state,
        crate::remote_gateway::connect::RequestState::Approved
    );

    phone.send_code(code.expose()).await;
    let paired = phone.next_json().await;
    assert_eq!(paired["type"], "paired", "{paired}");
    let device_id = paired["device_id"].as_str().unwrap().to_owned();
    // The pairing connection is authenticated, like any other.
    phone.send(json!({"type": "list_sessions"})).await;
    assert_eq!(phone.next_json().await["code"], "not_implemented");

    let status = harness.status().await;
    assert!(status.connect_requests.is_empty());
    assert!(!status.pairing_open);
    let ended = status.ended_connect_requests.last().unwrap();
    assert_eq!(ended.id, id);
    assert_eq!(
        ended.end,
        crate::remote_gateway::connect::RequestEnd::Paired
    );
    assert_eq!(ended.device_id.as_deref(), Some(device_id.as_str()));
    assert_eq!(status.devices.len(), 1);
    harness.stop().await;
}

#[tokio::test]
async fn an_accepted_request_cannot_be_denied_after_approval() {
    let harness = Harness::start().await;
    let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;
    let code = harness.answer(&id, true).await.code.unwrap();
    assert_eq!(phone.next_json().await["type"], "connect_approved");

    let denied = bounded(harness.lifecycle.answer_connect_request(&id, false)).await;
    assert!(denied.is_err());

    phone.send_code(code.expose()).await;
    assert_eq!(phone.next_json().await["type"], "paired");
    harness.stop().await;
}

#[tokio::test]
async fn a_denied_request_is_told_and_its_address_waits() {
    let harness = Harness::start().await;
    let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;
    let answer = harness.answer(&id, false).await;
    assert!(!answer.accepted && answer.code.is_none());
    let denied = phone.next_json().await;
    assert_eq!(denied["type"], "connect_denied", "{denied}");
    phone.expect_closed().await;

    // The same address asking again right away is refused for a while.
    let mut again = Client::connect(harness.addr).await;
    again
        .send(json!({"type": "connect_request", "protocol_version": 1, "device_name": "x", "platform": "ios"}))
        .await;
    let refused = again.expect_error("connect_rate_limited").await;
    assert!(
        refused["retry_after_secs"]
            .as_u64()
            .is_some_and(|left| (1..=30).contains(&left))
    );
    // A denied request cannot be answered again.
    assert!(
        bounded(harness.lifecycle.answer_connect_request(&id, true))
            .await
            .is_err()
    );
    let status = harness.status().await;
    assert!(status.connect_requests.is_empty() && !status.pairing_open);
    harness.stop().await;
}

#[tokio::test]
async fn an_unanswered_request_expires() {
    let limits = Limits {
        connect_request_lifetime: Duration::from_millis(300),
        ..Limits::default()
    };
    let harness = Harness::start_with(limits, RecordingRouter::default()).await;
    let mut phone = Client::connect(harness.addr).await;
    phone
        .send(json!({"type": "connect_request", "protocol_version": 1, "device_name": "phone", "platform": "android"}))
        .await;
    let pending = phone.next_json().await;
    assert_eq!(pending["type"], "connect_pending", "{pending}");
    let id = pending["request_id"].as_str().unwrap().to_owned();
    // Past the 10 s handshake deadline's place: the request's own clock runs.
    let expired = phone.next_json().await;
    assert_eq!(expired["type"], "connect_expired", "{expired}");
    phone.expect_closed().await;
    let status = harness.status().await;
    assert!(status.connect_requests.is_empty());
    assert_eq!(
        status
            .ended_connect_requests
            .last()
            .map(|ended| (ended.id.clone(), ended.end)),
        Some((
            id.clone(),
            crate::remote_gateway::connect::RequestEnd::Expired
        ))
    );
    assert!(
        bounded(harness.lifecycle.answer_connect_request(&id, true))
            .await
            .is_err()
    );
    harness.stop().await;
}

#[tokio::test]
async fn a_wrong_code_ends_the_request_and_counts_against_the_host() {
    let harness = Harness::start().await;
    let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;
    let code = harness.answer(&id, true).await.code.unwrap();
    assert_eq!(phone.next_json().await["type"], "connect_approved");
    let wrong = if code.expose() == "0000-0000" {
        "1111-1111"
    } else {
        "0000-0000"
    };
    phone.send_code(wrong).await;
    phone.expect_error("pairing_failed").await;
    let status = harness.status().await;
    // One code per accepted request: the challenge went with the socket.
    assert!(!status.pairing_open && status.connect_requests.is_empty());
    assert_eq!(
        status.ended_connect_requests.last().map(|ended| ended.end),
        Some(crate::remote_gateway::connect::RequestEnd::Failed)
    );
    assert!(status.devices.is_empty());

    // Failures on requests share the host-wide budget with every other pairing.
    for _ in 1..HOST_FAILURE_LIMIT {
        let frame = Client::pair(harness.addr, "code", "0000-0000").await;
        assert_eq!(frame["code"], "pairing_failed", "{frame}");
    }
    let (phone, id) = Client::ask_to_connect(harness.addr, None).await;
    let answer = bounded(harness.lifecycle.answer_connect_request(&id, true)).await;
    assert!(answer.is_err());
    assert!(
        answer
            .unwrap_err()
            .to_string()
            .contains("pairing is locked")
    );
    let status = harness.status().await;
    assert_eq!(status.connect_requests.len(), 1);
    assert_eq!(
        status.connect_requests[0].state,
        crate::remote_gateway::connect::RequestState::Pending
    );
    assert!(!status.pairing_open);
    drop(phone);
    harness.stop().await;
}

#[tokio::test]
async fn a_socket_cannot_send_a_handshake_before_its_request_is_accepted() {
    let harness = Harness::start().await;
    let (mut phone, _id) = Client::ask_to_connect(harness.addr, None).await;
    // An open challenge it could guess at changes nothing.
    let offer = harness.offer().await;
    phone.send_code(offer.code.expose()).await;
    phone.expect_error("invalid_frame").await;
    let status = harness.status().await;
    assert!(status.connect_requests.is_empty());
    assert!(status.devices.is_empty());
    // The QR challenge was not touched.
    assert_eq!(
        status.pairing.unwrap().attempts_left,
        Some(ATTEMPTS_PER_CHALLENGE)
    );
    harness.stop().await;
}

#[tokio::test]
async fn after_approval_only_one_pair_frame_is_accepted() {
    let harness = Harness::start().await;
    let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;
    harness.answer(&id, true).await;
    assert_eq!(phone.next_json().await["type"], "connect_approved");
    phone
        .send(json!({"type": "authenticate", "protocol_version": 1, "device_id": "0011223344556677", "token": "x"}))
        .await;
    phone.expect_error("invalid_frame").await;
    assert!(!harness.status().await.pairing_open);
    harness.stop().await;
}

#[tokio::test]
async fn only_the_accepted_socket_can_redeem_its_code() {
    let harness = Harness::start().await;
    let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;
    let code = harness.answer(&id, true).await.code.unwrap();
    assert_eq!(phone.next_json().await["type"], "connect_approved");

    // Another socket presenting the same code is refused, and the
    // challenge keeps every attempt for its own socket.
    let frame = Client::pair(harness.addr, "code", code.expose()).await;
    assert_eq!(frame["code"], "pairing_failed", "{frame}");
    let pairing = harness.status().await.pairing.unwrap();
    assert_eq!(pairing.attempts_left, Some(ATTEMPTS_PER_CHALLENGE));

    phone.send_code(code.expose()).await;
    assert_eq!(phone.next_json().await["type"], "paired");
    harness.stop().await;
}

#[tokio::test]
async fn a_pair_press_on_the_host_replaces_an_accepted_request() {
    let harness = Harness::start().await;
    let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;
    let code = harness.answer(&id, true).await.code.unwrap();
    assert_eq!(phone.next_json().await["type"], "connect_approved");
    let offer = harness.offer().await;
    let expired = phone.next_json().await;
    assert_eq!(expired["type"], "connect_expired", "{expired}");
    phone.expect_closed().await;
    // The old code is worthless; the QR code's challenge pairs as usual.
    let frame = Client::pair(harness.addr, "code", code.expose()).await;
    assert_eq!(frame["code"], "pairing_failed", "{frame}");
    let frame = Client::pair(harness.addr, "code", offer.code.expose()).await;
    assert_eq!(frame["type"], "paired", "{frame}");
    let status = harness.status().await;
    assert_eq!(
        status.ended_connect_requests.last().map(|ended| ended.end),
        Some(crate::remote_gateway::connect::RequestEnd::Replaced)
    );
    harness.stop().await;
}

#[tokio::test]
async fn one_address_holds_one_request_unless_the_same_install_asks_again() {
    let harness = Harness::start().await;
    let install = "install-0123456789abcdef";
    let (mut first, first_id) = Client::ask_to_connect(harness.addr, Some(install)).await;

    // Another device behind the same address waits its turn.
    let mut other = Client::connect(harness.addr).await;
    other
        .send(json!({"type": "connect_request", "protocol_version": 1, "device_name": "tablet", "platform": "android"}))
        .await;
    other.expect_error("connect_busy").await;

    // The same install reconnecting replaces its own request.
    let (_second, second_id) = Client::ask_to_connect(harness.addr, Some(install)).await;
    assert_ne!(first_id, second_id);
    assert_eq!(first.next_json().await["type"], "connect_expired");
    first.expect_closed().await;
    let status = harness.status().await;
    assert_eq!(
        status
            .connect_requests
            .iter()
            .map(|request| request.id.as_str())
            .collect::<Vec<_>>(),
        [second_id.as_str()]
    );
    harness.stop().await;
}

#[tokio::test]
async fn a_closed_socket_withdraws_its_request_and_its_code() {
    let harness = Harness::start().await;
    let (phone, id) = Client::ask_to_connect(harness.addr, None).await;
    harness.answer(&id, true).await;
    drop(phone);
    let mut withdrawn = false;
    for _ in 0..100 {
        let status = harness.status().await;
        if status.connect_requests.is_empty() {
            assert!(!status.pairing_open);
            assert_eq!(
                status.ended_connect_requests.last().map(|ended| ended.end),
                Some(crate::remote_gateway::connect::RequestEnd::Withdrawn)
            );
            withdrawn = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(withdrawn, "the request outlived its socket");
    harness.stop().await;
}

#[tokio::test]
async fn pairing_again_through_a_request_replaces_the_install_record() {
    let harness = Harness::start().await;
    let mut ids = Vec::new();
    for _ in 0..2 {
        let (mut phone, id) = Client::ask_to_connect(harness.addr, None).await;
        let code = harness.answer(&id, true).await.code.unwrap();
        assert_eq!(phone.next_json().await["type"], "connect_approved");
        phone.send_code(code.expose()).await;
        let paired = phone.next_json().await;
        assert_eq!(paired["type"], "paired", "{paired}");
        ids.push(paired["device_id"].as_str().unwrap().to_owned());
        if ids.len() == 1 {
            // The second pairing revokes the first record's connection.
            phone.send(json!({"type": "ping"})).await;
            assert_eq!(phone.next_json().await["code"], "not_implemented");
            drop(phone);
        }
    }
    assert_ne!(ids[0], ids[1]);
    let status = harness.status().await;
    assert_eq!(
        status
            .devices
            .iter()
            .map(|device| device.id.clone())
            .collect::<Vec<_>>(),
        [ids[1].clone()]
    );
    harness.stop().await;
}

#[tokio::test]
async fn a_desktop_asks_to_connect_and_is_recorded_as_the_owner_saw_it() {
    use crate::remote_gateway::devices::DeviceKind;
    let harness = Harness::start().await;
    let mut desktop = Client::connect(harness.addr).await;
    desktop
        .send(json!({
            "type": "connect_request",
            "protocol_version": 1,
            "device_name": "Lars's PC",
            "platform": "Windows",
            "device_kind": "desktop",
            "host_id": "host-0123456789abcdef",
        }))
        .await;
    let pending = desktop.next_json().await;
    assert_eq!(pending["type"], "connect_pending", "{pending}");
    let id = pending["request_id"].as_str().unwrap().to_owned();

    let status = harness.status().await;
    let request = &status.connect_requests[0];
    assert_eq!(request.device_kind, DeviceKind::Desktop);
    assert_eq!(request.platform, "windows");

    let code = harness.answer(&id, true).await.code.unwrap();
    assert_eq!(desktop.next_json().await["type"], "connect_approved");
    // The pair frame claims something else; the request the owner accepted wins.
    desktop
        .send(json!({
            "type": "pair",
            "protocol_version": 1,
            "method": "code",
            "secret": code.expose(),
            "device_name": "Lars's PC",
            "device_kind": "phone",
            "platform": "ios",
        }))
        .await;
    let paired = desktop.next_json().await;
    assert_eq!(paired["type"], "paired", "{paired}");

    let status = harness.status().await;
    let device = &status.devices[0];
    assert_eq!(device.kind, DeviceKind::Desktop);
    assert_eq!(device.platform, "windows");
    assert_eq!(device.host_id.as_deref(), Some("host-0123456789abcdef"));
    assert!(device.last_seen_at.is_some());
    let stored = harness.lifecycle.devices().unwrap();
    assert_eq!(stored[0].kind, DeviceKind::Desktop);
    assert!(stored[0].acp);
    harness.stop().await;
}

#[tokio::test]
async fn a_device_pairing_with_the_code_says_what_it_is() {
    use crate::remote_gateway::devices::DeviceKind;
    let harness = Harness::start().await;
    let offer = harness.offer().await;
    let mut client = Client::connect(harness.addr).await;
    client
        .send(json!({
            "type": "pair",
            "protocol_version": 1,
            "method": "code",
            "secret": offer.code.expose(),
            "device_name": "build box",
            "device_kind": "cli",
            "platform": "linux",
            "host_id": "host-fedcba9876543210",
        }))
        .await;
    assert_eq!(client.next_json().await["type"], "paired");
    let device = harness.status().await.devices.remove(0);
    assert_eq!(device.kind, DeviceKind::Cli);
    assert_eq!(device.platform, "linux");
    assert_eq!(device.host_id.as_deref(), Some("host-fedcba9876543210"));
    harness.stop().await;
}

/// An `auto` gateway listens on every address it answers on, and an extra
/// listener serves the same gateway: a device that can only reach the overlay
/// address pairs and authenticates exactly like one on the LAN (#3202).
#[tokio::test]
async fn an_extra_listener_serves_the_same_gateway() {
    let dir = tempfile::tempdir_in("/tmp").unwrap();
    let lifecycle = RemoteLifecycle::new(dir.path());
    // The machine's own network address, where there is one: macOS binds only
    // 127.0.0.1 on loopback, Linux and Windows would take another alias, and
    // production extras are exactly these interface addresses.
    let Some(extra) = crate::remote_gateway::address::candidate_addresses()
        .into_iter()
        .find(|candidate| candidate.address.is_ipv4() && !candidate.address.is_loopback())
        .map(|candidate| candidate.address)
    else {
        return;
    };
    let mut plan = plan_listen("127.0.0.1", None, &[]).unwrap();
    plan.also.push(extra);
    let gateway = Gateway::bind(
        &lifecycle,
        GatewayConfig {
            replan: None,
            plan,
            port: 0,
            router: Arc::new(RecordingRouter::default()),
            sessions: None,
            limits: Limits::default(),
        },
    )
    .await
    .unwrap();
    let port = gateway.local_addr().port();
    let shutdown = gateway.shutdown_token();
    let task = tokio::spawn(gateway.run());

    let offer = bounded(lifecycle.pair()).await.unwrap();
    let mut client = Client::connect(SocketAddr::new(extra, port)).await;
    client
        .send(json!({
            "type": "pair",
            "protocol_version": 1,
            "method": "credential",
            "secret": offer.credential.expose(),
            "device_name": "overlay device",
        }))
        .await;
    let paired = client.next_json().await;
    assert_eq!(paired["type"], "paired", "{paired}");

    shutdown.cancel();
    bounded(task).await.unwrap().unwrap();
}

/// A replan can move the primary onto an address an extra already held, which
/// is what `prefer_interface = "netbird"` does when NetBird goes down: the LAN
/// address that was the extra becomes the primary. The extra must be released
/// (and its task awaited) before the bind, or EADDRINUSE leaves the plan stuck
/// on the old address forever.
#[tokio::test]
async fn a_replan_whose_primary_was_an_extra_releases_it_before_binding() {
    let ipv4: IpAddr = "127.0.0.1".parse().unwrap();
    let ipv6: IpAddr = "::1".parse().unwrap();
    let mut first = plan_listen("127.0.0.1", None, &[]).unwrap();
    first.also.push(ipv6);
    let next = plan_listen("::1", None, &[]).unwrap();
    let replan: Replan = Arc::new(move || Some(next.clone()));
    let limits = Limits {
        replan_interval: Duration::from_millis(20),
        ..Limits::default()
    };
    let harness = Harness::start_on(first, Some(replan), limits, RecordingRouter::default()).await;
    let port = harness.addr.port();
    let wanted = SocketAddr::new(ipv6, port);
    let status = bounded(async {
        loop {
            let status = harness.status().await;
            if status.listen_address == wanted.to_string() {
                break status;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    assert_eq!(status.advertised_address, wanted.to_string());
    assert!(
        TcpStream::connect(wanted).await.is_ok(),
        "the new primary answers on {wanted}"
    );
    assert!(
        TcpStream::connect(SocketAddr::new(ipv4, port))
            .await
            .is_err(),
        "the old primary and the extra task that held {wanted} are gone"
    );
    harness.stop().await;
}

/// A connection the engine's HTTP listener relays from the public address
/// arrives on the loopback ingress the registration names, and is reported
/// as the tunnel, encrypted to its edge, while one dialled directly on
/// loopback stays `loopback` (#3955).
#[tokio::test]
async fn a_relayed_connection_is_reported_as_the_tunnel() {
    use crate::remote_gateway::address::ConnectionPath;
    let harness = Harness::start().await;
    let registration = GatewayRegistration::read(&harness.lifecycle.registration_path()).unwrap();
    let ingress: SocketAddr = registration
        .ingress_address
        .expect("the registration names the ingress")
        .parse()
        .unwrap();
    assert!(ingress.ip().is_loopback());
    assert_ne!(ingress, harness.addr);

    let offer = harness.offer().await;
    let mut relayed = Client::connect(ingress).await;
    relayed
        .send(json!({
            "type": "pair",
            "protocol_version": 1,
            "method": "credential",
            "secret": offer.credential.expose(),
            "device_name": "phone",
        }))
        .await;
    let paired = relayed.next_json().await;
    assert_eq!(paired["type"], "paired", "{paired}");
    let (_direct, _, _) = harness.paired_device("laptop").await;

    let status = harness.status().await;
    let mut paths: Vec<_> = status
        .connections
        .iter()
        .filter_map(|connection| connection.route.clone())
        .map(|route| (route.path, route.encrypted))
        .collect();
    paths.sort_by_key(|(path, _)| format!("{path:?}"));
    assert_eq!(
        paths,
        vec![
            (ConnectionPath::Loopback, false),
            (ConnectionPath::Tunnel, true)
        ]
    );
    harness.stop().await;
}

mod device_keys {
    //! Key-pair authentication (#3956): a device signs its socket's
    //! challenge, a signature is worth nothing on another socket, and once a
    //! key is registered the token is refused.

    use super::*;
    use crate::remote_gateway::device_key::test_keys::TestKey;

    /// Ask who answers; the `described` frame's challenge and gateway id.
    async fn described(client: &mut Client) -> (String, String) {
        client
            .send(json!({"type": "describe", "protocol_version": 1}))
            .await;
        let described = client.next_json().await;
        assert_eq!(described["type"], "described", "{described}");
        // Every gateway offers its own TLS, by the fingerprint clients pin.
        assert_eq!(
            described["tls_fingerprint"].as_str().map(str::len),
            Some(64),
            "{described}"
        );
        assert!(
            described["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("key_auth")),
            "{described}"
        );
        (
            described["gateway_id"].as_str().unwrap().to_owned(),
            described["challenge"].as_str().unwrap().to_owned(),
        )
    }

    /// A signed `authenticate` on a fresh socket, as a device with `key` does.
    async fn sign_in(addr: SocketAddr, device_id: &str, key: &TestKey) -> (Client, Value) {
        let mut client = Client::connect(addr).await;
        let (gateway_id, challenge) = described(&mut client).await;
        client
            .send(json!({
                "type": "authenticate",
                "protocol_version": 1,
                "device_id": device_id,
                "signature": key.sign(&gateway_id, &challenge, device_id),
            }))
            .await;
        let frame = client.next_json().await;
        (client, frame)
    }

    #[tokio::test]
    async fn a_device_that_pairs_with_a_key_gets_no_token_and_signs_in() {
        let harness = Harness::start().await;
        let key = TestKey::new();
        let offer = harness.offer().await;
        let mut client = Client::connect(harness.addr).await;
        client
            .send(json!({
                "type": "pair",
                "protocol_version": 1,
                "method": "credential",
                "secret": offer.credential.expose(),
                "device_name": "laptop",
                "capabilities": ["token_rotation"],
                "public_key": key.public_key(),
            }))
            .await;
        let paired = client.next_json().await;
        assert_eq!(paired["type"], "paired", "{paired}");
        assert_eq!(paired["key_registered"], true, "{paired}");
        for absent in ["token", "refresh_token", "access_token", "expires_at"] {
            assert!(paired.get(absent).is_none(), "{absent} in {paired}");
        }
        let device_id = paired["device_id"].as_str().unwrap().to_owned();

        let (_signed, frame) = sign_in(harness.addr, &device_id, &key).await;
        assert_eq!(frame["type"], "authenticated", "{frame}");
        assert_eq!(frame["device_id"], device_id.as_str());
        assert!(frame.get("refresh_token").is_none(), "{frame}");
        assert!(frame.get("expires_at").is_none(), "{frame}");

        // Another key does not sign in as this device.
        let (mut client, frame) = sign_in(harness.addr, &device_id, &TestKey::new()).await;
        assert_eq!(frame["code"], "unauthorized", "{frame}");
        client.expect_closed().await;

        let stored = fs::read_to_string(harness.lifecycle.devices_path()).unwrap();
        assert!(stored.contains(&key.public_key()));
        assert!(!stored.contains("token_sha256"), "{stored}");
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_signature_is_spent_with_its_socket() {
        let harness = Harness::start().await;
        let key = TestKey::new();
        let (_paired, device_id, token) = harness.paired_device("laptop").await;
        let (_first, frame) =
            Client::authenticate_with_key(harness.addr, &device_id, &token, &key).await;
        assert_eq!(frame["key_registered"], true, "{frame}");

        // A signature captured on one socket, replayed on another: that
        // socket's challenge is a new one, so the signature does not match.
        let mut first = Client::connect(harness.addr).await;
        let (gateway_id, challenge) = described(&mut first).await;
        let captured = key.sign(&gateway_id, &challenge, &device_id);
        let mut replay = Client::connect(harness.addr).await;
        let _ = described(&mut replay).await;
        replay
            .send(json!({
                "type": "authenticate",
                "protocol_version": 1,
                "device_id": device_id,
                "signature": captured,
            }))
            .await;
        replay.expect_error("unauthorized").await;

        // Without `describe` there is no challenge to sign.
        let mut bare = Client::connect(harness.addr).await;
        bare.send(json!({
            "type": "authenticate",
            "protocol_version": 1,
            "device_id": device_id,
            "signature": captured,
        }))
        .await;
        bare.expect_error("invalid_frame").await;
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_device_paired_with_a_token_moves_to_its_key_without_pairing_again() {
        let harness = Harness::start().await;
        let key = TestKey::new();
        let (_paired, device_id, token) = harness.paired_device("laptop").await;

        // Its token still works the old way until it sends a key.
        let (_old, frame) = Client::authenticate(harness.addr, &device_id, &token).await;
        assert_eq!(frame["type"], "authenticated", "{frame}");
        assert!(frame.get("key_registered").is_none(), "{frame}");

        // The next connection sends the key with the token.
        let (_migrated, frame) =
            Client::authenticate_with_key(harness.addr, &device_id, &token, &key).await;
        assert_eq!(frame["type"], "authenticated", "{frame}");
        assert_eq!(frame["key_registered"], true, "{frame}");
        assert!(frame.get("expires_at").is_none(), "{frame}");

        // From now on the token is refused, and the owner hears about it.
        let (mut client, frame) = Client::authenticate(harness.addr, &device_id, &token).await;
        assert_eq!(frame["code"], "key_required", "{frame}");
        client.expect_closed().await;
        let refused = refusals_with(&harness, RefusalReason::KeyRequired).await;
        assert_eq!(
            refused
                .iter()
                .filter(|entry| entry.reason == RefusalReason::KeyRequired)
                .count(),
            1,
            "{refused:?}"
        );

        // A second key cannot take over the record with the old token either.
        let (mut client, frame) =
            Client::authenticate_with_key(harness.addr, &device_id, &token, &TestKey::new()).await;
        assert_eq!(frame["code"], "key_required", "{frame}");
        client.expect_closed().await;

        let (_signed, frame) = sign_in(harness.addr, &device_id, &key).await;
        assert_eq!(frame["type"], "authenticated", "{frame}");
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_rotating_device_moves_to_its_key_and_its_tokens_are_gone() {
        let harness = Harness::start().await;
        let key = TestKey::new();
        let offer = harness.offer().await;
        let mut client = Client::connect(harness.addr).await;
        client
            .send(json!({
                "type": "pair",
                "protocol_version": 1,
                "method": "credential",
                "secret": offer.credential.expose(),
                "device_name": "laptop",
                "capabilities": ["token_rotation"],
            }))
            .await;
        let paired = client.next_json().await;
        let device_id = paired["device_id"].as_str().unwrap().to_owned();
        let refresh = paired["refresh_token"].as_str().unwrap().to_owned();
        let access = paired["access_token"].as_str().unwrap().to_owned();

        let mut migrate = Client::connect(harness.addr).await;
        migrate
            .send(json!({
                "type": "authenticate",
                "protocol_version": 1,
                "device_id": device_id,
                "refresh_token": refresh,
                "capabilities": ["token_rotation"],
                "public_key": key.public_key(),
            }))
            .await;
        let frame = migrate.next_json().await;
        assert_eq!(frame["key_registered"], true, "{frame}");
        // Nothing it could rotate to is handed out.
        for absent in ["refresh_token", "access_token", "rotation_id"] {
            assert!(frame.get(absent).is_none(), "{absent} in {frame}");
        }

        // Neither the refresh token nor the access token works now.
        let mut client = Client::connect(harness.addr).await;
        client
            .send(json!({"type": "authenticate", "protocol_version": 1, "device_id": device_id, "access_token": access}))
            .await;
        client.expect_error("key_required").await;
        let mut client = Client::connect(harness.addr).await;
        client
            .send(json!({"type": "authenticate", "protocol_version": 1, "device_id": device_id, "refresh_token": refresh}))
            .await;
        client.expect_error("key_required").await;
        let (_signed, frame) = sign_in(harness.addr, &device_id, &key).await;
        assert_eq!(frame["type"], "authenticated", "{frame}");
        harness.stop().await;
    }

    #[tokio::test]
    async fn revoking_a_device_removes_its_key() {
        let harness = Harness::start().await;
        let key = TestKey::new();
        let (_paired, device_id, token) = harness.paired_device("phone").await;
        let (mut live, frame) =
            Client::authenticate_with_key(harness.addr, &device_id, &token, &key).await;
        assert_eq!(frame["key_registered"], true, "{frame}");

        bounded(harness.lifecycle.revoke("phone")).await.unwrap();
        live.expect_error("revoked").await;
        let (mut client, frame) = sign_in(harness.addr, &device_id, &key).await;
        assert_eq!(frame["code"], "unauthorized", "{frame}");
        client.expect_closed().await;
        let stored = fs::read_to_string(harness.lifecycle.devices_path()).unwrap();
        assert!(!stored.contains(&key.public_key()), "{stored}");
        harness.stop().await;
    }

    impl Client {
        /// `authenticate` with a static token and the key to register.
        async fn authenticate_with_key(
            addr: SocketAddr,
            device_id: &str,
            token: &str,
            key: &TestKey,
        ) -> (Self, Value) {
            let mut client = Self::connect(addr).await;
            client
                .send(json!({
                    "type": "authenticate",
                    "protocol_version": 1,
                    "device_id": device_id,
                    "token": token,
                    "public_key": key.public_key(),
                }))
                .await;
            let frame = client.next_json().await;
            (client, frame)
        }
    }
}

mod sealed {
    //! Sealed connections: a device that holds the QR code's `sealed_key`
    //! completes a Noise handshake as its first frame, and every frame after
    //! it is encrypted end to end.

    use super::*;
    use crate::remote_gateway::noise::{Initiator, KeyPair, PROLOGUE, PROTOCOL_NAME, Transport};
    use base64::Engine as _;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;

    fn seal_frame(message: &[u8]) -> Value {
        json!({
            "type": "seal",
            "protocol": PROTOCOL_NAME,
            "message": URL_SAFE_NO_PAD.encode(message),
        })
    }

    async fn sealed_client(addr: SocketAddr, key: &str) -> (Client, Transport) {
        let public = URL_SAFE_NO_PAD.decode(key).unwrap();
        let (initiator, first) = Initiator::start(&public, PROLOGUE, &[]).unwrap();
        let mut client = Client::connect(addr).await;
        client.send(seal_frame(&first)).await;
        let answer = client.next_json().await;
        assert_eq!(answer["type"], "sealed", "{answer}");
        let message = URL_SAFE_NO_PAD
            .decode(answer["message"].as_str().unwrap())
            .unwrap();
        let (_, transport) = initiator.finish(&message).unwrap();
        (client, transport)
    }

    async fn send_sealed(client: &mut Client, transport: &mut Transport, value: Value) {
        let sealed = transport
            .send
            .encrypt(value.to_string().as_bytes())
            .unwrap();
        client.send_text(URL_SAFE_NO_PAD.encode(sealed)).await;
    }

    async fn next_sealed(client: &mut Client, transport: &mut Transport) -> Value {
        loop {
            match bounded(client.socket.next()).await {
                Some(Ok(Message::Text(text))) => {
                    let sealed = URL_SAFE_NO_PAD.decode(text.as_str()).expect("base64url");
                    let plain = transport.receive.decrypt(&sealed).expect("a sealed frame");
                    return serde_json::from_slice(&plain).expect("JSON frame");
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                other => panic!("expected a sealed frame, got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn sealed_phone_routes_only_to_the_granted_member_until_revoked() {
        check_phone_route(false).await;
    }

    #[tokio::test]
    async fn phone_only_route_rechecks_grants_without_a_hub_or_mailbox() {
        check_phone_route(true).await;
    }

    async fn check_phone_route(peer: bool) {
        use crate::daemon::private_files::publish_private_json;
        use crate::remote_gateway::device_key::test_keys::TestKey;
        use crate::remote_gateway::hub_link::{HubConfig, MemberFrame, Membership, Scope};
        use tokio::sync::mpsc;

        let hub = Harness::start().await;
        let member = Harness::start_with(
            Limits::default(),
            RecordingRouter {
                broadcast: true,
                ..Default::default()
            },
        )
        .await;
        let hub_dir = hub.lifecycle.config_directory();
        let member_dir = member.lifecycle.config_directory();
        let hub_id = hub.shared.gateway_id.clone();
        let member_id = member.shared.gateway_id.clone();
        if !peer {
            HubConfig {
                hub: true,
                ..Default::default()
            }
            .save(&hub_dir)
            .unwrap();
            HubConfig {
                member: Some(Membership {
                    machine: hub_id.clone(),
                    name: "hub".into(),
                    access: Scope::Delegate,
                    ask: true,
                }),
                ..Default::default()
            }
            .save(&member_dir)
            .unwrap();
        }

        let offer = hub.offer().await;
        let qr: QrPayload = serde_json::from_str(offer.qr_payload.expose()).unwrap();
        let (mut link, mut keys) = sealed_client(hub.addr, &qr.sealed_key.unwrap()).await;
        let mut pairing = json!({
            "type":"pair", "protocol_version":1, "method":"credential", "secret":offer.credential.expose(),
            "device_name":"studio", "device_kind":"desktop", "host_id":member_id, "platform":"linux"
        });
        if peer {
            pairing["public_key"] = json!(TestKey::new().public_key());
        }
        send_sealed(&mut link, &mut keys, pairing).await;
        let link_id = next_sealed(&mut link, &mut keys).await["device_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let offer = hub.offer().await;
        let qr: QrPayload = serde_json::from_str(offer.qr_payload.expose()).unwrap();
        let (mut client, mut cipher) = sealed_client(hub.addr, &qr.sealed_key.unwrap()).await;
        send_sealed(&mut client, &mut cipher, json!({
            "type":"pair","protocol_version":1,"method":"credential","secret":offer.credential.expose(),
            "device_name":"phone","device_kind":"phone","public_key":TestKey::new().public_key()
        })).await;
        let phone = next_sealed(&mut client, &mut cipher).await["device_id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(hub.shared.phone_grants(&phone).is_empty());
        let grants = json!([{"hub":hub_id,"member":member_id,"link":link_id,"phone":phone}]);
        let grant =
            serde_json::from_value::<super::super::mobile::Grant>(grants[0].clone()).unwrap();
        for dir in [&hub_dir, &member_dir] {
            if peer {
                for _ in 0..2 {
                    super::super::mobile::configure(dir, grant.clone(), false).unwrap();
                    assert_eq!(super::super::mobile::peers(dir).unwrap().len(), 1);
                }
                assert_eq!(HubConfig::load(dir), HubConfig::default());
            } else {
                publish_private_json(&dir.join("remote/mobile.json"), &grants).unwrap();
            }
        }
        if peer {
            send_sealed(&mut link, &mut keys, json!({"type":"mobile_join"})).await;
        } else {
            send_sealed(
                &mut link,
                &mut keys,
                json!({"type":"hub_join","access":"delegate","ask":true}),
            )
            .await;
        }
        assert_eq!(
            next_sealed(&mut link, &mut keys).await["type"],
            "hub_joined"
        );
        assert_eq!(next_sealed(&mut link, &mut keys).await["type"], "hub_relay");
        if peer {
            assert!(hub.shared.members.list().is_empty());
        }
        assert!(hub.shared.phone_grants(&link_id).is_empty());
        let roster: Value = serde_json::from_str(&hub.shared.mobile_list(&phone)).unwrap();
        assert_eq!(roster["members"][0]["id"], member_id);
        assert_eq!(roster["members"][0]["online"], true);

        send_sealed(
            &mut client,
            &mut cipher,
            json!({"type":"mobile_open","machine":member_id}),
        )
        .await;
        let open = next_sealed(&mut link, &mut keys).await;
        assert_eq!(open["type"], "mobile_open");
        assert_eq!(open["phone"], phone);
        let id = open["stream_id"].as_u64().unwrap();
        let (input, rx) = mpsc::channel(4);
        let (tx, mut output) = mpsc::channel(4);
        let router = super::super::mobile::MobileRouter(member.shared.clone());
        let task = tokio::spawn(router.serve(hub_id, link_id, phone, id, peer, rx, tx));
        for _ in 0..2 {
            let frame = bounded(output.recv()).await.unwrap();
            send_sealed(&mut link, &mut keys, serde_json::to_value(frame).unwrap()).await;
        }
        let ready = next_sealed(&mut client, &mut cipher).await;
        assert_eq!(ready["type"], "mobile_opened");
        assert_eq!(ready["machine"], member_id);
        let start = json!({"protocol_version":1,"request_id":"new","operation":{"type":"create_session","path":"/project"}});
        send_sealed(&mut client, &mut cipher, start.clone()).await;
        let request = next_sealed(&mut link, &mut keys).await;
        assert_eq!(request["stream_id"], id);
        input.send(request["payload"].clone()).await.unwrap();
        let frame = bounded(output.recv()).await.unwrap();
        send_sealed(&mut link, &mut keys, serde_json::to_value(frame).unwrap()).await;
        assert_eq!(next_sealed(&mut client, &mut cipher).await, start);
        if peer {
            super::super::mobile::configure(&member_dir, grant, true).unwrap();
        } else {
            publish_private_json(&member_dir.join("remote/mobile.json"), &json!([])).unwrap();
        }
        let _ = input.send(start).await;
        assert!(matches!(
            bounded(output.recv()).await,
            Some(MemberFrame::AcpClosed { .. })
        ));
        bounded(task).await.unwrap();
        assert_eq!(member.router.frames.lock().unwrap().len(), 1);
        assert!(hub.router.frames.lock().unwrap().is_empty());
        drop(link);
        drop(client);
        member.stop().await;
        hub.stop().await;
    }

    #[tokio::test]
    async fn mobile_watch_pushes_roster_immediately_when_member_joins_and_leaves() {
        use crate::remote_gateway::device_key::test_keys::TestKey;

        let hub = Harness::start().await;
        let hub_dir = hub.lifecycle.config_directory();
        let hub_id = hub.shared.gateway_id.clone();
        let member_id = "b".repeat(32);

        let offer = hub.offer().await;
        let qr: QrPayload = serde_json::from_str(offer.qr_payload.expose()).unwrap();
        let (mut link, mut keys) = sealed_client(hub.addr, &qr.sealed_key.unwrap()).await;
        send_sealed(
            &mut link,
            &mut keys,
            json!({
                "type": "pair",
                "protocol_version": 1,
                "method": "credential",
                "secret": offer.credential.expose(),
                "device_name": "studio",
                "device_kind": "desktop",
                "host_id": member_id,
                "platform": "linux",
                "public_key": TestKey::new().public_key()
            }),
        )
        .await;
        let link_id = next_sealed(&mut link, &mut keys).await["device_id"]
            .as_str()
            .unwrap()
            .to_owned();

        let offer = hub.offer().await;
        let qr: QrPayload = serde_json::from_str(offer.qr_payload.expose()).unwrap();
        let (mut client, mut cipher) = sealed_client(hub.addr, &qr.sealed_key.unwrap()).await;
        send_sealed(
            &mut client,
            &mut cipher,
            json!({
                "type": "pair",
                "protocol_version": 1,
                "method": "credential",
                "secret": offer.credential.expose(),
                "device_name": "phone",
                "device_kind": "phone",
                "public_key": TestKey::new().public_key()
            }),
        )
        .await;
        let phone = next_sealed(&mut client, &mut cipher).await["device_id"]
            .as_str()
            .unwrap()
            .to_owned();

        let grant = super::super::mobile::Grant {
            hub: hub_id,
            member: member_id.clone(),
            link: link_id,
            phone,
        };
        super::super::mobile::configure(&hub_dir, grant, false).unwrap();

        send_sealed(&mut client, &mut cipher, json!({"type": "mobile_watch"})).await;
        let initial = bounded(next_sealed(&mut client, &mut cipher)).await;
        assert_eq!(initial["type"], "mobile_fleet");
        assert_eq!(initial["members"][0]["id"], member_id);
        assert_eq!(initial["members"][0]["online"], false);

        send_sealed(&mut link, &mut keys, json!({"type": "mobile_join"})).await;
        assert_eq!(
            bounded(next_sealed(&mut link, &mut keys)).await["type"],
            "hub_joined"
        );
        let online = bounded(next_sealed(&mut client, &mut cipher)).await;
        assert_eq!(online["type"], "mobile_fleet");
        assert_eq!(online["members"][0]["online"], true);

        drop(link);
        let offline = bounded(next_sealed(&mut client, &mut cipher)).await;
        assert_eq!(offline["type"], "mobile_fleet");
        assert_eq!(offline["members"][0]["online"], false);

        drop(client);
        hub.stop().await;
    }

    #[tokio::test]
    async fn a_device_pairs_over_a_connection_sealed_to_the_qr_codes_key() {
        let harness = Harness::start().await;
        let offer = harness.offer().await;
        let qr: QrPayload = serde_json::from_str(offer.qr_payload.expose()).unwrap();
        let key = qr.sealed_key.expect("the QR code carries the sealed key");
        let (mut client, mut transport) = sealed_client(harness.addr, &key).await;

        send_sealed(
            &mut client,
            &mut transport,
            json!({"type": "describe", "protocol_version": 1}),
        )
        .await;
        let described = next_sealed(&mut client, &mut transport).await;
        assert_eq!(described["type"], "described", "{described}");
        assert_eq!(described["sealed_key"], json!(key), "{described}");
        assert!(
            described["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("sealed")),
            "{described}"
        );

        send_sealed(
            &mut client,
            &mut transport,
            json!({
                "type": "pair",
                "protocol_version": 1,
                "method": "credential",
                "secret": offer.credential.expose(),
                "device_name": "sealed phone",
            }),
        )
        .await;
        let paired = next_sealed(&mut client, &mut transport).await;
        assert_eq!(paired["type"], "paired", "{paired}");
        assert!(paired["token"].as_str().is_some(), "{paired}");
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_seal_to_another_key_is_refused_and_closed() {
        let harness = Harness::start().await;
        let other = KeyPair::generate();
        let (_initiator, first) = Initiator::start(other.public(), PROLOGUE, &[]).unwrap();
        let mut client = Client::connect(harness.addr).await;
        client.send(seal_frame(&first)).await;
        let refused = client.next_json().await;
        assert_eq!(refused["type"], "error", "{refused}");
        client.expect_closed().await;
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_connection_through_a_relay_in_the_clear_is_refused() {
        let harness = Harness::start().await;
        let listener = bounded(TcpListener::bind("127.0.0.1:0")).await.unwrap();
        let pipe_addr = listener.local_addr().unwrap();
        let connecting = tokio::spawn(Client::connect(pipe_addr));
        let (pipe, _) = bounded(listener.accept()).await.unwrap();
        crate::remote_relay::member::Host::deliver(
            &relay_link::GatewayHost(Arc::clone(&harness.shared)),
            pipe,
        );
        let mut client = bounded(connecting).await.unwrap();
        client
            .send(json!({"type": "describe", "protocol_version": 1}))
            .await;
        let refused = client.next_json().await;
        assert_eq!(refused["type"], "error", "{refused}");
        assert!(
            refused["message"].as_str().unwrap().contains("sealed"),
            "{refused}"
        );
        client.expect_closed().await;
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_sealed_connection_through_a_relay_is_reported_as_encrypted() {
        use crate::remote_gateway::address::ConnectionPath;

        let harness = Harness::start().await;
        let offer = harness.offer().await;
        let qr: QrPayload = serde_json::from_str(offer.qr_payload.expose()).unwrap();
        let key = qr.sealed_key.expect("the QR code carries the sealed key");

        let listener = bounded(TcpListener::bind("127.0.0.1:0")).await.unwrap();
        let pipe_addr = listener.local_addr().unwrap();
        let connecting = tokio::spawn(async move { sealed_client(pipe_addr, &key).await });
        let (pipe, _) = bounded(listener.accept()).await.unwrap();
        crate::remote_relay::member::Host::deliver(
            &relay_link::GatewayHost(Arc::clone(&harness.shared)),
            pipe,
        );
        let (mut client, mut transport) = bounded(connecting).await.unwrap();

        send_sealed(
            &mut client,
            &mut transport,
            json!({
                "type": "pair",
                "protocol_version": 1,
                "method": "credential",
                "secret": offer.credential.expose(),
                "device_name": "sealed relayed phone",
            }),
        )
        .await;
        let paired = next_sealed(&mut client, &mut transport).await;
        assert_eq!(paired["type"], "paired", "{paired}");

        let status = harness.status().await;
        let routes: Vec<_> = status
            .connections
            .iter()
            .filter_map(|connection| connection.route.as_ref())
            .map(|route| (route.path, route.encrypted, route.tls))
            .collect();
        assert_eq!(routes, vec![(ConnectionPath::Relay, true, true)]);
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_plain_connection_still_works_beside_sealed_ones() {
        let harness = Harness::start().await;
        let (_client, id, _token) = harness.paired_device("plain phone").await;
        assert!(!id.is_empty());
        harness.stop().await;
    }
}
