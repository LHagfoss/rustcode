use std::sync::Arc;

use agent_client_protocol::schema::v1::{RequestPermissionRequest, SessionUpdate};
use serde_json::json;

use crate::remote::{
    ReceiptState, RemoteOperation, RemoteRequest, RemoteResult, RemoteSessionInfo,
    SessionRegistration,
};
use crate::remote_gateway::address::ConnectionPath;
use crate::remote_gateway::control::{ConnectionSummary, DeviceSummary};

use super::host::{connection_routes_json, device_json, devices_json};
use super::*;

#[tokio::test]
async fn dropping_a_bridged_permission_removes_only_its_registration() {
    use crate::controller::{ApprovalChoice, QuestionPrompt};
    use crate::harness::session::{ClientSink, PermissionFuture};
    use agent_client_protocol::schema::v1::{
        PermissionOption, PermissionOptionKind, RequestPermissionOutcome, ToolCallUpdate,
        ToolCallUpdateFields,
    };

    struct NeverAnswers;
    impl ClientSink for NeverAnswers {
        fn update(&self, _update: SessionUpdate) {}
        fn request_permission(&self, _request: RequestPermissionRequest) -> PermissionFuture {
            Box::pin(std::future::pending())
        }
    }

    let mirror = Arc::new(crate::remote::harness::HarnessMirror::new(
        "bridge-drop".to_owned(),
        "codex".to_owned(),
        std::env::temp_dir(),
        "model".to_owned(),
        "A thread".to_owned(),
        Vec::new(),
        true,
    ));
    let question = || {
        crate::acp::questions::question_permission_request(
            "bridge-drop",
            "q1",
            &QuestionPrompt {
                header: "Scope".to_owned(),
                text: "Which?".to_owned(),
                options: vec!["A".to_owned(), "B".to_owned()],
                descriptions: vec![String::new(), String::new()],
                multiple: false,
            },
        )
    };
    let approval = || {
        RequestPermissionRequest::new(
            "bridge-drop",
            ToolCallUpdate::new("call-1", ToolCallUpdateFields::new().title("Edit")),
            vec![PermissionOption::new(
                "allow",
                "Allow",
                PermissionOptionKind::AllowOnce,
            )],
        )
    };
    let bridge = |request| {
        super::sink::bridge_permission(Some(Arc::clone(&mirror)), Arc::new(NeverAnswers), request)
    };

    let unpolled = bridge(question());
    drop(unpolled);
    assert!(
        mirror
            .cancel_question("harness-question-question:q1")
            .is_err()
    );

    let mut polled = bridge(approval());
    std::future::poll_fn(|cx| {
        assert!(std::future::Future::poll(polled.as_mut(), cx).is_pending());
        std::task::Poll::Ready(())
    })
    .await;
    drop(polled);
    assert!(mirror.pending_approval_ids().is_empty());

    let old = bridge(question());
    let replacement = bridge(question());
    drop(old);
    mirror
        .cancel_question("harness-question-question:q1")
        .expect("replacement stays pending");
    assert_eq!(
        replacement.await.outcome,
        RequestPermissionOutcome::Cancelled
    );

    let old = bridge(approval());
    let replacement = bridge(approval());
    drop(old);
    mirror
        .resolve_approval("harness-approval-call-1", ApprovalChoice::Approve)
        .expect("replacement stays pending");
    assert!(matches!(
        replacement.await.outcome,
        RequestPermissionOutcome::Selected(_)
    ));
}

/// Every thread on an external harness talks to its clients through
/// [`RemoteManager::wrap_sink`]: what the harness reports outside a prompt
/// (a background command it waits on, a turn it woke for) must come out
/// the other side, or the app shows the thread idle while it waits (#3913).
#[test]
fn the_wrapped_sink_passes_on_background_activity() {
    use crate::harness::background::Activity;
    use crate::harness::session::{ClientSink, PermissionFuture};

    #[derive(Default)]
    struct Recorder(std::sync::Mutex<Vec<Activity>>);

    impl ClientSink for Recorder {
        fn update(&self, _update: SessionUpdate) {}

        fn request_permission(&self, _request: RequestPermissionRequest) -> PermissionFuture {
            unreachable!("no permission is asked")
        }

        fn activity(&self, activity: Activity) {
            self.0.lock().unwrap().push(activity);
        }
    }

    let inner = Arc::new(Recorder::default());
    let sink = RemoteManager::default().wrap_sink(inner.clone(), "a-thread");
    sink.activity(Activity {
        state: "waiting",
        background: 1,
    });
    sink.activity(Activity {
        state: "idle",
        background: 0,
    });
    assert_eq!(
        *inner.0.lock().unwrap(),
        vec![
            Activity {
                state: "waiting",
                background: 1,
            },
            Activity {
                state: "idle",
                background: 0,
            },
        ]
    );
}

