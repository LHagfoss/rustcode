//! The whole path from this crate against the real gateway: `connect_request`,
//! the owner accepting on the machine, `pair` with the code, `authenticate`
//! on a fresh socket, `acp_open`, and one ACP round trip (`initialize`,
//! `session/list`).
//!
//! The gateway, its session hub and its control socket are the ones that
//! ship; the ACP server behind the gateway is a stub, because what is under
//! test here is the client and the relay, not a model turn. The ACP half needs
//! Unix sockets, which the engine's server listens on; the pairing half runs
//! on every platform.

use std::path::Path;
use std::time::Duration;

use rustcode::remote_gateway::address::plan_listen;
use rustcode::remote_gateway::control::RefusalReason;
use rustcode::remote_gateway::gateway::{Gateway, GatewayConfig, Limits};
use rustcode::remote_gateway::lifecycle::RemoteLifecycle;
use rustcode::remote_gateway::session_registry::{HubLimits, SessionHub};
use rustcode_client::device_key::DeviceKey;
use rustcode_client::machine::machine_from_pairing;
use rustcode_client::{
    Access, ClientKind, Connector, Machine, MachineRegistry, Paired, Route, RouteKind, Secret,
    TokenStore, transport,
};

const WAIT: Duration = Duration::from_secs(15);

struct Host {
    dir: tempfile::TempDir,
    lifecycle: RemoteLifecycle,
    shutdown: tokio_util::sync::CancellationToken,
    task: tokio::task::JoinHandle<anyhow::Result<()>>,
    addr: std::net::SocketAddr,
}

impl Host {
    /// A gateway on a loopback port in its own temporary configuration
    /// directory, exactly as `remote_gateway/e2e_tests.rs` starts one.
    async fn start() -> Self {
        let dir = tempfile::tempdir_in("/tmp").unwrap();
        let lifecycle = RemoteLifecycle::new(dir.path());
        let hub = SessionHub::start(HubLimits::default());
        let gateway = Gateway::bind(
            &lifecycle,
            GatewayConfig {
                replan: None,
                plan: plan_listen("127.0.0.1", None, &[]).unwrap(),
                port: 0,
                router: hub.clone(),
                sessions: Some(hub),
                limits: Limits::default(),
            },
        )
        .await
        .expect("the gateway binds");
        let addr = gateway.local_addr();
        let shutdown = gateway.shutdown_token();
        let task = tokio::spawn(gateway.run());
        Self {
            dir,
            lifecycle,
            shutdown,
            task,
            addr,
        }
    }

    fn address(&self) -> String {
        self.addr.to_string()
    }

    fn config_dir(&self) -> &Path {
        self.dir.path()
    }

    /// The fingerprint of the certificate this gateway answers TLS with, read
    /// from its own file the way nothing on the wire could forge.
    fn tls_fingerprint(&self) -> String {
        use base64::Engine as _;
        let stored: serde_json::Value =
            serde_json::from_slice(&std::fs::read(self.lifecycle.tls_path()).unwrap()).unwrap();
        let der = base64::engine::general_purpose::STANDARD
            .decode(stored["certificate"].as_str().unwrap())
            .unwrap();
        transport::certificate_fingerprint(&der)
    }

    async fn stop(self) {
        self.shutdown.cancel();
        tokio::time::timeout(WAIT, self.task)
            .await
            .expect("the gateway stops")
            .expect("the gateway task does not panic")
            .expect("the gateway shuts down cleanly");
    }

