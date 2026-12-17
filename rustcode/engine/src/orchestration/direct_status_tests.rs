use std::sync::atomic::{AtomicUsize, Ordering};

use rustcode_client::{Machine, MachineRegistry, Route};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::direct_status::{handles, route_with};
use super::outside::{self, BoxFuture, Runner, Scope, Settings};
use super::tool_socket::{CallAnswer, CallRequest};

const PEER: &str = "0123456789abcdef0123456789abcdef";

#[test]
fn outside_tool_describes_the_paired_status_limit() {
    let update = outside::tools_for(Scope::Manage)
        .into_iter()
        .find(|tool| tool["name"] == "update_thread")
        .unwrap();
    let description = update["description"].as_str().unwrap();
    assert!(description.contains("only status"));
    assert!(description.contains("machine-qualified thread_id"));
}

fn registry(dir: &std::path::Path) -> MachineRegistry {
    let mut registry = MachineRegistry::load(dir).unwrap();
    registry
        .insert(Machine::new(
            PEER,
            "Laptop",
            "macos",
            "0123456789abcdef",
            Route::new("127.0.0.1:17879"),
            chrono::Utc::now(),
        ))
        .unwrap();
    registry
}

#[test]
fn only_remote_updates_use_this_route_and_invalid_selectors_are_refused() {
    assert!(handles(
        super::UPDATE_SESSION,
        &json!({"session_id":format!("{PEER}/thread"), "status":"settled"})
    ));
    assert!(handles(
        super::UPDATE_SESSION,
        &json!({"machine":"paired-test-peer", "session_id":"thread", "status":"active"})
    ));
    assert!(!handles(
        super::UPDATE_SESSION,
        &json!({"machine":"local", "session_id":"thread", "status":"active"})
    ));
    assert!(!handles(
        super::READ_SESSION,
        &json!({"machine":"paired-test-peer", "session_id":"thread"})
    ));
    for selector in [json!(true), json!(" "), json!("x".repeat(201))] {
        let refusal = super::direct_read::preflight(
            super::UPDATE_SESSION,
            &json!({"machine":selector, "session_id":"thread", "status":"settled"}),
        )
        .expect("invalid selectors must not fall through to a local update");
        assert!(refusal.content.contains("INVALID_MACHINE"));
    }
    let mismatch = super::direct_read::preflight(
        super::UPDATE_SESSION,
        &json!({"machine":"local", "session_id":format!("{PEER}/thread"), "status":"settled"}),
    )
    .expect("a remote thread must never be treated as local");
    assert!(mismatch.content.contains("INVALID_MACHINE"));
}

#[tokio::test]
async fn remote_status_updates_qualify_the_id_and_support_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let registry = registry(dir.path());
    for status in ["settled", "active", "review"] {
        for args in [
            json!({"session_id":format!("{PEER}/thread"), "status":status}),
            json!({"machine":PEER, "session_id":"thread", "status":status}),
        ] {
            let answer = route_with(&registry, PEER, &args, true, |machine, params| async move {
                assert_eq!(machine.host_id, PEER);
                assert_eq!(params, json!({"session_id":"thread", "status":status}));
                Ok(params)
            })
            .await;
            assert!(answer.success, "{}", answer.content);
            let body: Value = serde_json::from_str(&answer.content).unwrap();
            assert_eq!(body["session_id"], format!("{PEER}/thread"));
            assert_eq!(body["machine_id"], PEER);
            assert_eq!(body["status"], status);
        }
    }
}