#[test]
fn paired_devices_reach_the_apps_with_kind_platform_and_last_seen() {
    use crate::remote_gateway::devices::{DeviceKind, Devices};
    let summary = DeviceSummary {
        id: "0011223344556677".into(),
        name: "Lars's PC".into(),
        last_seen_at: Some("2026-11-08T09:30:00Z".parse().unwrap()),
        kind: DeviceKind::Desktop,
        platform: "windows".into(),
        host_id: Some("host-0123456789abcdef".into()),
        signs_with_key: false,
        access: None,
        idle_expired: false,
    };
    assert_eq!(
        device_json(&summary, Some(true)),
        json!({
            "id": "0011223344556677",
            "name": "Lars's PC",
            "kind": "desktop",
            "platform": "windows",
            "hostId": "host-0123456789abcdef",
            "lastSeenAt": "2026-11-08T09:30:00Z",
            "connected": true,
            "signsInWithKey": false,
        })
    );
    // A record from before devices said what they are reads as a phone.
    let old: Devices = serde_json::from_str(
        r#"{"version":1,"devices":[{"id":"aa","name":"iPhone","token_sha256":"00","paired_at":"2026-10-01T10:00:00Z"}]}"#,
    )
    .unwrap();
    let value = device_json(&DeviceSummary::from(&old.list()[0]), None);
    assert_eq!(value["kind"], "phone");
    assert_eq!(value["platform"], "unknown");
    assert!(value["lastSeenAt"].is_null() && value["connected"].is_null());
    assert!(value.get("token_sha256").is_none());
}

#[test]
fn a_connected_device_reports_the_network_it_arrived_over() {
    use crate::remote_gateway::address::{ConnectionPath, ConnectionRoute, OverlayProvider};
    let route = |path, provider, encrypted| ConnectionRoute {
        path,
        provider,
        local_address: "100.90.16.237:17879".into(),
        encrypted,
        tls: false,
    };
    let connections = vec![
        ConnectionSummary {
            device_id: "aa".into(),
            device_name: "phone".into(),
            route: Some(route(
                ConnectionPath::Overlay,
                Some(OverlayProvider::Netbird),
                true,
            )),
        },
        ConnectionSummary {
            device_id: "bb".into(),
            device_name: "pc".into(),
            route: Some(route(ConnectionPath::Lan, None, false)),
        },
        ConnectionSummary {
            device_id: "cc".into(),
            device_name: "old".into(),
            route: None,
        },
    ];
    assert_eq!(
        connection_routes_json(&connections, "aa"),
        vec![json!({
            "path": "overlay",
            "provider": "netbird",
            "localAddress": "100.90.16.237:17879",
            "tls": false,
            "encrypted": true,
        })]
    );
    assert_eq!(
        connection_routes_json(&connections, "bb")[0]["encrypted"],
        false
    );
    // The gateway's own TLS encrypts on the LAN too.
    let mut tls = route(ConnectionPath::Lan, None, false);
    tls.set_tls();
    let over_tls = [ConnectionSummary {
        device_id: "dd".into(),
        device_name: "laptop".into(),
        route: Some(tls),
    }];
    let listed = connection_routes_json(&over_tls, "dd");
    assert_eq!(
        (&listed[0]["encrypted"], &listed[0]["tls"]),
        (&json!(true), &json!(true))
    );
    assert!(connection_routes_json(&connections, "cc").is_empty());
    assert!(connection_routes_json(&connections, "missing").is_empty());
}

fn device(id: &str) -> DeviceSummary {
    DeviceSummary {
        id: id.into(),
        name: format!("device {id}"),
        last_seen_at: None,
        kind: Default::default(),
        platform: "ios".into(),
        host_id: None,
        signs_with_key: false,
        access: None,
        idle_expired: false,
    }
}