    /// Accept the one open connection request the way the machine's owner
    /// does, and return the code it shows.
    async fn accept_connect_request(&self) -> String {
        let deadline = tokio::time::Instant::now() + WAIT;
        loop {
            let status = self.lifecycle.status().await.unwrap().expect("running");
            if let Some(request) = status.connect_requests.first() {
                let answer = self
                    .lifecycle
                    .answer_connect_request(&request.id, true)
                    .await
                    .expect("the owner accepts");
                assert!(answer.accepted);
                return answer
                    .code
                    .expect("an accepted request has a code")
                    .expose()
                    .to_owned();
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "the connection request never reached the gateway"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

#[tokio::test]
async fn a_machine_is_asked_paired_and_authenticated_then_speaks_acp() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();

    // 1. connect_request: the request is in front of the machine's owner.
    let ask = connector
        .ask(&host.address())
        .await
        .expect("the request is taken");
    assert_eq!(ask.request_id().len(), 16);
    let code = host.accept_connect_request().await;

    // 2. connect_approved, then pair with the code the owner read off.
    let approved = tokio::time::timeout(WAIT, ask.wait(WAIT))
        .await
        .expect("the owner answers in time")
        .expect("the answer arrives")
        .expect("the request was approved");
    assert_eq!(approved.code_length(), 8);
    let paired = approved.pair(&code).await.expect("the code is accepted");
    assert_eq!(paired.session.welcome().gateway_id.len(), 32);
    assert_eq!(paired.session.welcome().device_id.len(), 16);
    assert!(paired.secret.expose().len() >= 32, "a real device token");

    // 3. The machine is saved and its token kept; this is what `machines add`
    // does with the same answer.
    let mut registry = MachineRegistry::load(config.path()).unwrap();
    let machine = machine_from_pairing(paired.session.welcome(), Route::new(host.address()), None);
    // The gateway names its platform, so the machine is not saved as
    // `unknown` (#3418).
    assert_eq!(machine.platform, rustcode_client::platform());
    registry.insert(machine.clone()).unwrap();
    let tokens = TokenStore::in_file(config.path()).unwrap();
    tokens.set(&machine.host_id, &paired.secret).unwrap();
    drop(paired);

    // 4. authenticate on a fresh socket, as a later `machines list` does.
    let (session, route) = connector
        .connect(&machine, &tokens)
        .await
        .expect("the saved token authenticates");
    assert_eq!(route.address, host.address());
    assert_eq!(session.welcome().gateway_id, machine.host_id);
    assert_eq!(session.welcome().device_id, machine.device_id);

    // 5. acp_open, then one ACP round trip. Unix only: the engine's server
    // listens on a Unix socket, and Windows uses a named pipe.
    #[cfg(unix)]
    {
        let server_task = acp_stub(host.config_dir()).await;
        let mut channel = session.acp().await.expect("ACP access is granted");
        let answer = channel
            .request(1, "initialize", serde_json::json!({"protocolVersion": 1}))
            .await
            .expect("initialize is answered");
        assert_eq!(answer["result"]["protocolVersion"], 1);
        let titles = rustcode_client::machine::thread_titles(&mut channel)
            .await
            .expect("session/list is answered");
        assert_eq!(titles, ["Fix the composer focus"]);
        // Close this side first: the stub ends when the relay does.
        drop(channel);
        server_task.await.expect("the stub server finishes");
    }
    #[cfg(not(unix))]
    drop(session);

    // The machine survives a reload with its route and device record.
    let reloaded = MachineRegistry::load(config.path()).unwrap();
    let saved = reloaded.get(&machine.host_id).expect("saved");
    assert_eq!(saved.device_id, machine.device_id);
    assert_eq!(saved.routes, machine.routes);

    // 6. A token that was revoked on the machine is refused, and says so.
    tokens
        .set(
            &machine.host_id,
            &rustcode_client::Secret::new("not-the-token"),
        )
        .unwrap();
    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("a wrong token is refused");
    assert!(
        format!("{error:#}").contains("unauthorized") || format!("{error:#}").contains("refused"),
        "{error:#}"
    );

    host.stop().await;
}

/// A stub ACP server the gateway relays to, described in `run/server.json`
/// the way the engine's server describes itself. The returned task is the
/// server: it ends when the channel closes.
#[cfg(unix)]
async fn acp_stub(config_dir: &Path) -> tokio::task::JoinHandle<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let run = config_dir.join("run");
    std::fs::create_dir_all(&run).unwrap();
    let endpoint = run.join("stub.sock");
    let listener = tokio::net::UnixListener::bind(&endpoint).unwrap();
    std::fs::write(
        run.join("server.json"),
        serde_json::to_vec(&serde_json::json!({
            "pid": std::process::id(),
            "version": "test",
            "endpoint": endpoint.to_string_lossy(),
            "started_at": 0,
        }))
        .unwrap(),
    )
    .unwrap();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let (read, mut write) = stream.into_split();
        let mut lines = BufReader::new(read).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
            let answer = match frame["method"].as_str() {
                Some("initialize") => serde_json::json!({
                    "jsonrpc": "2.0", "id": frame["id"],
                    "result": {"protocolVersion": 1, "agentCapabilities": {}}
                }),
                Some("session/list") => serde_json::json!({
                    "jsonrpc": "2.0", "id": frame["id"],
                    "result": if frame["params"]["cursor"] == "second" {
                        serde_json::json!({"sessions": [{
                            "sessionId": "0190f000-0000-7000-8000-000000000002",
                            "cwd": "/work/second",
                            "title": "Second project"
                        }]})
                    } else { serde_json::json!({"sessions": [{
                        "sessionId": "0190f000-0000-7000-8000-000000000001",
                        "cwd": "/tmp",
                        "title": "Fix the composer focus"
                    }], "nextCursor": "second"}) }
                }),
                Some("_rustcode/paired/thread_inventory") => serde_json::json!({
                    "jsonrpc": "2.0", "id": frame["id"],
                    "result": {"scope":{"machine_id":"local"}, "sessions":[{"session_id":"remote-thread"}], "next":null, "has_more":false}
                }),
                Some("_rustcode/paired/usage") => serde_json::json!({
                    "jsonrpc": "2.0", "id": frame["id"],
                    "result": {"group_by":"harness", "since":null, "project":null, "rows":[], "totals":{"turns":0}, "truncated":false, "version":1}
                }),
                Some("_rustcode/paired/query") => {
                    assert_eq!(
                        frame["params"],
                        serde_json::json!({"sql":"SELECT 1 AS one", "limit":1})
                    );
                    serde_json::json!({"jsonrpc":"2.0", "id":frame["id"],
                        "result":{"columns":["one"], "rows":[{"one":1}], "truncated":false}})
                }
                Some("_rustcode/paired/read_thread") => serde_json::json!({
                    "jsonrpc": "2.0", "id": frame["id"],
                    "result": {"session_id":"remote-thread", "title":"Remote", "status":"idle", "project":"/work", "offset":0, "text":"hello", "complete":true}
                }),
                Some("_rustcode/harnesses") => serde_json::json!({
                    "jsonrpc": "2.0", "id": frame["id"],
                    "result": {"harnesses": [{"id":"codex", "name":"Codex"}]}
                }),
                other => panic!("unexpected ACP method {other:?}"),
            };
            write
                .write_all(format!("{answer}\n").as_bytes())
                .await
                .unwrap();
        }
    })
}