#[tokio::test]
async fn invalid_denied_revoked_or_offline_updates_never_fall_back() {
    let dir = tempfile::tempdir().unwrap();
    let mut registry = registry(dir.path());
    let args = json!({"machine":PEER, "session_id":"thread", "status":"settled"});
    let denied = route_with(&registry, PEER, &args, false, |_, _| async {
        panic!("a source denial must not contact a peer")
    })
    .await;
    assert!(denied.content.contains("PERMISSION_DENIED"));
    for bad in [
        json!({"machine":PEER, "status":"settled"}),
        json!({"machine":PEER, "session_id":"thread", "status":"settled", "title":"changed"}),
        json!({"machine":PEER, "session_id":"thread", "status":"settled", "pinned":false}),
        json!({"machine":PEER, "session_id":"thread", "status":"settled", "snoozed_until":null}),
        json!({"machine":PEER, "session_id":"another-host/thread", "status":"active"}),
    ] {
        let answer = route_with(&registry, PEER, &bad, true, |_, _| async {
            panic!("invalid arguments must not contact a peer")
        })
        .await;
        assert!(!answer.success, "{}", answer.content);
    }
    let denied = route_with(&registry, PEER, &args, true, |_, _| async {
        Ok(json!({"error":{"code":"not_allowed","message":"disabled"}}))
    })
    .await;
    assert!(denied.content.contains("PERMISSION_DENIED"));
    for reason in ["permission denied", "pairing revoked", "unreachable"] {
        let answer = route_with(&registry, PEER, &args, true, |_, _| async move {
            Err(reason.to_owned())
        })
        .await;
        assert!(!answer.success);
        assert!(answer.content.contains(reason));
        assert!(answer.content.contains("may have"));
        assert!(answer.content.contains("locally"));
    }
    for response in [
        json!({}),
        json!({"session_id":"other", "status":"settled"}),
        json!({"session_id":"thread", "status":"active"}),
    ] {
        let answer = route_with(
            &registry,
            PEER,
            &args,
            true,
            |_, _| async move { Ok(response) },
        )
        .await;
        assert!(!answer.success);
    }
    registry.set_paused(PEER, true).unwrap();
    let answer = route_with(&registry, PEER, &args, true, |_, _| async {
        panic!("a paused peer must not be contacted")
    })
    .await;
    assert!(!answer.success);
}

struct PairedRunner {
    registry: MachineRegistry,
    calls: AtomicUsize,
}

impl Runner for PairedRunner {
    fn run<'a>(
        &'a self,
        _caller: &'a str,
        _cancel: &'a CancellationToken,
        _tool: &'a str,
        args: &'a Value,
    ) -> BoxFuture<'a, CallAnswer> {
        Box::pin(async move {
            self.calls.fetch_add(1, Ordering::SeqCst);
            route_with(&self.registry, PEER, args, true, |_, params| async move {
                Ok(params)
            })
            .await
        })
    }
    fn context<'a>(
        &'a self,
        _caller: &'a str,
        _cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Value> {
        Box::pin(async { json!({}) })
    }
}

#[tokio::test]
async fn source_scope_approval_and_revocation_precede_any_update() {
    let dir = tempfile::tempdir().unwrap();
    let runner = PairedRunner {
        registry: registry(dir.path()),
        calls: AtomicUsize::new(0),
    };
    let settings = Settings {
        grants: dir.path().join("outside.json"),
        data: None,
        approval_wait: std::time::Duration::from_secs(1),
        needs_approver: false,
    };
    let (_, read) = outside::create_at(
        &settings.grants,
        "read",
        "other",
        Scope::ReadOnly,
        Some(false),
    )
    .unwrap();
    let (_, delegate) = outside::create_at(
        &settings.grants,
        "delegate",
        "other",
        Scope::Delegate,
        Some(false),
    )
    .unwrap();
    let (_, ask) =
        outside::create_at(&settings.grants, "ask", "other", Scope::Manage, Some(true)).unwrap();
    let (grant, token) = outside::create_at(
        &settings.grants,
        "manage",
        "other",
        Scope::Manage,
        Some(false),
    )
    .unwrap();
    let request = |token: &str| CallRequest {
        session_id: String::new(),
        token: token.to_owned(),
        tool: super::UPDATE_SESSION.to_owned(),
        args: json!({"machine":PEER, "session_id":"thread", "status":"settled"}),
        outside: true,
    };
    let cancel = CancellationToken::new();
    for token in [&read, &delegate] {
        assert!(
            !outside::answer_with(&settings, &runner, request(token), &cancel)
                .await
                .success
        );
    }
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(
        !outside::answer_with(&settings, &runner, request(&ask), &cancelled)
            .await
            .success
    );
    assert!(
        outside::answer_with(&settings, &runner, request(&token), &cancel)
            .await
            .success
    );
    outside::revoke_at(&settings.grants, &grant.id).unwrap();
    assert!(
        !outside::answer_with(&settings, &runner, request(&token), &cancel)
            .await
            .success
    );
    assert_eq!(runner.calls.load(Ordering::SeqCst), 1);
}