fn connection(id: &str, path: ConnectionPath, address: &str) -> ConnectionSummary {
    use crate::remote_gateway::address::ConnectionRoute;
    ConnectionSummary {
        device_id: id.into(),
        device_name: format!("device {id}"),
        route: Some(ConnectionRoute {
            path,
            provider: None,
            local_address: address.into(),
            encrypted: path == ConnectionPath::Overlay,
            tls: false,
        }),
    }
}

#[test]
fn a_device_that_moves_from_the_overlay_to_the_lan_is_never_reported_encrypted() {
    let devices = [device("aa")];
    let on_overlay = [connection(
        "aa",
        ConnectionPath::Overlay,
        "100.90.16.237:17879",
    )];
    let listed = devices_json(&devices, Some(&on_overlay));
    assert_eq!(listed[0]["routes"][0]["path"], "overlay");
    assert_eq!(listed[0]["routes"][0]["encrypted"], true);

    // It reconnects on the LAN: the label follows, and nothing of the
    // earlier tunnel carries over.
    let on_lan = [connection("aa", ConnectionPath::Lan, "192.168.1.20:17879")];
    let listed = devices_json(&devices, Some(&on_lan));
    assert_eq!(listed[0]["routes"].as_array().map(Vec::len), Some(1));
    assert_eq!(listed[0]["routes"][0]["path"], "lan");
    assert_eq!(listed[0]["routes"][0]["encrypted"], false);
}

#[test]
fn a_revoked_device_is_not_listed_as_connected() {
    // The gateway still holds a connection for `bb`, but it is no longer
    // paired, so it is not among the devices.
    let connections = [
        connection("aa", ConnectionPath::Lan, "192.168.1.20:17879"),
        connection("bb", ConnectionPath::Overlay, "100.90.16.237:17879"),
    ];
    let listed = devices_json(&[device("aa")], Some(&connections));
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["id"], "aa");

    // A paired device with no open connection is not connected either.
    let listed = devices_json(&[device("aa"), device("cc")], Some(&connections));
    assert_eq!(listed[1]["connected"], false);
    assert!(listed[1].get("routes").is_none());

    // Nor is any device when the gateway did not answer.
    let listed = devices_json(&[device("aa")], None);
    assert_eq!(listed[0]["connected"], false);
}

#[test]
fn an_address_nothing_is_known_about_is_never_reported_encrypted() {
    // A frame that claims `encrypted` for a path that is not a tunnel is
    // still reported as plain.
    let mut other = connection("aa", ConnectionPath::Other, "10.9.9.9:17879");
    if let Some(route) = other.route.as_mut() {
        route.encrypted = true;
    }
    let mut lan = connection("bb", ConnectionPath::Lan, "192.168.1.20:17879");
    if let Some(route) = lan.route.as_mut() {
        route.encrypted = true;
    }
    let connections = [other, lan];
    assert_eq!(
        connection_routes_json(&connections, "aa")[0]["encrypted"],
        false
    );
    assert_eq!(
        connection_routes_json(&connections, "bb")[0]["encrypted"],
        false
    );
}

#[test]
fn requests_use_the_camel_case_acp_wire_shape() {
    let start: super::RemoteStartRequest = serde_json::from_value(serde_json::json!({
        "sessionId": "session-1",
        "pair": true,
    }))
    .unwrap();
    assert_eq!(start.session_id, "session-1");
    assert!(start.pair);
    let status: super::RemoteStatusRequest =
        serde_json::from_value(serde_json::json!({"sessionId": "session-1"})).unwrap();
    assert_eq!(status.session_id, "session-1");
}