/// `rustcode machines list --threads` reaches the same read through
/// [`Connector::thread_titles`]; this checks the wiring without a second
/// gateway by using the pieces the test above already built.
#[cfg(unix)]
#[tokio::test]
async fn thread_titles_read_the_machines_threads() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let ask = connector.ask(&host.address()).await.unwrap();
    let code = host.accept_connect_request().await;
    let approved = ask.wait(WAIT).await.unwrap().unwrap();
    let paired = approved.pair(&code).await.unwrap();
    let mut registry = MachineRegistry::load(config.path()).unwrap();
    let machine = machine_from_pairing(paired.session.welcome(), Route::new(host.address()), None);
    registry.insert(machine.clone()).unwrap();
    let tokens = TokenStore::in_file(config.path()).unwrap();
    tokens.set(&machine.host_id, &paired.secret).unwrap();
    drop(paired);
    let server = acp_stub(host.config_dir()).await;
    let titles = connector.thread_titles(&machine, &tokens).await.unwrap();
    assert_eq!(titles, ["Fix the composer focus"]);
    server.await.unwrap();
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn revoking_a_live_paired_acp_channel_retains_the_gateway_cause() {
    use rustcode::remote_gateway::access::Access as PeerAccess;
    use rustcode_client::reconnect::Cause;

    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let mut channel = session.acp().await.unwrap();
    channel
        .request(1, "initialize", serde_json::json!({"protocolVersion":1}))
        .await
        .unwrap();

    host.lifecycle.revoke(&machine.device_id).await.unwrap();
    let error = tokio::time::timeout(WAIT, channel.next())
        .await
        .expect("the gateway closes a revoked channel")
        .unwrap_err();
    assert_eq!(Cause::of(&error), Cause::RejectedToken);
    drop(channel);
    server.await.unwrap();
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn reused_inventory_channel_obeys_a_later_access_downgrade() {
    use rustcode::remote_gateway::access::Access as PeerAccess;
    use rustcode_client::reconnect::Cause;

    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let mut channel = session.acp().await.unwrap();
    channel
        .request(1, "initialize", serde_json::json!({"protocolVersion":1}))
        .await
        .unwrap();
    for _ in 0..2 {
        let rows = rustcode_client::inventory::sessions_initialized(&mut channel)
            .await
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1]["cwd"], "/work/second");
    }
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::None)
        .await
        .unwrap();
    let error = tokio::time::timeout(WAIT, channel.next())
        .await
        .expect("the gateway closes a channel when access is disabled")
        .unwrap_err();
    assert_eq!(Cause::of(&error), Cause::NotAllowed);
    drop(channel);
    server.await.unwrap();
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let error = session.acp().await.err().expect("access is disabled");
    assert_eq!(Cause::of(&error), Cause::NotAllowed);

    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    std::fs::remove_file(host.config_dir().join("run/stub.sock")).unwrap();
    let server = acp_stub(host.config_dir()).await;
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let mut channel = session.acp().await.unwrap();
    assert_eq!(
        rustcode_client::inventory::sessions(&mut channel)
            .await
            .unwrap()
            .len(),
        2
    );
    drop(channel);
    server.await.unwrap();
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn project_inventory_requires_read_access_and_stops_after_revocation() {
    use rustcode::remote_gateway::access::Access as PeerAccess;

    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);

    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    drop(tokens);
    let tokens = TokenStore::in_file(config.path()).unwrap();
    let session = connector
        .connect_raced(&machine, &tokens)
        .await
        .unwrap()
        .session;
    let mut channel = session.acp().await.unwrap();
    let sessions = rustcode_client::inventory::sessions(&mut channel)
        .await
        .unwrap();
    assert_eq!(sessions.len(), 2);
    assert_eq!(sessions[0]["cwd"], "/tmp");
    assert_eq!(sessions[1]["cwd"], "/work/second");
    assert!(
        channel
            .request(
                99,
                "_rustcode/data/query",
                serde_json::json!({"sql":"SELECT 1"})
            )
            .await
            .is_err(),
        "paired project reads must not enable remote SQL"
    );
    drop(channel);
    server.await.unwrap();

    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::None)
        .await
        .unwrap();
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    assert!(
        session.acp().await.is_err(),
        "ACP must be denied at None access"
    );
    host.lifecycle.revoke(&machine.device_id).await.unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn harness_snapshot_requires_read_access_and_stops_after_revocation() {
    use rustcode::remote_gateway::access::Access as PeerAccess;

    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let mut channel = session.acp().await.unwrap();
    let snapshot = rustcode_client::inventory::harnesses(&mut channel)
        .await
        .unwrap();
    assert_eq!(snapshot["harnesses"][0]["id"], "codex");
    drop(channel);
    server.await.unwrap();
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::None)
        .await
        .unwrap();
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    assert!(
        session.acp().await.is_err(),
        "ACP must be denied at None access"
    );
    host.lifecycle.revoke(&machine.device_id).await.unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn paired_thread_inventory_requires_peer_read_and_stops_after_revocation() {
    use rustcode::remote_gateway::access::Access as PeerAccess;
    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    drop(tokens);
    let tokens = TokenStore::in_file(config.path()).unwrap();
    let empty = tempfile::tempdir().unwrap();
    let missing = TokenStore::in_file(empty.path()).unwrap();
    let error = connector
        .connect_raced(&machine, &missing)
        .await
        .err()
        .unwrap();
    assert_eq!(
        error
            .downcast_ref::<rustcode_client::PairingLost>()
            .unwrap()
            .reason,
        rustcode_client::PairingLostReason::NoToken
    );
    assert!(error.to_string().contains("initiating computer"));
    let session = connector
        .connect_raced(&machine, &tokens)
        .await
        .unwrap()
        .session;
    let mut channel = session.acp().await.unwrap();
    let page =
        rustcode_client::inventory::thread_page(&mut channel, serde_json::json!({"limit":1}))
            .await
            .unwrap();
    assert_eq!(page["sessions"][0]["session_id"], "remote-thread");
    assert!(
        channel
            .request(
                99,
                "_rustcode/data/query",
                serde_json::json!({"sql":"SELECT 1"})
            )
            .await
            .is_err()
    );
    drop(channel);
    server.await.unwrap();
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::None)
        .await
        .unwrap();
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    assert!(session.acp().await.is_err());
    host.lifecycle.revoke(&machine.device_id).await.unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn paired_thread_reads_require_peer_read_and_stop_after_revocation() {
    use rustcode::remote_gateway::access::Access as PeerAccess;
    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let mut channel = session.acp().await.unwrap();
    let page = rustcode_client::inventory::read_thread(
        &mut channel,
        serde_json::json!({"session_id":"remote-thread"}),
    )
    .await
    .unwrap();
    assert_eq!(page["text"], "hello");
    assert!(
        channel
            .request(
                99,
                "_rustcode/data/query",
                serde_json::json!({"sql":"SELECT 1"})
            )
            .await
            .is_err()
    );
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::None)
        .await
        .unwrap();
    assert!(
        channel
            .request(
                3,
                "_rustcode/paired/read_thread",
                serde_json::json!({"session_id":"remote-thread"})
            )
            .await
            .is_err()
    );
    drop(channel);
    server.await.unwrap();
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    assert!(session.acp().await.is_err());
    host.lifecycle.revoke(&machine.device_id).await.unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn paired_usage_requires_peer_read_and_stops_after_revocation() {
    use rustcode::remote_gateway::access::Access as PeerAccess;
    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let mut channel = session.acp().await.unwrap();
    let report = rustcode_client::inventory::usage(&mut channel, serde_json::json!({}))
        .await
        .unwrap();
    assert_eq!(report["totals"]["turns"], 0);
    assert!(
        channel
            .request(
                99,
                "_rustcode/data/query",
                serde_json::json!({"sql":"SELECT 1"})
            )
            .await
            .is_err()
    );
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::None)
        .await
        .unwrap();
    assert!(
        channel
            .request(3, "_rustcode/paired/usage", serde_json::json!({}))
            .await
            .is_err()
    );
    drop(channel);
    server.await.unwrap();
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    assert!(session.acp().await.is_err());
    host.lifecycle.revoke(&machine.device_id).await.unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    host.stop().await;
}

#[cfg(unix)]
#[tokio::test]
async fn paired_query_requires_its_own_grant_and_stops_after_revocation() {
    use rustcode::remote_gateway::access::Access as PeerAccess;
    let host = Host::start().await;
    let config = tempfile::tempdir().unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    host.lifecycle
        .set_access(&machine.device_id, PeerAccess::Read)
        .await
        .unwrap();
    host.lifecycle
        .set_data_queries(&machine.device_id, true)
        .await
        .unwrap();
    let server = acp_stub(host.config_dir()).await;
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    let mut channel = session.acp().await.unwrap();
    let params = serde_json::json!({"sql":"SELECT 1 AS one", "limit":1});
    let result = rustcode_client::inventory::query(&mut channel, params.clone())
        .await
        .unwrap();
    assert_eq!(result["rows"][0]["one"], 1);
    host.lifecycle
        .set_data_queries(&machine.device_id, false)
        .await
        .unwrap();
    let error = channel
        .request(3, "_rustcode/paired/query", params)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("refused"));
    drop(channel);
    server.await.unwrap();
    host.lifecycle.revoke(&machine.device_id).await.unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    host.stop().await;
}

/// A route that does not answer as the machine we saved is refused, not
/// trusted: the machine is keyed by `host_id`, not by address.
#[tokio::test]
async fn another_machines_address_is_not_taken_for_this_one() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let ask = connector.ask(&host.address()).await.unwrap();
    let code = host.accept_connect_request().await;
    let paired = ask
        .wait(WAIT)
        .await
        .unwrap()
        .unwrap()
        .pair(&code)
        .await
        .unwrap();
    let mut machine =
        machine_from_pairing(paired.session.welcome(), Route::new(host.address()), None);
    let tokens = TokenStore::in_file(config.path()).unwrap();
    tokens.set(&machine.host_id, &paired.secret).unwrap();
    // The same address saved under another machine's identity, with the
    // token this machine issued.
    machine.host_id = "gw-somewhere-else".into();
    tokens.set(&machine.host_id, &paired.secret).unwrap();
    drop(paired);
    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("a mismatched machine is refused");
    assert!(format!("{error:#}").contains("answers as"), "{error:#}");
    host.stop().await;
}