/// Settings › Remote access asks without naming a thread: the machine's
/// own switch, the gateway and the paired devices.
#[test]
fn a_status_request_may_name_no_thread() {
    let host: super::RemoteStatusRequest = serde_json::from_value(serde_json::json!({})).unwrap();
    assert_eq!(host.session_id, "");
    let start: super::RemoteStartRequest = serde_json::from_value(serde_json::json!({})).unwrap();
    assert_eq!(start.session_id, "");
    assert!(!start.pair);
    let stop: super::RemoteStopRequest = serde_json::from_value(serde_json::json!({})).unwrap();
    assert_eq!(stop.session_id, "");
    let answer: super::RemoteAnswerRequest =
        serde_json::from_value(serde_json::json!({"id": "5be1c4a07d2e9f63", "accept": true}))
            .unwrap();
    assert_eq!(
        (answer.id.as_str(), answer.accept),
        ("5be1c4a07d2e9f63", true)
    );
    let revoke: super::RemoteRevokeRequest =
        serde_json::from_value(serde_json::json!({"deviceId": "0011223344556677"})).unwrap();
    assert_eq!(revoke.device_id, "0011223344556677");
}

#[cfg(unix)]
#[tokio::test]
async fn the_host_status_names_the_switch_and_the_devices() {
    let value = super::host::host_status().await;
    assert_eq!(value["available"], true);
    assert!(value["enabled"].is_boolean());
    assert_eq!(value["shared"], false);
    assert!(value["devices"].is_array());
    assert!(value["connectRequests"].is_array());
    assert!(value["endedConnectRequests"].is_array());
    assert!(value["refusedConnections"].is_array());
}