/// A route that would carry the token in the clear is skipped, not dialled:
/// the LAN route behind it is used instead. `203.0.113.9` (TEST-NET-3) answers
/// nothing, so trying it would cost that route's timeout.
#[tokio::test]
async fn a_public_route_is_skipped_for_a_lan_one() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let ask = connector.ask(&host.address()).await.unwrap();
    let code = host.accept_connect_request().await;
    let paired = ask
        .wait(WAIT)
        .await
        .unwrap()
        .unwrap()
        .pair(&code)
        .await
        .unwrap();
    let mut machine =
        machine_from_pairing(paired.session.welcome(), Route::new(host.address()), None);
    machine
        .routes
        .insert(0, Route::with_kind(RouteKind::Public, "203.0.113.9:17879"));
    let tokens = TokenStore::in_file(config.path()).unwrap();
    tokens.set(&machine.host_id, &paired.secret).unwrap();
    drop(paired);
    let started = std::time::Instant::now();
    let (session, route) = connector
        .connect(&machine, &tokens)
        .await
        .expect("the LAN route is used");
    assert_eq!(route.address, host.address());
    assert_eq!(route.kind, RouteKind::Lan);
    assert_eq!(session.welcome().gateway_id, machine.host_id);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "the public route was dialled: {:?}",
        started.elapsed()
    );
    host.stop().await;
}

/// A saved machine without a token says to pair again instead of dialling.
#[tokio::test]
async fn a_machine_without_a_token_asks_for_a_new_pairing() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Cli).unwrap();
    // The gateway's own id: a route that answers as another machine is
    // dropped before the token is even looked for.
    let gateway_id = host.lifecycle.status().await.unwrap().unwrap().gateway_id;
    let machine = rustcode_client::Machine::new(
        gateway_id,
        "Studio",
        "macos",
        "0011223344556677",
        Route::new(host.address()),
        chrono::Utc::now(),
    );
    let error = connector
        .connect(&machine, &TokenStore::in_file(config.path()).unwrap())
        .await
        .expect_err("no token, no connection");
    assert!(
        format!("{error:#}").contains("pair with it again"),
        "{error:#}"
    );
    assert!(
        rustcode_client::needs_new_pairing(&error),
        "a missing token is typed as a lost pairing: {error:#}"
    );
    host.stop().await;
}

/// A `wss://` address dials the machine's public address over TLS at `/ws`
/// (#3955); a scheme that is not a machine address is refused with a reason.
#[test]
fn a_wss_address_dials_the_public_path_and_other_schemes_are_refused() {
    assert_eq!(
        transport::websocket_url("wss://studio.example.com").unwrap(),
        "wss://studio.example.com/ws"
    );
    let error = transport::websocket_url("ftp://studio.local").unwrap_err();
    assert!(
        format!("{error:#}").contains("not a machine address"),
        "{error:#}"
    );
}

/// Pair this client with the host the way the app does: ask, take the code the
/// owner reads off the machine, then keep what the pairing handed out.
async fn pair(
    host: &Host,
    connector: &Connector,
    config_dir: &Path,
) -> (Machine, TokenStore, Paired) {
    let ask = connector
        .ask(&host.address())
        .await
        .expect("the request is taken");
    let code = host.accept_connect_request().await;
    let approved = ask
        .wait(WAIT)
        .await
        .expect("the owner answers in time")
        .expect("the request was approved");
    let paired = approved.pair(&code).await.expect("the code is accepted");
    let machine = machine_from_pairing(paired.session.welcome(), Route::new(host.address()), None);
    let tokens = TokenStore::in_file(config_dir).unwrap();
    paired
        .keep(&tokens, &machine.host_id)
        .expect("the pairing tokens are stored");
    (machine, tokens, paired)
}

/// The rotating pairing, end to end against the real gateway: the access token
/// reconnects without rotating, an expired access token and one the machine
/// answers `access_expired` for both fall back to the refresh token, every
/// rotation is stored before it is acknowledged, and the refresh token the
/// pairing issued is a replay afterwards.
#[tokio::test]
async fn a_rotating_pairing_reconnects_with_access_then_rotates() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    // Token rotation is what is under test: a client that offered its key
    // would leave tokens behind on the first reconnect.
    let connector = Connector::new(config.path(), ClientKind::Desktop)
        .unwrap()
        .without_key();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;

    // The client asked for rotation, so it got a refresh token and a
    // short-lived access token instead of the static token, and no 30-day
    // expiry: the pairing lasts until it is revoked.
    assert!(
        paired.session.welcome().expires_at.is_none(),
        "a rotating pairing never expires"
    );
    let access = paired.access().expect("an access token comes with it");
    let first_access = access.token().expose().to_owned();
    let first_refresh = tokens
        .get(&machine.host_id)
        .unwrap()
        .expect("the refresh token is stored durably");
    assert_eq!(first_refresh.expose(), paired.secret.expose());
    assert!(host.lifecycle.devices().unwrap()[0].rotates());

    // 1. Inside the access token's 15 minutes, a reconnect presents it and
    //    rotates nothing.
    let (session, _) = connector
        .connect(&machine, &tokens)
        .await
        .expect("the access token reconnects");
    assert_eq!(
        tokens.get(&machine.host_id).unwrap().unwrap().expose(),
        first_refresh.expose(),
        "an access-token reconnect replaces no refresh token"
    );
    assert_eq!(
        session.access().expect("still valid").token().expose(),
        first_access
    );
    drop(session);

    // 2. An access token whose expiry has passed is not presented at all: the
    //    refresh token reconnects, the new one is stored, and the rotation is
    //    acknowledged before this call returns (the next connect below would
    //    otherwise present the unacknowledged token and get the same answer).
    tokens.keep_access(
        &machine.host_id,
        Access::new(
            Secret::new(first_access.clone()),
            chrono::Utc::now() - chrono::Duration::seconds(1),
        ),
    );
    let (session, _) = connector
        .connect(&machine, &tokens)
        .await
        .expect("the refresh token reconnects");
    let second_refresh = tokens.get(&machine.host_id).unwrap().unwrap();
    assert_ne!(
        second_refresh.expose(),
        first_refresh.expose(),
        "every accepted refresh token rotates"
    );
    assert_ne!(
        session
            .access()
            .expect("a rotation issues one")
            .token()
            .expose(),
        first_access
    );
    drop(session);

    // 3. An access token the machine no longer takes is answered
    //    `access_expired`; the client falls back to the refresh token on the
    //    same route rather than pairing again.
    tokens.keep_access(
        &machine.host_id,
        Access::new(
            Secret::new("an-access-token-this-machine-never-minted"),
            chrono::Utc::now() + chrono::Duration::minutes(10),
        ),
    );
    let (session, _) = connector
        .connect(&machine, &tokens)
        .await
        .expect("access_expired falls back to the refresh token");
    let third_refresh = tokens.get(&machine.host_id).unwrap().unwrap();
    assert_ne!(third_refresh.expose(), second_refresh.expose());
    assert!(session.access().is_some());
    drop(session);

    // 4. The refresh token the pairing issued was retired when its rotation was
    //    acknowledged: presenting it again is a replay, and the machine revokes
    //    the pairing. The client drops the dead token and says to pair again.
    tokens.set(&machine.host_id, &first_refresh).unwrap();
    assert!(
        tokens.access(&machine.host_id).is_none(),
        "a replaced durable token takes the access token with it"
    );
    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("a retired refresh token is a replay");
    let message = format!("{error:#}");
    assert!(message.contains("token_replayed"), "{message}");
    assert!(message.contains("pairing revoked"), "{message}");
    assert!(
        tokens.get(&machine.host_id).unwrap().is_none(),
        "the client drops a token the machine revoked"
    );

    host.stop().await;
}

/// A device the machine revoked is told to pair again rather than to keep
/// retrying a token it will never accept.
#[tokio::test]
async fn a_revoked_device_is_told_to_pair_again() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, _paired) = pair(&host, &connector, config.path()).await;
    // Refused over the machine's own TLS, which the pairing pinned.
    assert_eq!(machine.tls_fingerprint, Some(host.tls_fingerprint()));

    let revoked = host
        .lifecycle
        .revoke(&machine.device_id)
        .await
        .expect("the owner revokes the device");
    assert_eq!(revoked.device_id, machine.device_id);

    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("a revoked device is refused");
    let message = format!("{error:#}");
    assert!(message.contains("unauthorized"), "{message}");
    assert!(message.contains("pair with the machine again"), "{message}");

    host.stop().await;
}

/// A gateway from before rotating tokens does not know the `refresh_token`
/// field and answers `invalid_frame`. The static token of a pairing made
/// before this client learned to rotate then reconnects with the old form, so
/// an existing pairing keeps working until it is paired again.
#[tokio::test]
async fn an_older_gateway_reads_the_static_token_after_the_refresh_form() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    const HOST_ID: &str = "gw-static-00112233";
    const DEVICE_ID: &str = "0011223344556677";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        // `describe` first: a gateway from before it cannot read it, answers
        // `invalid_frame` and closes, and nothing secret was on that socket.
        {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let Some(Ok(Message::Text(frame))) = socket.next().await else {
                panic!("the client asks who answers first");
            };
            assert!(frame.contains("\"describe\""), "{frame}");
            assert!(!frame.contains("token"), "{frame}");
            socket
                .send(Message::text(
                    serde_json::json!({
                        "type": "error",
                        "code": "invalid_frame",
                        "message": "first frame must be a pair or authenticate request",
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
        }
        // The rotating form next: this gateway cannot read it, exactly as one
        // from before rotating tokens answers it.
        {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let Some(Ok(Message::Text(frame))) = socket.next().await else {
                panic!("the client sends a handshake frame first");
            };
            assert!(frame.contains("\"refresh_token\""), "{frame}");
            assert!(frame.contains("\"token_rotation\""), "{frame}");
            socket
                .send(Message::text(
                    serde_json::json!({
                        "type": "error",
                        "code": "invalid_frame",
                        "message": "first frame must be a pair or authenticate request",
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
        }
        // The pre-rotation form, which it is the gateway to read.
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        let Some(Ok(Message::Text(frame))) = socket.next().await else {
            panic!("the client sends a handshake frame first");
        };
        assert!(frame.contains("\"token\""), "{frame}");
        assert!(!frame.contains("refresh_token"), "{frame}");
        assert!(!frame.contains("capabilities"), "{frame}");
        socket
            .send(Message::text(
                serde_json::json!({
                    "type": "authenticated",
                    "protocol_version": 1,
                    "gateway_id": HOST_ID,
                    "instance_id": "inst-1",
                    "device_id": DEVICE_ID,
                    "device_name": "PC",
                })
                .to_string(),
            ))
            .await
            .unwrap();
        // Hold the connection the way a gateway that keeps it open does.
        while let Some(Ok(_)) = socket.next().await {}
    });

    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Cli).unwrap();
    let machine = Machine::new(
        HOST_ID,
        "Studio",
        "macos",
        DEVICE_ID,
        Route::new(addr.to_string()),
        chrono::Utc::now(),
    );
    let tokens = TokenStore::in_file(config.path()).unwrap();
    tokens
        .set(&machine.host_id, &Secret::new("a-static-device-token"))
        .unwrap();

    let (session, _) = connector
        .connect(&machine, &tokens)
        .await
        .expect("the static token still authenticates");
    assert_eq!(session.welcome().gateway_id, HOST_ID);
    assert_eq!(session.welcome().device_id, DEVICE_ID);
    drop(session);
    server.abort();
}

/// An endpoint on a saved machine's address that answers as another gateway,
/// and hands out a refresh token of its own, must not replace the saved
/// credential or be told the rotation landed: the identity is checked before
/// anything it sent is stored or acknowledged.
#[tokio::test]
async fn a_spoofed_gateway_cannot_overwrite_the_saved_token_or_get_an_ack() {
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    const HOST_ID: &str = "gw-real-00112233";
    const DEVICE_ID: &str = "0011223344556677";
    for (gateway_id, device_id) in [
        ("gw-attacker-9988", DEVICE_ID),
        (HOST_ID, "ffffffffffffffff"),
    ] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
            let Some(Ok(Message::Text(_))) = socket.next().await else {
                panic!("the client sends a handshake frame first");
            };
            socket
                .send(Message::text(
                    serde_json::json!({
                        "type": "authenticated",
                        "protocol_version": 1,
                        "gateway_id": gateway_id,
                        "instance_id": "inst-1",
                        "device_id": device_id,
                        "device_name": "PC",
                        "refresh_token": "attacker-refresh",
                        "access_token": "attacker-access",
                        "access_expires_at": "2099-01-01T00:00:00Z",
                        "rotation_id": "5be1c4a07d2e9f63",
                    })
                    .to_string(),
                ))
                .await
                .unwrap();
            // What follows from the client: a closed socket, not a `token_ack`.
            let next = tokio::time::timeout(Duration::from_secs(5), socket.next()).await;
            let acked =
                matches!(next, Ok(Some(Ok(Message::Text(frame)))) if frame.contains("token_ack"));
            let _ = seen_tx.send(acked);
        });

        let config = tempfile::tempdir_in("/tmp").unwrap();
        let connector = Connector::new(config.path(), ClientKind::Cli).unwrap();
        let machine = Machine::new(
            HOST_ID,
            "Studio",
            "macos",
            DEVICE_ID,
            Route::new(addr.to_string()),
            chrono::Utc::now(),
        );
        let tokens = TokenStore::in_file(config.path()).unwrap();
        tokens
            .set(&machine.host_id, &Secret::new("the-real-refresh"))
            .unwrap();

        let error = connector
            .connect(&machine, &tokens)
            .await
            .expect_err("a mismatched identity is not a connection");
        let message = format!("{error:#}");
        assert!(
            !message.contains("attacker-refresh") && !message.contains("attacker-access"),
            "{message}"
        );
        assert_eq!(
            tokens.get(&machine.host_id).unwrap().unwrap().expose(),
            "the-real-refresh",
            "the saved credential is untouched ({gateway_id}, {device_id})"
        );
        assert!(
            tokens.access(&machine.host_id).is_none(),
            "the endpoint's access token is not kept"
        );
        assert!(
            !seen_rx.await.unwrap(),
            "no token_ack goes to an endpoint that is not the machine"
        );
        server.abort();
    }
}

/// Two routes to one machine race, and only one presents the rotating
/// refresh token. Presenting it twice at once looks like a replay to the
/// machine, which revokes the pairing, so the race must serialize the
/// credential and let the loser be cancelled.
#[tokio::test]
async fn racing_routes_present_the_refresh_token_once() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (mut machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    // The same gateway under two names, raced as two LAN routes: the second
    // socket opens, then waits for the credential the first one presents.
    machine.routes = vec![
        Route::new(host.address()),
        Route::new(format!("localhost:{}", host.addr.port())),
    ];
    let connected = connector
        .connect_raced(&machine, &tokens)
        .await
        .expect("one of the two routes wins");
    drop(connected);
    // Present the durable token again. A concurrent replay would have revoked
    // the family, and this would fail as `revoked`.
    tokens.forget_access(&machine.host_id);
    connector
        .connect(&machine, &tokens)
        .await
        .expect("the pairing survived the race");
    host.stop().await;
}

/// The app, a CLI run and the server each hold a token store and a connector
/// of their own. The CLI read the refresh token before the app rotated and
/// acknowledged it; presenting that token now would be a replay that revokes
/// the pairing (B4). Under the presentation lock it reads the store again and
/// presents the token the app stored.
#[tokio::test]
async fn two_processes_refreshing_do_not_replay_each_other() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let app = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, app_tokens, paired) = pair(&host, &app, config.path()).await;
    drop(paired);
    let cli = Connector::new(config.path(), ClientKind::Cli).unwrap();
    for _ in 0..3 {
        // Opened now, as a CLI run is: it holds the token stored so far.
        let cli_tokens = TokenStore::in_file(config.path()).unwrap();
        // The app refreshes, stores and acknowledges first.
        app_tokens.forget_access(&machine.host_id);
        drop(
            app.connect(&machine, &app_tokens)
                .await
                .expect("the app connects"),
        );
        drop(
            cli.connect(&machine, &cli_tokens)
                .await
                .expect("the CLI connects with the token the app stored"),
        );
        // And both at once.
        app_tokens.forget_access(&machine.host_id);
        cli_tokens.forget_access(&machine.host_id);
        let (from_app, from_cli) = tokio::join!(
            app.connect(&machine, &app_tokens),
            cli.connect(&machine, &cli_tokens),
        );
        drop(from_app.expect("the app connects"));
        drop(from_cli.expect("the CLI connects"));
    }
    // A replay would have removed the pairing at the machine.
    assert_eq!(host.lifecycle.devices().unwrap().len(), 1);
    host.stop().await;
}