/// A prompt a device sends on a thread that runs on an external harness
/// reaches the harness, and the mirror a device reads grows with it.
#[cfg(unix)]
#[tokio::test]
async fn a_prompt_from_a_device_runs_on_the_harness_and_shows_in_the_mirror() {
    use super::harness::{HarnessShare, harness_mutation};
    use crate::harness::acp_child::tests::start_thread;
    use crate::remote::{ProjectionLimits, PromptDisposition};
    // A session id of this test's own: the turn status is process-wide,
    // and tests run beside this one.
    let session_id = "remote-device-prompt";
    let (thread, _seen) = start_thread(
        "fake-acp-prompt",
        session_id,
        Default::default(),
        Some("allow"),
        Default::default(),
    )
    .await;
    let mirror = Arc::new(crate::remote::harness::HarnessMirror::new(
        session_id.to_owned(),
        "fake-acp".to_owned(),
        thread.session.cwd.clone(),
        "sonnet".to_owned(),
        "A thread".to_owned(),
        Vec::new(),
        true,
    ));
    // What the tee sink does in the app: every update the harness sends
    // is what a device sees.
    let mut updates = thread.updates;
    let sink_mirror = Arc::clone(&mirror);
    tokio::spawn(async move {
        while let Some(update) = updates.recv().await {
            sink_mirror.observe(&update);
        }
    });
    let share = Arc::new(HarnessShare {
        session_id: session_id.to_owned(),
        external: Arc::clone(&thread.session),
        mirror: Arc::clone(&mirror),
        clients: None,
    });
    let registration = SessionRegistration {
        session_id: session_id.to_owned(),
        registration_epoch: 1,
    };
    let request = RemoteRequest {
        authenticated_device_id: None,
        protocol_version: crate::remote::REMOTE_PROTOCOL_VERSION,
        request_id: "r1".to_owned(),
        session_id: Some(session_id.to_owned()),
        registration_epoch: Some(1),
        operation: RemoteOperation::SubmitPrompt {
            prompt: "write notes".to_owned(),
        },
    };
    let mut invalid = request.clone();
    invalid.operation = RemoteOperation::SubmitPrompt {
        prompt: "![image](file:///unowned.png)".into(),
    };
    assert!(
        harness_mutation(&share, &registration, &invalid)
            .await
            .is_err()
    );
    let applied = harness_mutation(&share, &registration, &request)
        .await
        .expect("the device's prompt is accepted");
    assert!(matches!(
        applied,
        RemoteResult::PromptAccepted {
            disposition: PromptDisposition::Started
        }
    ));
    // What the share loop does every pass: follow the turn, then publish.
    let mut texts = Vec::new();
    for _ in 0..400 {
        mirror.sync_turn(crate::threads::status::is_active(session_id));
        let snapshot = mirror.snapshot(&registration, 1, &ProjectionLimits::default());
        texts = snapshot
            .transcript
            .iter()
            .map(|message| (message.role.clone(), message.content.text.clone()))
            .collect();
        if texts
            .iter()
            .any(|(role, text)| role == "assistant" && text.contains("Wrote it."))
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    mirror.sync_turn(false);
    assert!(
        texts
            .iter()
            .any(|(role, text)| role == "user" && text == "write notes"),
        "the device's prompt is in the shared transcript: {texts:?}"
    );
    assert!(
        texts
            .iter()
            .any(|(role, text)| role == "assistant" && text.contains("Wrote it.")),
        "the harness's reply is in the shared transcript: {texts:?}"
    );
}

/// A question a device answers while the app still shows its card.
/// A shared thread on an external harness registers under its own id, and
/// switching remote access off ends the share.
/// A share connected to a gateway this test holds: it keeps both ends so
/// it can read the registration and answer requests itself.
struct TestGateway {
    slot: Arc<std::sync::Mutex<Option<crate::remote::owner::GatewayLink>>>,
}

impl crate::remote::owner::OwnerConnector for TestGateway {
    fn connect(
        &mut self,
        _registration: &SessionRegistration,
    ) -> Result<crate::remote::owner::OwnerLink, crate::remote::owner::OwnerLinkError> {
        let (owner, gateway) = crate::remote::owner::owner_link_pair(16, 16);
        if let Ok(mut slot) = self.slot.lock() {
            *slot = Some(gateway);
        }
        Ok(owner)
    }
}

fn registered_thread(session_id: &str) -> RemoteSessionInfo {
    RemoteSessionInfo {
        session_id: session_id.to_owned(),
        registration_epoch: 3,
        title: String::new(),
        workspace: Some("/tmp/project".to_owned()),
        model: "sonnet".to_owned(),
        harness: Some("claude-code".to_owned()),
        turn_count: Some(0),
        last_active_at: None,
        parent: None,
        activity: crate::remote::SessionActivity::Idle,
        attention: crate::remote::RemoteAttention {
            approval: false,
            question: false,
        },
        health: crate::remote::OwnerHealth::Live,
    }
}

/// Share `test-thread` with the gateway `gateway` hands back, and start a
/// thread on request.
async fn hosted_share(manager: &super::RemoteManager) {
    manager.set_thread_host(|ask| {
        Box::pin(async move {
            assert_eq!(ask.path.as_deref(), Some("/tmp/project"));
            Ok(registered_thread(match ask.harness.as_deref() {
                Some("claude-code") => "thread-new",
                _ => "thread-other",
            }))
        })
    });
    let harness = crate::harness::session::test_support::harness(
        "fake-acp",
        crate::harness::HarnessKind::Acp,
    );
    let thread = crate::harness::session::test_support::thread(&harness, None);
    manager
        .start_harness(
            "test-thread".to_owned(),
            Arc::clone(&thread.session),
            None,
            false,
        )
        .await
        .expect("the thread shares itself");
}

fn create_request(request_id: &str, harness: &str) -> RemoteRequest {
    RemoteRequest {
        authenticated_device_id: None,
        protocol_version: crate::remote::REMOTE_PROTOCOL_VERSION,
        request_id: request_id.to_owned(),
        session_id: None,
        registration_epoch: None,
        operation: RemoteOperation::CreateSession {
            path: Some("/tmp/project".to_owned()),
            harness: Some(harness.to_owned()),
            model: None,
            effort: None,
        },
    }
}

#[tokio::test]
async fn a_share_that_hosts_threads_advertises_it_and_answers_the_create() {
    use crate::remote::owner::OwnerMessage;

    let slot = Arc::new(std::sync::Mutex::new(None));
    let for_connector = Arc::clone(&slot);
    let manager = super::RemoteManager::with_connector(move || {
        Box::new(TestGateway {
            slot: Arc::clone(&for_connector),
        })
    });
    hosted_share(&manager).await;
    let mut gateway = slot.lock().unwrap().take().expect("a gateway connection");
    let registered = gateway.messages.try_recv().expect("a registration");
    let OwnerMessage::Register { snapshot, .. } = registered else {
        panic!("the first message is the registration");
    };
    assert!(
        snapshot
            .capabilities
            .iter()
            .any(|capability| capability == crate::remote::session_capability::HOST_THREADS),
        "{:?}",
        snapshot.capabilities
    );

    // The gateway forwards a device's `create_session`; the share answers
    // with the row the app's new thread has.
    let (reply, response) = crate::remote::owner::OwnerReply::channel();
    gateway
        .commands
        .send(crate::remote::owner::OwnerCommand::Request {
            request: create_request("create-1", "claude-code"),
            reply,
        })
        .await
        .expect("the share takes the request");
    let response = tokio::time::timeout(std::time::Duration::from_secs(5), response)
        .await
        .expect("the share answers")
        .expect("the reply handle is not dropped");
    assert_eq!(response.receipt, Some(ReceiptState::Applied));
    match response.result {
        RemoteResult::SessionCreated { session } => {
            assert_eq!(session.session_id, "thread-new");
            assert_eq!(session.harness.as_deref(), Some("claude-code"));
        }
        other => panic!("a thread was created: {other:?}"),
    }
}

#[tokio::test]
async fn a_share_without_a_thread_host_neither_advertises_nor_answers_it() {
    use crate::remote::owner::{
        GatewayLink, OwnerConnector, OwnerLink, OwnerLinkError, OwnerMessage,
    };

    struct QuietGateway;
    impl OwnerConnector for QuietGateway {
        fn connect(
            &mut self,
            _registration: &SessionRegistration,
        ) -> Result<OwnerLink, OwnerLinkError> {
            let (owner, gateway) = crate::remote::owner::owner_link_pair(16, 16);
            tokio::spawn(async move {
                let GatewayLink {
                    mut messages,
                    commands,
                } = gateway;
                let register = messages.recv().await.expect("a registration");
                assert!(matches!(&register, OwnerMessage::Register { snapshot, .. }
                        if !snapshot.capabilities.iter().any(|capability| capability
                            == crate::remote::session_capability::HOST_THREADS)));
                drop(commands);
            });
            Ok(owner)
        }
    }

    let manager = super::RemoteManager::with_connector(|| Box::new(QuietGateway));
    assert!(!manager.can_host_threads());
    let harness = crate::harness::session::test_support::harness(
        "fake-acp",
        crate::harness::HarnessKind::Acp,
    );
    let thread = crate::harness::session::test_support::thread(&harness, None);
    manager
        .start_harness(
            "test-thread".to_owned(),
            Arc::clone(&thread.session),
            None,
            false,
        )
        .await
        .expect("the thread shares itself");
    manager
        .unshare_all(crate::remote::SessionCloseReason::SharingDisabled)
        .await;
}

#[tokio::test]
async fn a_harness_share_registers_and_unshares() {
    use crate::remote::owner::{GatewayLink, OwnerConnector, OwnerLink, OwnerLinkError};

    struct MemoryGateway;
    impl OwnerConnector for MemoryGateway {
        fn connect(
            &mut self,
            _registration: &SessionRegistration,
        ) -> Result<OwnerLink, OwnerLinkError> {
            let (owner, gateway) = crate::remote::owner::owner_link_pair(16, 16);
            // A gateway that answers every command: what a share needs to
            // stay registered.
            tokio::spawn(async move {
                let GatewayLink {
                    mut messages,
                    commands,
                } = gateway;
                while let Some(message) = messages.recv().await {
                    if matches!(
                        message,
                        crate::remote::owner::OwnerMessage::Unregister { .. }
                    ) {
                        break;
                    }
                }
                drop(commands);
            });
            Ok(owner)
        }
    }

    let manager = super::RemoteManager::with_connector(|| Box::new(MemoryGateway));
    let harness = crate::harness::session::test_support::harness(
        "fake-acp",
        crate::harness::HarnessKind::Acp,
    );
    let thread = crate::harness::session::test_support::thread(&harness, None);
    manager
        .start_harness(
            "test-thread".to_owned(),
            Arc::clone(&thread.session),
            None,
            false,
        )
        .await
        .expect("the thread shares itself");
    assert!(manager.is_shared("test-thread"));
    assert!(manager.mirror("test-thread").is_some());

    manager
        .unshare_all(crate::remote::SessionCloseReason::SharingDisabled)
        .await;
    assert!(!manager.is_shared("test-thread"), "remote access is off");
}

/// Two harness requests wait at once: answering one leaves the other on
/// screen, and each `bridge_permission` future gets its own answer.
#[cfg(unix)]
#[tokio::test]
async fn two_bridged_permissions_are_answered_independently() {
    use crate::harness::session::{ClientSink, PermissionFuture};
    use agent_client_protocol::schema::v1::{
        PermissionOption, PermissionOptionKind, RequestPermissionOutcome, ToolCallUpdate,
        ToolCallUpdateFields,
    };

    struct NeverAnswers;
    impl ClientSink for NeverAnswers {
        fn update(&self, _update: SessionUpdate) {}
        fn request_permission(&self, _request: RequestPermissionRequest) -> PermissionFuture {
            Box::pin(std::future::pending())
        }
    }

    let mirror = Arc::new(crate::remote::harness::HarnessMirror::new(
        "session-1".to_owned(),
        "claude-code".to_owned(),
        std::env::temp_dir(),
        "opus".to_owned(),
        "A thread".to_owned(),
        Vec::new(),
        true,
    ));
    let ask = |id: &'static str| {
        RequestPermissionRequest::new(
            "session-1",
            ToolCallUpdate::new(id, ToolCallUpdateFields::new().title("Edit a file")),
            vec![
                PermissionOption::new("allow", "Allow", PermissionOptionKind::AllowOnce),
                PermissionOption::new("deny", "Deny", PermissionOptionKind::RejectOnce),
            ],
        )
    };
    let mut first = Box::pin(super::sink::bridge_permission(
        Some(Arc::clone(&mirror)),
        Arc::new(NeverAnswers),
        ask("call-1"),
    ));
    let mut second = Box::pin(super::sink::bridge_permission(
        Some(Arc::clone(&mirror)),
        Arc::new(NeverAnswers),
        ask("call-2"),
    ));
    assert_eq!(mirror.pending_approval_ids().len(), 2);

    // A device denies the second; the first keeps waiting.
    mirror
        .resolve_approval(
            "harness-approval-call-2",
            crate::controller::ApprovalChoice::Deny,
        )
        .expect("the second batch resolves");
    let answered = tokio::time::timeout(std::time::Duration::from_secs(1), &mut second)
        .await
        .expect("the second request answers");
    assert!(matches!(
        answered.outcome,
        RequestPermissionOutcome::Selected(selected) if selected.option_id.0.as_ref() == "deny"
    ));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(50), &mut first)
            .await
            .is_err(),
        "the first request is still waiting, not cancelled"
    );

    mirror
        .resolve_approval(
            "harness-approval-call-1",
            crate::controller::ApprovalChoice::Approve,
        )
        .expect("the first batch resolves");
    let answered = tokio::time::timeout(std::time::Duration::from_secs(1), &mut first)
        .await
        .expect("the first request answers");
    assert!(matches!(
        answered.outcome,
        RequestPermissionOutcome::Selected(selected) if selected.option_id.0.as_ref() == "allow"
    ));
}

/// A share the gateway turned down says why, and auto-share leaves that
/// thread alone for a while instead of retrying it every pass.
#[cfg(unix)]
#[tokio::test]
async fn a_refused_share_reports_its_reason() {
    use crate::remote::owner::{
        GatewayLink, OwnerCommand, OwnerConnector, OwnerLink, OwnerLinkError,
    };

    struct RefusingGateway;
    impl OwnerConnector for RefusingGateway {
        fn connect(
            &mut self,
            _registration: &SessionRegistration,
        ) -> Result<OwnerLink, OwnerLinkError> {
            let (owner, gateway) = crate::remote::owner::owner_link_pair(8, 8);
            tokio::spawn(async move {
                let GatewayLink {
                    mut messages,
                    commands,
                } = gateway;
                // The registration arrives, then the hub turns it down:
                // the host already shares as many threads as it takes.
                let _ = messages.recv().await;
                let _ = commands
                    .send(OwnerCommand::Closed {
                        reason: "the host already shares 32 sessions".to_owned(),
                    })
                    .await;
            });
            Ok(owner)
        }
    }

    let manager = super::RemoteManager::with_connector(|| Box::new(RefusingGateway));
    let harness = crate::harness::session::test_support::harness(
        "fake-acp",
        crate::harness::HarnessKind::Acp,
    );
    let thread = crate::harness::session::test_support::thread(&harness, None);
    manager
        .start_harness(
            "test-thread".to_owned(),
            Arc::clone(&thread.session),
            None,
            false,
        )
        .await
        .expect("the share registers");
    for _ in 0..200 {
        if !manager.is_shared("test-thread") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(!manager.is_shared("test-thread"), "the share ended");
    let status = manager.status("test-thread").await;
    assert_eq!(status["shared"], false);
    assert_eq!(status["notShared"], "the host already shares 32 sessions");
    assert_eq!(manager.refused_count(), 1);
}

/// A device answers an approval while the app still shows its card: the
/// harness hears the device's answer and the turn finishes.
#[cfg(unix)]
#[tokio::test]
async fn a_device_answer_resolves_the_harness_permission_request() {
    use crate::harness::acp_child::tests::{Fake, start_shared};
    use crate::harness::session::{ClientSink, PermissionFuture};
    use crate::remote::ProjectionLimits;
    use agent_client_protocol::schema::v1::{ContentBlock, TextContent};

    struct Tee {
        inner: Arc<dyn ClientSink>,
        mirror: Arc<crate::remote::harness::HarnessMirror>,
    }

    impl ClientSink for Tee {
        fn update(&self, update: SessionUpdate) {
            self.mirror.observe(&update);
            self.inner.update(update);
        }

        fn request_permission(&self, request: RequestPermissionRequest) -> PermissionFuture {
            super::sink::bridge_permission(
                Some(Arc::clone(&self.mirror)),
                Arc::clone(&self.inner),
                request,
            )
        }
    }

    let session_id = "remote-device-answer";
    let mirror = Arc::new(crate::remote::harness::HarnessMirror::new(
        session_id.to_owned(),
        "fake-acp-answer".to_owned(),
        std::env::temp_dir(),
        "sonnet".to_owned(),
        "A thread".to_owned(),
        Vec::new(),
        false,
    ));
    let tee_mirror = Arc::clone(&mirror);
    // The app never answers: only the device does.
    let thread = start_shared(
        "fake-acp-answer",
        session_id,
        Fake::echo(false),
        move |inner| {
            Arc::new(Tee {
                inner,
                mirror: tee_mirror,
            }) as Arc<dyn ClientSink>
        },
    )
    .await;

    let session = Arc::clone(&thread.session);
    let prompting = tokio::spawn(async move {
        session
            .prompt(vec![ContentBlock::Text(TextContent::new("write notes"))])
            .await
    });
    let registration = SessionRegistration {
        session_id: session_id.to_owned(),
        registration_epoch: 1,
    };
    let mut batch = None;
    for _ in 0..200 {
        if let Some(approval) = mirror
            .snapshot(&registration, 1, &ProjectionLimits::default())
            .pending_approval
        {
            batch = Some(approval);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let batch = batch.expect("the device is offered the approval");
    mirror
        .resolve_approval(&batch.batch_id, crate::controller::ApprovalChoice::Approve)
        .expect("the device's answer is applied");
    let stop = tokio::time::timeout(std::time::Duration::from_secs(5), prompting)
        .await
        .expect("the turn ends")
        .expect("the prompt task runs");
    assert_eq!(
        stop,
        Ok(agent_client_protocol::schema::v1::StopReason::EndTurn),
        "the harness took the device's answer as permission"
    );
}

#[cfg(unix)]
#[test]
fn offer_exposes_only_what_the_popup_needs() {
    use super::host::PairingOffer;
    use crate::remote_gateway::control::OfferDetails;
    use crate::remote_gateway::handshake::Secret;
    use std::time::Instant;
    let offer = PairingOffer::new(OfferDetails {
        advertised_address: "192.168.1.4:8787".to_owned(),
        loopback_only: false,
        gateway_id: "gateway".to_owned(),
        instance_id: Some("instance".to_owned()),
        credential: Secret::new("credential"),
        code: Secret::new("1234-5678"),
        expires_in_secs: 300,
        challenge: Some(7),
        locked_for_secs: None,
        alternates: vec!["100.64.0.4:8787".to_owned()],
        qr_payload: Secret::new("payload"),
    });
    assert_eq!(offer.code, "1234-5678");
    assert_eq!(offer.qr_payload, "payload");
    assert_eq!(offer.address, "192.168.1.4:8787");
    assert_eq!(offer.alternates, ["100.64.0.4:8787"]);
    assert!(offer.expires_at > Instant::now());
}