/// A connect code made on the machine pairs this computer with no request and
/// no accept step: full thread access, one use, and the phone challenge open
/// beside it survives (B9).
#[tokio::test]
async fn a_connect_code_pairs_once_without_an_accept_step() {
    let host = Host::start().await;
    let challenge = host.lifecycle.pair().await.expect("a phone challenge");
    let offer = host
        .lifecycle
        .machine_offer()
        .await
        .expect("a connect code");
    assert_eq!(offer.expires_in_secs, 600);
    let status = host.lifecycle.status().await.unwrap().unwrap();
    assert!(status.pairing_open, "the phone challenge is still open");
    assert!(status.machine_offer.unwrap().open.is_some());

    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    // A loopback gateway reports no routes, so the code carries none and the
    // address is given next to it, as `--address` does.
    let code = rustcode_client::connect_code::parse(offer.code.expose()).unwrap();
    let (paired, route) = connector
        .pair_with_code(&code, Some(&host.address()))
        .await
        .expect("the code pairs");
    assert_eq!(route.address, host.address());
    let welcome = paired.session.welcome().clone();
    assert_eq!(welcome.gateway_id, status.gateway_id);
    // The short code carries no fingerprint; the machine offered its own
    // and the secret went over TLS pinned to it.
    assert_eq!(welcome.tls_fingerprint, Some(host.tls_fingerprint()));
    drop(paired);

    // The device has full thread access: the owner created the code.
    let devices = host.lifecycle.devices().unwrap();
    let device = devices
        .iter()
        .find(|device| device.id == welcome.device_id)
        .expect("the device is recorded");
    assert!(device.acp, "a connect code grants ACP");
    let status = host.lifecycle.status().await.unwrap().unwrap();
    let offer_status = status.machine_offer.unwrap();
    assert!(offer_status.open.is_none(), "the code is spent");
    let ended = offer_status.last_ended.expect("it ended early");
    assert_eq!(ended.device_id.as_deref(), Some(welcome.device_id.as_str()));
    assert!(
        status.pairing_open,
        "the phone challenge survived the pairing"
    );

    // Single use: the same code, either form, is refused with what to do.
    let error = connector
        .pair_with_code(&code, Some(&host.address()))
        .await
        .expect_err("a used code is refused");
    assert!(
        format!("{error:#}").contains("expired, was already used"),
        "{error:#}"
    );
    let link = rustcode_client::connect_code::parse(offer.link.expose()).unwrap();
    assert!(
        connector
            .pair_with_code(&link, Some(&host.address()))
            .await
            .is_err()
    );
    drop(challenge);
    host.stop().await;
}

/// The long form names the gateway it was made on: another gateway on the
/// address gets nothing, and says who it is instead.
#[tokio::test]
async fn a_connect_link_is_not_redeemed_by_another_gateway() {
    let host = Host::start().await;
    let other = Host::start().await;
    let offer = host.lifecycle.machine_offer().await.unwrap();
    let link = rustcode_client::connect_code::parse(offer.link.expose()).unwrap();
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let error = connector
        .pair_with_code(&link, Some(&other.address()))
        .await
        .expect_err("another gateway is not the one the link names");
    // The link names the certificate as well as the gateway, so the other
    // gateway is refused at the TLS handshake, before `describe`.
    let message = format!("{error:#}");
    assert!(
        message.contains("the certificate the connect code names"),
        "{message}"
    );
    assert!(message.contains("nothing was sent"), "{message}");
    // The code is still open on its own machine: nothing was presented.
    let status = host.lifecycle.status().await.unwrap().unwrap();
    assert!(status.machine_offer.unwrap().open.is_some());
    other.stop().await;
    host.stop().await;
}

/// A saved address that another RustCode machine answers now: the token is
/// never sent there, the other machine records no refusal, and the result is
/// not "pair again" (B1, B2). The machine is remembered as one that proves
/// who it is, so an address that cannot is skipped from then on.
#[tokio::test]
async fn a_stranger_on_a_saved_address_gets_no_token_and_cannot_unpair() {
    let host = Host::start().await;
    let stranger = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (mut machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    MachineRegistry::load(config.path())
        .unwrap()
        .insert(machine.clone())
        .unwrap();

    // The real machine proves who it is, and the client remembers that.
    connector
        .connect(&machine, &tokens)
        .await
        .expect("connects");
    let saved = MachineRegistry::load(config.path()).unwrap();
    assert!(saved.get(&machine.host_id).unwrap().describes);
    machine.describes = true;

    // Its address now belongs to the stranger.
    machine.routes = vec![Route::new(stranger.address())];
    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("the stranger is not the machine");
    assert!(
        !rustcode_client::needs_new_pairing(&error),
        "a stranger's answer must not end the retries: {error:#}"
    );
    // The pairing pinned the real machine's certificate, so the stranger's
    // own fails the TLS handshake before a single frame.
    assert!(
        format!("{error:#}").contains("nothing was sent"),
        "{error:#}"
    );
    let seen = stranger.lifecycle.status().await.unwrap().unwrap();
    assert!(
        seen.refused_connections
            .iter()
            .all(|refused| refused.reason == RefusalReason::SecureConnection),
        "the stranger was sent nothing but a TLS hello: {:?}",
        seen.refused_connections
    );
    // The token is intact: the real machine still takes it.
    machine.routes = vec![Route::new(host.address())];
    connector
        .connect(&machine, &tokens)
        .await
        .expect("the pairing survived");
    stranger.stop().await;
    host.stop().await;
}

/// A machine paired with a token moves to this install's key on the next
/// connection (#3956): the token goes, the machine is marked as signing, and
/// every connection after that signs the socket's challenge instead.
#[tokio::test]
async fn the_token_gives_way_to_this_installs_key() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let ask = connector.ask(&host.address()).await.unwrap();
    let code = host.accept_connect_request().await;
    let approved = ask.wait(WAIT).await.unwrap().unwrap();
    let paired = approved.pair(&code).await.unwrap();
    let mut registry = MachineRegistry::load(config.path()).unwrap();
    let machine = machine_from_pairing(paired.session.welcome(), Route::new(host.address()), None);
    registry.insert(machine.clone()).unwrap();
    let tokens = TokenStore::in_file(config.path()).unwrap();
    tokens.set(&machine.host_id, &paired.secret).unwrap();
    let paired_secret = paired.secret.clone();
    drop(paired);
    assert!(!machine.signs);

    // The first connection presents the token with the key.
    let (session, _) = connector.connect(&machine, &tokens).await.unwrap();
    drop(session);
    let machine = MachineRegistry::load(config.path())
        .unwrap()
        .get(&machine.host_id)
        .cloned()
        .unwrap();
    assert!(machine.signs, "the machine took the key");
    assert!(
        tokens.signs(&machine.host_id).unwrap(),
        "the key marker replaced the token"
    );
    assert_ne!(
        tokens.get(&machine.host_id).unwrap(),
        Some(paired_secret.clone()),
        "the token is dropped once the key replaced it"
    );
    assert!(DeviceKey::load(&tokens).unwrap().is_some());

    // Later connections sign, with no token at all.
    let (session, _) = connector
        .connect(&machine, &tokens)
        .await
        .expect("the key signs in");
    assert_eq!(session.welcome().device_id, machine.device_id);
    drop(session);

    // A copy of the machine saved before the key was taken signs too: the
    // token store is what says so.
    let mut stale = machine.clone();
    stale.signs = false;
    let (session, _) = connector
        .connect(&stale, &tokens)
        .await
        .expect("a stale copy signs in");
    drop(session);

    // Another key is not this computer.
    tokens
        .remove(rustcode_client::device_key::KEY_SLOT)
        .unwrap();
    let other = DeviceKey::load_or_create(&tokens, WAIT).await.unwrap();
    assert!(other.public_key().len() == 43);
    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("a key the machine does not hold is refused");
    let message = format!("{error:#}");
    assert!(
        message.contains("unauthorized") || message.contains("refused"),
        "{message}"
    );
    host.stop().await;
}

/// Pairing pins the machine's own certificate (#2651): the request, the code
/// and the token travel over TLS, every sign-in after it does too, and the
/// machine reports the connection as its own TLS, encrypted on the LAN.
#[tokio::test]
async fn pairing_pins_the_certificate_and_every_sign_in_is_tls() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    let fingerprint = host.tls_fingerprint();
    assert_eq!(
        paired.session.welcome().tls_fingerprint.as_deref(),
        Some(fingerprint.as_str())
    );
    assert_eq!(
        machine.tls_fingerprint.as_deref(),
        Some(fingerprint.as_str())
    );
    drop(paired);

    let (session, _) = connector
        .connect(&machine, &tokens)
        .await
        .expect("the pinned machine signs in");
    assert_eq!(
        session.welcome().tls_fingerprint.as_deref(),
        Some(fingerprint.as_str())
    );
    let status = host.lifecycle.status().await.unwrap().unwrap();
    let routes: Vec<_> = status
        .connections
        .iter()
        .filter_map(|connection| connection.route.clone())
        .collect();
    assert!(!routes.is_empty(), "{status:?}");
    assert!(
        routes.iter().all(|route| route.tls && route.encrypted),
        "{routes:?}"
    );
    drop(session);
    host.stop().await;
}

/// A machine paired before the gateway had TLS learns the pin on its next
/// sign-in: the machine offers its fingerprint, the client dials again over
/// TLS before sending anything secret, and saves the pin once that sign-in
/// succeeds.
#[tokio::test]
async fn a_machine_paired_in_the_clear_is_pinned_on_its_next_sign_in() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (mut machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    machine.tls_fingerprint = None;
    let mut registry = MachineRegistry::load(config.path()).unwrap();
    registry.insert(machine.clone()).unwrap();
    // `insert` keeps a pin only from a pairing; this record has none.
    assert_eq!(
        MachineRegistry::load(config.path())
            .unwrap()
            .get(&machine.host_id)
            .unwrap()
            .tls_fingerprint,
        None
    );

    let (session, _) = connector
        .connect(&machine, &tokens)
        .await
        .expect("connects");
    assert_eq!(
        session.welcome().tls_fingerprint,
        Some(host.tls_fingerprint())
    );
    drop(session);
    let saved = MachineRegistry::load(config.path()).unwrap();
    assert_eq!(
        saved.get(&machine.host_id).unwrap().tls_fingerprint,
        Some(host.tls_fingerprint())
    );
    host.stop().await;
}

/// A certificate other than the pinned one, as after a reinstall or from an
/// impostor, is refused before anything is sent; the pairing survives it.
#[tokio::test]
async fn a_changed_certificate_is_refused_and_nothing_is_sent() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (mut machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    let real = machine.tls_fingerprint.clone();
    machine.tls_fingerprint = Some("00".repeat(32));

    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("another certificate is refused");
    let message = format!("{error:#}");
    assert!(
        message.contains("certificate saved for this machine"),
        "{message}"
    );
    assert!(message.contains("nothing was sent"), "{message}");
    // The device's own handshake failure is what the owner sees.
    let status = host.lifecycle.status().await.unwrap().unwrap();
    assert!(
        status
            .refused_connections
            .iter()
            .all(|refused| refused.reason == RefusalReason::SecureConnection),
        "{:?}",
        status.refused_connections
    );

    machine.tls_fingerprint = real;
    connector
        .connect(&machine, &tokens)
        .await
        .expect("the pairing survived");
    host.stop().await;
}

/// The downgrade a pin exists to refuse: a pinned machine's address that
/// answers plain WebSocket, as a gateway without TLS or a spoofer on the LAN
/// would, gets a TLS hello and nothing else, never a plain `describe`.
#[tokio::test]
async fn a_pinned_machine_is_never_dialled_in_the_clear() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (seen_tx, seen_rx) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        // A plain WebSocket server cannot read a ClientHello as an upgrade.
        let upgraded = tokio_tungstenite::accept_async(stream).await;
        let _ = seen_tx.send(upgraded.is_ok());
        // A second dial would be the fallback; there must not be one.
        let again = tokio::time::timeout(Duration::from_secs(2), listener.accept()).await;
        assert!(
            again.is_err(),
            "the client dialled again after the pin failed"
        );
    });

    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let mut machine = Machine::new(
        "gw-pinned-00112233",
        "Studio",
        "macos",
        "0011223344556677",
        Route::new(addr.to_string()),
        chrono::Utc::now(),
    );
    machine.describes = true;
    machine.tls_fingerprint = Some("ab".repeat(32));
    let tokens = TokenStore::in_file(config.path()).unwrap();
    tokens
        .set(&machine.host_id, &Secret::new("a-device-token"))
        .unwrap();

    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("a plain answer is refused");
    assert!(
        format!("{error:#}").contains("nothing was sent"),
        "{error:#}"
    );
    assert!(
        !rustcode_client::needs_new_pairing(&error),
        "a downgrade is not the machine refusing the pairing: {error:#}"
    );
    assert!(
        !tokio::time::timeout(WAIT, seen_rx).await.unwrap().unwrap(),
        "the plain server completed a WebSocket upgrade"
    );
    tokio::time::timeout(WAIT, server)
        .await
        .unwrap()
        .expect("the client never fell back to plain");
}

/// Removing a machine ends this computer's pairing there: the machine
/// forgets the device record, and its token no longer signs in (#4391).
#[tokio::test]
async fn removing_a_machine_ends_this_computers_pairing_there() {
    let host = Host::start().await;
    let config = tempfile::tempdir_in("/tmp").unwrap();
    let connector = Connector::new(config.path(), ClientKind::Desktop).unwrap();
    let (machine, tokens, paired) = pair(&host, &connector, config.path()).await;
    drop(paired);
    assert_eq!(
        rustcode_client::unpair_machine(
            &connector,
            &machine,
            &tokens,
            rustcode_client::UNPAIR_TIMEOUT
        )
        .await,
        rustcode_client::Unpaired::Ended
    );
    let error = connector
        .connect(&machine, &tokens)
        .await
        .expect_err("the pairing is over");
    assert!(rustcode_client::needs_new_pairing(&error), "{error:#}");
    assert_eq!(
        rustcode_client::unpair_machine(
            &connector,
            &machine,
            &tokens,
            rustcode_client::UNPAIR_TIMEOUT
        )
        .await,
        rustcode_client::Unpaired::AlreadyEnded
    );
}

#[tokio::test]
async fn paired_mesh_uses_the_targets_pin_and_key_after_losing_an_entry() {
    use rustcode::remote_gateway::access::Access as PeerAccess;
    use rustcode_client::machine::mesh::{prefer_peer, preferred_peer};

    async fn save(dir: &Path, host: &Host) -> Machine {
        let connector = Connector::new(dir, ClientKind::Desktop).unwrap();
        let (machine, tokens, paired) = pair(host, &connector, dir).await;
        drop(paired);
        MachineRegistry::load(dir)
            .unwrap()
            .insert(machine.clone())
            .unwrap();
        drop(connector.connect(&machine, &tokens).await.unwrap());
        let signed = MachineRegistry::load(dir)
            .unwrap()
            .get(&machine.host_id)
            .unwrap()
            .clone();
        assert!(signed.signs);
        signed
    }

    let dir = tempfile::tempdir().unwrap();
    let config = dir.path();
    let target = Host::start().await;
    let first = Host::start().await;
    let second = Host::start().await;
    let mut machine = save(config, &target).await;
    let a = save(config, &first).await;
    let b = save(config, &second).await;
    save(first.config_dir(), &target).await;
    save(second.config_dir(), &target).await;

    let tokens = TokenStore::in_file(config).unwrap();
    let connector = Connector::new(config, ClientKind::Desktop).unwrap();
    let unavailable = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    machine.routes = vec![Route::new(unavailable.local_addr().unwrap().to_string())];
    drop(unavailable);
    for _ in 0..2 {
        prefer_peer(config, Some(&a.host_id)).unwrap();
        assert_eq!(preferred_peer(config).as_ref(), Some(&a.host_id));
    }
    let old = Host::start().await;
    let legacy = Connector::new(config, ClientKind::Desktop)
        .unwrap()
        .without_key();
    let (old_machine, old_tokens, paired) = pair(&old, &legacy, config).await;
    drop(paired);
    let direct = legacy
        .connect_raced(&old_machine, &old_tokens)
        .await
        .unwrap();
    assert_eq!(direct.route.address, old.address());
    assert!(!old_tokens.signs(&old_machine.host_id).unwrap());
    drop(direct);
    old.stop().await;
    let via = connector.connect_raced(&machine, &tokens).await.unwrap();
    assert!(via.route.address.contains(&a.host_id));
    assert_eq!(via.session.welcome().device_id, machine.device_id);
    assert_eq!(
        via.session.welcome().tls_fingerprint,
        machine.tls_fingerprint
    );
    first.stop().await;
    drop(via);
    let fallback = connector.connect_raced(&machine, &tokens).await.unwrap();
    assert!(fallback.route.address.contains(&b.host_id));
    assert_eq!(fallback.session.welcome().gateway_id, machine.host_id);
    #[cfg(unix)]
    {
        let server = acp_stub(target.config_dir()).await;
        let mut channel = fallback.session.acp().await.unwrap();
        let reply = channel
            .request(1, "initialize", serde_json::json!({"protocolVersion": 1}))
            .await
            .unwrap();
        assert_eq!(reply["result"]["protocolVersion"], 1);
        drop(channel);
        tokio::time::timeout(WAIT, server).await.unwrap().unwrap();
    }
    #[cfg(not(unix))]
    drop(fallback);
    prefer_peer(config, None).unwrap();
    assert!(preferred_peer(config).is_none());
    second
        .lifecycle
        .set_access(&b.device_id, PeerAccess::Read)
        .await
        .unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    second
        .lifecycle
        .set_access(&b.device_id, PeerAccess::Full)
        .await
        .unwrap();
    let mut stale = machine.clone();
    stale.tls_fingerprint = b.tls_fingerprint.clone();
    assert!(connector.connect(&stale, &tokens).await.is_err());
    target.lifecycle.revoke(&machine.device_id).await.unwrap();
    assert!(connector.connect(&machine, &tokens).await.is_err());
    second.stop().await;
    target.stop().await;
}
